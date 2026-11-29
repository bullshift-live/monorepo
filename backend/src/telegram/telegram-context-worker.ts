import { Injectable, Logger, OnModuleDestroy, OnApplicationBootstrap } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { AppConfigService } from "../config/app-config.service";
import { DatabaseService } from "../database/database.service";
import { TelegramClientService } from "./telegram-client.service";
import type { ContextCursor, ContextPage } from "./telegram-context-page";

type CursorRow = ContextCursor & { live_owned?:boolean; webhook_generation: bigint; last_webhook_at: Date | null };
type Claim = CursorRow & { token: string };
const activeSession = Prisma.sql`JOIN telegram_sessions s ON s.id=c.session_id
  JOIN auth_identities i ON i.user_id=c.user_id AND i.provider='telegram' AND i.subject=s.telegram_user->>'id' JOIN app_users u ON u.id=i.user_id`;
const valid = Prisma.sql`(u.personal_telegram_enabled IS NULL OR (u.personal_telegram_enabled AND s.app_owner_id=u.id))
  AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()`;

@Injectable()
export class TelegramContextWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(TelegramContextWorker.name);
  private timer?: NodeJS.Timeout;
  private readonly shutdown = new AbortController();
  private readonly running = new Set<Promise<void>>();
  private nextRepair = 0;

  constructor(private readonly db: DatabaseService, private readonly telegram: TelegramClientService,
    private readonly config: AppConfigService) {}

  onApplicationBootstrap() {
    if (!this.telegram.contextSyncConfigured) return;
    const tick = () => {
      // Independent slots allow a slow account to occupy only one connection.
      const free = this.config.telegramContextConcurrency - this.running.size;
      for (let i = 0; i < free; i++) {
        const run = this.drain().catch(() => this.log.warn("Telegram context worker will retry"))
          .finally(() => this.running.delete(run));
        this.running.add(run);
      }
    };
    this.timer = setInterval(tick, this.config.telegramContextPollMs);
    this.timer.unref();
    tick();
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    this.shutdown.abort();
    await Promise.allSettled(this.running);
  }

  private async drain() {
    while (!this.shutdown.signal.aborted && await this.runOnce()) {
      // Each claim picks the oldest due chat, including work from other accounts.
    }
  }

  private async repairMissingGrants() {
    // Concurrent creation of the three grants can hide an uncommitted sibling from an INSERT trigger.
    // Only one replica performs this bounded repair at a time.
    await this.db.$transaction(async tx => {
      const [lock] = await tx.$queryRaw<{ acquired: boolean }[]>`SELECT pg_try_advisory_xact_lock(88530124) AS acquired`;
      if (!lock.acquired) return;
      await tx.$executeRaw`INSERT INTO telegram_context_cursors(user_id,session_id,chat_id)
        SELECT i.user_id,s.id,g.chat_id FROM telegram_selected_chats g
        JOIN telegram_sessions s ON s.id=g.session_id
        JOIN auth_identities i ON i.provider='telegram' AND i.subject=s.telegram_user->>'id'
        JOIN app_users u ON u.id=i.user_id
        JOIN people_identities p ON p.user_id=i.user_id AND p.provider='telegram' AND p.external_id=g.chat_id
        WHERE ${valid} AND g.chat_id ~ '^[1-9][0-9]*$' AND NOT EXISTS (
          SELECT 1 FROM telegram_context_cursors c WHERE c.user_id=i.user_id AND c.session_id=s.id AND c.chat_id=g.chat_id
        ) LIMIT 200 ON CONFLICT DO NOTHING`;
    });
  }

  private async claim(): Promise<Claim | undefined> {
    return this.db.$transaction(async tx => {
      const [cursor] = await tx.$queryRaw<CursorRow[]>`SELECT c.*,s.live_owned FROM telegram_context_cursors c
        JOIN telegram_context_accounts a ON a.user_id=c.user_id ${activeSession}
        WHERE c.next_at<=statement_timestamp() AND a.available_at<=statement_timestamp() AND ${valid}
          AND (s.live_rpc_after IS NULL OR s.live_rpc_after<=now())
          AND (NOT s.live_owned OR s.connection_expires_at<=now() OR s.connection_token=ANY(${this.telegram.liveTokens ?? []}::uuid[]))
        ORDER BY c.next_at,c.user_id,c.session_id,c.chat_id LIMIT 1 FOR UPDATE OF a SKIP LOCKED`;
      if (!cursor) return;
      const size = this.config.telegramContextPageSize;
      const verify = await tx.$queryRaw<{message_id:number}[]>`WITH pending AS (
        SELECT message_id FROM telegram_context_verifications
        WHERE grant_id=${cursor.grant_id}::uuid AND generation<=${cursor.webhook_generation}
        ORDER BY generation,message_id LIMIT ${size}
      ), aged AS (
        SELECT m.message_id FROM telegram_context_messages m
        WHERE m.user_id=${cursor.user_id}::uuid AND m.session_id=${cursor.session_id}::uuid AND m.chat_id=${cursor.chat_id}
          AND m.verified_at<=statement_timestamp()-${this.config.telegramContextRefreshMs} * interval '1 millisecond'
          AND NOT EXISTS (SELECT 1 FROM pending p WHERE p.message_id=m.message_id)
        ORDER BY m.verified_at,m.message_id LIMIT ${size}
      ) SELECT message_id FROM (
        SELECT message_id,0 AS priority FROM pending UNION ALL SELECT message_id,1 FROM aged
      ) ids ORDER BY priority,message_id LIMIT ${size}`;
      const token = randomUUID();
      await tx.$executeRaw`UPDATE telegram_context_accounts SET lease_token=${token}::uuid,
        available_at=clock_timestamp()+${this.config.telegramContextLeaseMs} * interval '1 millisecond'
        WHERE user_id=${cursor.user_id}::uuid`;
      return { ...cursor, token, reconcile_ids: verify.map(row => row.message_id) };
    });
  }

  async runOnce() {
    if (Date.now() >= this.nextRepair) {
      this.nextRepair = Date.now() + Math.max(60_000, this.config.telegramContextRefreshMs);
      await this.repairMissingGrants();
    }
    if (this.shutdown.signal.aborted) return false;
    const claim = await this.claim();
    if (!claim) return false;
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(this.config.telegramContextLeaseMs)]);
    let page: ContextPage | undefined;
    let error: unknown;
    try {
      const result = await this.telegram.readBackgroundPage(claim, this.config.telegramContextPageSize, signal);
      signal.throwIfAborted();
      page = result;
    } catch (failure) { error = failure; }
    await this.finish(claim, page, error);
    return true;
  }

  private async finish(claim: Claim, page: ContextPage | undefined, error: unknown) {
    const failure = error as {seconds?: number; errorMessage?: string};
    const floodSeconds = Number(failure?.seconds);
    const flood = Number.isSafeInteger(floodSeconds) && floodSeconds > 0 ? floodSeconds : 0;
    // A recently observed Business webhook wakes this exact grant. Reconcile
    // periodically even if Telegram stops delivering those notifications.
    const hasWebhook = claim.last_webhook_at && Date.now() - claim.last_webhook_at.getTime() < 86_400_000;
    const idleMs = page?.readHistory && !hasWebhook && !claim.live_owned ? this.config.telegramContextHeadMs : this.config.telegramContextRefreshMs;
    const waitMs = page ? (page.backlog ? 0 : idleMs) :
      Math.max(1000 * flood, Math.min(3600_000, 1000 * 2 ** Math.min(12, claim.failures)));
    await this.db.$transaction(async tx => {
      const [lease] = await tx.$queryRaw<{user_id: string}[]>`SELECT user_id FROM telegram_context_accounts
        WHERE user_id=${claim.user_id}::uuid AND lease_token=${claim.token}::uuid
          AND (${page === undefined} OR available_at>clock_timestamp()) FOR UPDATE`;
      if (!lease) return;
      await tx.$executeRaw`UPDATE telegram_context_accounts SET lease_token=NULL,
        available_at=clock_timestamp()+${flood}*interval '1 second' WHERE user_id=${claim.user_id}::uuid`;
      const keys = Prisma.sql`c.user_id=${claim.user_id}::uuid AND c.session_id=${claim.session_id}::uuid
        AND c.chat_id=${claim.chat_id} AND c.grant_id=${claim.grant_id}::uuid`;
      const [authorized] = await tx.$queryRaw<{chat_id: string}[]>`SELECT c.chat_id FROM telegram_context_cursors c
        ${activeSession} WHERE ${keys} AND ${valid} FOR UPDATE OF c FOR SHARE OF i,s`;
      if (!authorized) return;
      if (!page) {
        // A rate-limited archive request does not invalidate the most recently verified head.
        // Keep its original expiry; a subsequent successful head read must renew it.
        const archiveFlood = flood > 0 && claim.read_older && claim.before_id !== null;
        await tx.$executeRaw`UPDATE telegram_context_cursors c SET failures=least(failures+1,20),
          fresh_until=CASE WHEN ${archiveFlood} THEN fresh_until ELSE NULL END,
          access_hash=CASE WHEN ${failure?.errorMessage === 'PEER_ID_INVALID'} THEN NULL ELSE access_hash END,
          next_at=clock_timestamp()+${waitMs}*interval '1 millisecond' WHERE ${keys}`;
        return;
      }
      if (page.deletedIds?.length) {
        await tx.$executeRaw`DELETE FROM telegram_context_messages WHERE user_id=${claim.user_id}::uuid
          AND session_id=${claim.session_id}::uuid AND chat_id=${claim.chat_id}
          AND message_id=ANY(${page.deletedIds}::int[])`;
      }
      if (page.messages.length) {
        await tx.$queryRaw`SELECT set_config('app.personal_invitation_mode',
          CASE WHEN EXISTS (SELECT 1 FROM telegram_personal_invitation_cursors pc
            WHERE pc.session_id=${claim.session_id}::uuid AND pc.chat_id=${claim.chat_id} AND pc.owns_invitations)
          THEN 'rules' ELSE ${this.config.telegramInvitationMode ?? "llm"}::text END,true)`;
        await tx.$executeRaw`INSERT INTO telegram_context_messages(user_id,session_id,chat_id,message_id,sent_at,outgoing,body,voice_document_id,invitation_eligible,portrait_source_verified,portrait_attachment,action_reply_to_id)
          VALUES ${Prisma.join(page.messages.map(m => Prisma.sql`(${claim.user_id}::uuid,${claim.session_id}::uuid,${claim.chat_id},
            ${m.id},${m.date},${m.outgoing},${m.body},${m.voiceDocumentId ?? null},${m.invitationEligible === true},${m.portraitSourceVerified === true},
            ${m.attachment ? JSON.stringify(m.attachment) : null}::jsonb,${m.actionReplyToId ?? null}::int)`))} ON CONFLICT (user_id,session_id,chat_id,message_id)
          DO UPDATE SET body=CASE WHEN telegram_context_messages.voice_document_id=excluded.voice_document_id
              THEN telegram_context_messages.body ELSE excluded.body END,
            voice_document_id=excluded.voice_document_id, sent_at=excluded.sent_at, outgoing=excluded.outgoing,
            invitation_eligible=CASE WHEN telegram_context_messages.voice_document_id=excluded.voice_document_id
              THEN telegram_context_messages.invitation_eligible ELSE excluded.invitation_eligible END,portrait_source_verified=excluded.portrait_source_verified,
            portrait_attachment=excluded.portrait_attachment,action_reply_to_id=excluded.action_reply_to_id,verified_at=clock_timestamp()`;
        // Selected-chat invitation routing can suppress the invitation trigger. Queue incoming
        // audio separately in that case so reply availability never depends on invitation ownership.
        const voices = page.messages.filter(m => !m.outgoing && m.voiceDocumentId).map(m => m.id);
        if (voices.length) await tx.$executeRaw`INSERT INTO telegram_personal_invitation_jobs(user_id,session_id,chat_id,message_id)
          SELECT user_id,session_id,chat_id,message_id FROM telegram_context_messages
          WHERE user_id=${claim.user_id}::uuid AND session_id=${claim.session_id}::uuid AND chat_id=${claim.chat_id}
          AND message_id=ANY(${voices}::int[]) AND voice_document_id IS NOT NULL AND invitation_eligible AND body=''
          ON CONFLICT DO NOTHING`;
      }
      if (page.readHistory && claim.reconcile_ids?.length) {
        await tx.$executeRaw`DELETE FROM telegram_context_verifications WHERE grant_id=${claim.grant_id}::uuid
          AND message_id=ANY(${claim.reconcile_ids}::int[]) AND generation<=${claim.webhook_generation}`;
      }
      const freshHead = page.freshHead === undefined ? page.readHistory : page.freshHead;
      const freshnessMs = 2*this.config.telegramContextRefreshMs + this.config.telegramContextPollMs;
      await tx.$executeRaw`UPDATE telegram_context_cursors c SET access_hash=${page.accessHash},
        dialog_offset=${page.dialogOffset && JSON.stringify(page.dialogOffset)}::jsonb, high_id=${page.highId},
        attachment_rescan_resume=CASE WHEN ${page.attachmentRescanResume !== undefined} THEN ${page.attachmentRescanResume ?? null}::int ELSE attachment_rescan_resume END,
        before_id=${page.beforeId},read_older=${page.readOlder},checked=checked OR ${page.readHistory},failures=0,
        fresh_until=CASE ${freshHead}::boolean WHEN true THEN clock_timestamp()+${freshnessMs}*interval '1 millisecond'
          WHEN false THEN NULL ELSE fresh_until END,
        next_at=clock_timestamp()+
          CASE WHEN c.webhook_generation<>${claim.webhook_generation} OR (${page.readHistory} AND EXISTS (
            SELECT 1 FROM telegram_context_verifications v WHERE v.grant_id=c.grant_id
          )) THEN 0 ELSE ${waitMs} END * interval '1 millisecond' WHERE ${keys}`;
    });
  }
}
