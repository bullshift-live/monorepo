import { BadRequestException, Injectable, Logger, UnsupportedMediaTypeException, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { DatabaseService } from "../database/database.service";
import { OpenRouterService } from "../llm/openrouter.service";
import { extractPortraitAttachment, type PortraitAttachment } from "./portrait-attachment";
import { portraitHistoryStart } from "./portrait-store";
import { TelegramClientService } from "./telegram-client.service";

export type PortraitAttachmentJob = {
  user_id: string; session_id: string; chat_id: string; grant_id: string; access_hash: string;
  message_id: number; attachment: PortraitAttachment;
};
type Claim = PortraitAttachmentJob & {person_id: string; token: string; revision: string};
const scope = Prisma.sql`FROM telegram_context_messages m
  JOIN telegram_portrait_grants g USING(user_id,session_id,chat_id)
  JOIN telegram_context_cursors c ON c.grant_id=g.grant_id`;
const eligible = () => Prisma.sql`m.portrait_source_verified AND m.sent_at>=${portraitHistoryStart()}
  AND m.sent_at<=statement_timestamp() AND m.portrait_attachment IS NOT NULL AND c.access_hash IS NOT NULL`;
const revision = Prisma.sql`encode(sha256(convert_to(jsonb_build_array(m.body,m.outgoing,extract(epoch FROM m.sent_at),
  m.portrait_attachment)::text,'UTF8')),'hex')`;

function current(job: Claim) {
  return Prisma.sql`${eligible()} AND m.user_id=${job.user_id}::uuid AND m.session_id=${job.session_id}::uuid
    AND m.chat_id=${job.chat_id} AND m.message_id=${job.message_id} AND m.portrait_attachment_claim=${job.token}::uuid
    AND m.portrait_attachment_due>clock_timestamp() AND g.grant_id=${job.grant_id}::uuid
    AND g.person_id=${job.person_id}::uuid AND c.access_hash=${job.access_hash} AND ${revision}=${job.revision}`;
}

@Injectable()
export class TelegramPortraitAttachmentWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(TelegramPortraitAttachmentWorker.name);
  private readonly shutdown = new AbortController();
  private readonly model = process.env.TELEGRAM_PORTRAIT_MODEL?.trim() || "google/gemini-3.8-flash";
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;

  constructor(private readonly db: DatabaseService, private readonly telegram: TelegramClientService,
    private readonly llm: OpenRouterService) {}

  private enabled() {
    return !this.shutdown.signal.aborted && this.telegram.contextSyncConfigured &&
      this.llm.isConfigured() && process.env.TELEGRAM_PORTRAIT_ENABLED !== "false";
  }

  onApplicationBootstrap() {
    if (!this.enabled()) return;
    const interval = Number(process.env.TELEGRAM_PORTRAIT_POLL_MS ?? 10_000);
    if (!Number.isSafeInteger(interval) || interval < 1000 || interval > 3_600_000) {
      throw new Error("TELEGRAM_PORTRAIT_POLL_MS must be between 1000 and 3600000");
    }
    const tick = () => {
      if (this.running || !this.enabled()) return;
      this.running = this.runOnce().then(() => {}).catch(() => this.log.warn("Telegram attachment queue will retry"))
        .finally(() => { this.running = undefined; });
    };
    this.timer = setInterval(tick, interval);
    this.timer.unref();
  }

  async onModuleDestroy() {
    this.shutdown.abort();
    clearInterval(this.timer);
    await this.running;
  }

  private async claim() {
    const [job] = await this.db.$queryRaw<Claim[]>`WITH due AS (
      SELECT g.*,c.access_hash,m.message_id,m.portrait_attachment AS attachment,${revision} AS revision
      ${scope} WHERE m.portrait_attachment_due<=statement_timestamp() AND ${eligible()}
      ORDER BY m.portrait_attachment_due,m.message_id LIMIT 1 FOR UPDATE OF m SKIP LOCKED
    ) UPDATE telegram_context_messages m SET portrait_attachment_claim=${randomUUID()}::uuid,
      portrait_attachment_due=clock_timestamp()+interval '6 minutes' FROM due
      WHERE (m.user_id,m.session_id,m.chat_id,m.message_id)=(due.user_id,due.session_id,due.chat_id,due.message_id)
      RETURNING due.*,m.portrait_attachment_claim AS token`;
    return job;
  }

  private async authorized(job: Claim) {
    const rows = await this.db.$queryRaw<unknown[]>`SELECT 1 ${scope} WHERE ${current(job)}`;
    return rows.length > 0;
  }

  private async finish(job: Claim, text: string|null, retry: boolean, waitSeconds = 0) {
    await this.db.$transaction(async tx => {
      // Ingestion also locks the grant cursor before updating messages. Taking
      // the same lock order matters because publishing wakes the portrait queue.
      await tx.$queryRaw`SELECT c.grant_id FROM telegram_context_cursors c
        WHERE c.grant_id=${job.grant_id}::uuid FOR NO KEY UPDATE`;
      const locked = await tx.$queryRaw<unknown[]>`SELECT m.message_id ${scope} WHERE ${current(job)}
        FOR UPDATE OF m FOR SHARE OF g`;
      if (!locked.length) return;
      await tx.$executeRaw`UPDATE telegram_context_messages target SET portrait_attachment_claim=NULL,
        portrait_attachment_text=${text},portrait_attachment_attempts=CASE WHEN ${retry}
          THEN least(10,target.portrait_attachment_attempts+1) ELSE 0 END,
        portrait_attachment_due=CASE WHEN ${retry} THEN clock_timestamp()+
          greatest(${waitSeconds}::float8,least(1800,15*(1<<least(7,target.portrait_attachment_attempts))))*interval '1 second' END
        WHERE (target.user_id,target.session_id,target.chat_id,target.message_id)=(${job.user_id}::uuid,${job.session_id}::uuid,
          ${job.chat_id},${job.message_id}) AND target.portrait_attachment_claim=${job.token}::uuid`;
    });
  }

  async runOnce(): Promise<boolean> {
    if (!this.enabled()) return false;
    const job = await this.claim();
    if (!job) return false;
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(300_000)]);
    try {
      signal.throwIfAborted();
      if (!await this.authorized(job)) return true;
      const bytes = await this.telegram.readPortraitAttachment(job,signal,() => this.authorized(job));
      signal.throwIfAborted();
      let text: string|null = null;
      if (bytes && await this.authorized(job)) {
        text = await extractPortraitAttachment(job.attachment, bytes, {
          describeAttachment: async (...args) => {
            signal.throwIfAborted();
            if (!await this.authorized(job)) throw new Error("Attachment grant changed");
            return this.llm.describeAttachment(...args);
          },
        }, this.model, signal);
      }
      signal.throwIfAborted();
      await this.finish(job,text || null,false);
    } catch (error) {
      const permanent = error instanceof BadRequestException || error instanceof UnsupportedMediaTypeException;
      const flood = Number((error as {seconds?: number} | null)?.seconds);
      await this.finish(job,null,!permanent,Number.isSafeInteger(flood) && flood > 0 ? flood : 0);
      if (!permanent && !signal.aborted) this.log.warn("Telegram portrait attachment deferred");
    }
    return true;
  }
}
