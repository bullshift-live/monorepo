import { MessageRead, MessageReadEvent } from "teleproto/events/MessageRead";
import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
  ServiceUnavailableException,
} from "@nestjs/common";
import { setTimeout as delay } from "node:timers/promises";
import { telegramCooldown } from "./reply-diagnostics";
import { Prisma } from "@prisma/client";
import { Api, TelegramClient } from "teleproto";
import { NewMessage, NewMessageEvent } from "teleproto/events/NewMessage";
import { StringSession } from "teleproto/sessions";
import { DatabaseService } from "../database/database.service";
import { paceTelegramClient } from "./telegram-api-queue";
import { TelegramSessionStore, TelegramUserInfo } from "./telegram-session.store";
import { liveAccount, TelegramLiveInbox } from "./telegram-live-inbox";

export type LiveTransport = { token:string; client: TelegramClient<StringSession>; user: TelegramUserInfo };
type Slot = {
  id: string;
  token: string;
  transport?: LiveTransport;
  ready: boolean;
  yielding?: boolean;
  pending: number;
  tail: Promise<void>;
  writes: number;
  watchdog?: NodeJS.Timeout;
  closing?: Promise<void>;
  connecting?: Promise<void>;
};

@Injectable()
export class TelegramLiveConnections implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(TelegramLiveConnections.name);
  private readonly slots = new Map<string, Slot>();
  private readonly capacity = Number(process.env.TELEGRAM_LIVE_CONNECTIONS_PER_REPLICA ?? 64);
  private stopped = false;
  private renewAfter = 0;
  private timer?: NodeJS.Timeout;
  private maintenance?: Promise<void>;

  constructor(
    private db: DatabaseService,
    private store: TelegramSessionStore,
    private inbox: TelegramLiveInbox,
  ) {}

  onApplicationBootstrap() {
    if (!Number(process.env.TELEGRAM_API_ID) || !process.env.TELEGRAM_API_HASH || !this.store.isConfigured())
      return;
    if (!Number.isSafeInteger(this.capacity) || this.capacity < 0)
      throw Error("Invalid Telegram live connection capacity");
    if (!this.capacity) return;
    const tick = () => {
      if (!this.maintenance && !this.stopped)
        this.maintenance = this.reconcile()
          .catch(() => this.log.warn("Telegram live ownership check failed"))
          .finally(() => {
            this.maintenance = undefined;
          });
    };
    this.timer = setInterval(tick, 1000);
    this.timer.unref();
    tick();
  }

  get ownedTokens() {
    return [...this.slots.values()]
      .filter((slot) => slot.ready && !slot.yielding && !slot.closing)
      .map((slot) => slot.token);
  }

  private guard(slot: Slot) {
    clearTimeout(slot.watchdog);
    // Close before PostgreSQL may give this authorization key to another replica.
    slot.watchdog = setTimeout(() => {
      void this.close(slot);
    }, 45_000);
    slot.watchdog.unref();
  }

  private async reconcile() {
    const slots = [...this.slots.values()].filter((slot) => !slot.closing);
    if (slots.length) {
      const renew = performance.now() >= this.renewAfter;
      const scope = Prisma.sql`WHERE id=ANY(${slots.map((slot) => slot.id)}::uuid[])
        AND connection_token=ANY(${slots.map((slot) => slot.token)}::uuid[]) AND live_owned AND ${liveAccount}
        AND connection_expires_at>clock_timestamp()
        AND EXISTS (SELECT FROM telegram_selected_chats WHERE session_id=s.id)`;
      const fields = Prisma.sql`connection_token,(live_next_at>now()) AS yielding`;
      const renewed = await this.db.$queryRaw<{ connection_token: string; yielding: boolean }[]>(
        renew
          ? Prisma.sql`UPDATE telegram_sessions s SET connection_expires_at=clock_timestamp()+interval '60 seconds'
          ${scope} RETURNING ${fields}`
          : Prisma.sql`SELECT ${fields} FROM telegram_sessions s ${scope}`,
      );
      if (renew) this.renewAfter = performance.now() + 15_000;
      const tokens = new Map(renewed.map((row) => [row.connection_token, row]));
      for (const slot of slots) {
        slot.yielding = tokens.get(slot.token)?.yielding;
        if (!tokens.has(slot.token) || (slot.yielding && !slot.pending)) void this.close(slot);
        else if (slot.ready && !slot.transport?.client.connected) void this.close(slot, 0, true);
        else if (renew && !slot.closing) this.guard(slot);
      }
    }
    const free = Math.min(4, this.capacity - this.slots.size);
    if (free <= 0 || this.stopped) return;
    const claims = await this.db.$queryRaw<{ id: string; token: string }[]>`WITH candidates AS (
      SELECT s.id FROM telegram_sessions s WHERE ${liveAccount} AND s.live_next_at<=now() AND (s.live_rpc_after IS NULL OR s.live_rpc_after<=now())
        AND (s.connection_expires_at IS NULL OR s.connection_expires_at<=clock_timestamp())
        AND EXISTS (SELECT FROM telegram_selected_chats WHERE session_id=s.id)
      ORDER BY s.live_next_at,s.id LIMIT ${free} FOR UPDATE OF s SKIP LOCKED)
      UPDATE telegram_sessions s SET live_owned=true,connection_token=gen_random_uuid(),
        connection_expires_at=clock_timestamp()+interval '60 seconds' FROM candidates c WHERE c.id=s.id
      RETURNING s.id,s.connection_token AS token`;
    for (const claim of claims) {
      const slot: Slot = { ...claim, ready: false, pending: 0, writes: 0, tail: Promise.resolve() };
      this.slots.set(slot.id, slot);
      this.guard(slot);
      slot.connecting = this.connect(slot).catch((error) => this.fail(slot, error));
    }
  }

  private createTransport(session: string) {
    return paceTelegramClient(
      new TelegramClient(
        new StringSession(session),
        Number(process.env.TELEGRAM_API_ID),
        process.env.TELEGRAM_API_HASH!,
        {
          connectionRetries: 1,
          requestRetries: 1,
          autoReconnect: false,
          floodSleepThreshold: 0,
          catchUp: false,
          timeout: 10,
        },
      ),
      this.store.apiQueue,
    );
  }

  private async connect(slot: Slot) {
    const stored = await this.store.getById(slot.id);
    if (!stored || slot.closing || this.stopped) {
      await this.close(slot);
      return;
    }
    const client = this.createTransport(stored.telegramSession);
    slot.transport = { token:slot.token, client, user: stored.user };
    client.addEventHandler(async (event:MessageReadEvent)=>{
      if (slot.closing || !event.inbox || event.contents || !event.chatId || event.maxId<=0) return;
      try { await this.inbox.acknowledge(slot.id,slot.token,event.chatId.toString(),event.maxId); }
      catch { this.log.warn("Telegram inbox read deferred to history reconciliation"); }
    },new MessageRead({inbox:true}));
    client.addEventHandler(async (event: NewMessageEvent) => {
      if (slot.closing || slot.writes >= 16) return; // Per-chat history reconciliation covers overflow.
      slot.writes++;
      try {
        await this.inbox.receive(slot.id, slot.token, event.message);
      } catch {
        this.log.warn("Telegram live message deferred to history reconciliation");
      } finally {
        slot.writes--;
      }
    }, new NewMessage({}));
    const deadline = setTimeout(() => {
      void this.close(slot, 0, true);
    }, 25_000);
    try {
      await client.connect();
      if (slot.closing) {
        await client.destroy();
        return;
      }
      await client.invoke(new Api.updates.GetState());
      if (slot.closing) return;
      slot.ready = true;
      await this.inbox.recover(slot.id, slot.token);
      await this.db.$executeRaw`UPDATE telegram_sessions SET live_failures=0 WHERE id=${slot.id}::uuid
        AND connection_token=${slot.token}::uuid AND live_failures>0`;
    } finally {
      clearTimeout(deadline);
    }
  }

  private async fail(slot: Slot, error: unknown) {
    const failure = error as { seconds?: number; errorMessage?: string };
    if (
      [
        "AUTH_KEY_UNREGISTERED",
        "AUTH_KEY_INVALID",
        "AUTH_KEY_DUPLICATED",
        "SESSION_REVOKED",
        "SESSION_EXPIRED",
      ].includes(failure?.errorMessage ?? "")
    ) {
      await this.db
        .$executeRaw`DELETE FROM telegram_sessions WHERE id=${slot.id}::uuid AND connection_token=${slot.token}::uuid`.catch(
        () => this.log.warn("Telegram session revocation failed"),
      );
    }
    const seconds = Number(failure?.seconds);
    this.log.warn({
      event: "telegram_live_connection_failed",
      reason: seconds > 0 ? "rate_limit" : "transport_or_session",
      session_id: slot.id,
    });
    await this.close(slot, Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 0, true);
  }

  // RPCs on the socket owner are serialized per login. Other replicas use
  // the existing exclusive claim path; its handoff request is observed above.
  run<T>(id: string, task: (transport: LiveTransport) => Promise<T>, waitForReply = false): Promise<T> | undefined {
    const slot = this.slots.get(id);
    if (!slot || slot.closing || slot.yielding) return undefined;
    if (slot.pending >= 32)
      return Promise.reject(new ServiceUnavailableException("Telegram connection is busy; retry shortly"));
    slot.pending++;
    const result = slot.tail
      .then(async () => {
        if (!slot.ready) await slot.connecting;
        // Keep the approved reply ahead of queued history reads when a short FloodWait expires.
        const until = Date.now() + (waitForReply ? 30_000 : 0);
        for (;;) {
          const [lease] = await this.db.$queryRaw<{ wait: number | null }[]>`SELECT ceil(extract(epoch FROM
        live_rpc_after-clock_timestamp()))::int AS wait FROM telegram_sessions s WHERE s.id=${id}::uuid
        AND s.connection_token=${slot.token}::uuid AND s.connection_expires_at>clock_timestamp() AND ${liveAccount}`;
          if (slot.closing || !slot.transport || !lease)
            throw new ServiceUnavailableException("Telegram connection changed");
          if (!lease.wait || lease.wait <= 0) break;
          if (Date.now() + lease.wait * 1000 > until) {
            throw telegramCooldown(lease.wait);
          }
          await delay(lease.wait * 1000);
        }
        if (!slot.transport) throw new ServiceUnavailableException("Telegram connection changed");
        const deadline = setTimeout(() => {
          void this.close(slot);
        }, 90_000);
        try {
          return await task(slot.transport);
        } catch (error) {
          const failure = error as { seconds?: number; errorMessage?: string };
          const seconds = Number(failure?.seconds);
          if (Number.isSafeInteger(seconds) && seconds > 0) {
            await this.db.$executeRaw`UPDATE telegram_sessions SET live_rpc_after=greatest(live_rpc_after,
            clock_timestamp()+${seconds}*interval '1 second') WHERE id=${id}::uuid AND connection_token=${slot.token}::uuid`;
          } else if (/^(AUTH_KEY_|SESSION_REVOKED|SESSION_EXPIRED)/.test(failure?.errorMessage ?? ""))
            await this.fail(slot, error);
          throw error;
        } finally {
          clearTimeout(deadline);
        }
      })
      .finally(() => {
        slot.pending--;
      });
    slot.tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  private close(slot: Slot, wait = 0, reconnectFailed = false): Promise<void> {
    if (slot.closing) return slot.closing;
    slot.ready = false;
    clearTimeout(slot.watchdog);
    slot.closing = (async () => {
      if (slot.transport) await slot.transport.client.destroy();
      await this.store.releaseConnection(slot.id, slot.token, wait, reconnectFailed);
    })()
      .catch(() => this.log.warn("Telegram live connection cleanup deferred to lease expiry"))
      .finally(() => {
        if (this.slots.get(slot.id) === slot) this.slots.delete(slot.id);
      });
    return slot.closing;
  }

  async onModuleDestroy() {
    this.stopped = true;
    clearInterval(this.timer);
    await this.maintenance;
    const slots = [...this.slots.values()];
    await Promise.all(slots.map((slot) => this.close(slot)));
    await Promise.allSettled(slots.map((slot) => slot.connecting));
  }
}
