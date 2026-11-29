import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { observeStage } from "../common/metrics";
import { randomUUID } from "node:crypto";
import { AppConfigService } from "../config/app-config.service";
import { DatabaseService } from "../database/database.service";
import { saveInvitationDecision } from "./invitation-owner";
import { TelegramClientService } from "./telegram-client.service";
import { invitationText } from "./invitation-text";
import { TelegramInvitationClassifier, type InvitationDecision, type InvitationMessage } from "./telegram-invitation-classifier";

type Claim = {user_id:string;session_id:string;chat_id:string;grant_id:string;message_id:number;token:string};
type Scope = {contact:string;zone:string|null;access_hash:string|null};
type Snapshot = Scope & {messages:InvitationMessage[];pendingVoice:string|null};
const active = Prisma.sql`JOIN telegram_sessions s ON s.id=c.session_id
  JOIN auth_identities i ON i.user_id=c.user_id AND i.provider='telegram' AND i.subject=s.telegram_user->>'id' JOIN app_users u ON u.id=c.user_id`;
const valid = Prisma.sql`(u.personal_telegram_enabled IS NULL OR (u.personal_telegram_enabled AND s.app_owner_id=u.id))
  AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()`;

function jobKey(job: Claim) {
  return Prisma.sql`user_id=${job.user_id}::uuid AND session_id=${job.session_id}::uuid AND chat_id=${job.chat_id}
    AND message_id=${job.message_id} AND token=${job.token}::uuid`;
}

@Injectable()
export class PersonalInvitationWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private work?: Promise<void>;
  private stopped = false;
  private readonly log = new Logger(PersonalInvitationWorker.name);

  constructor(private readonly db: DatabaseService, private readonly classifier: TelegramInvitationClassifier,
    private readonly config: AppConfigService, private readonly telegram?: TelegramClientService) {}

  onApplicationBootstrap() {
    if (!this.classifier.enabled && !this.telegram?.contextSyncConfigured) return;
    const tick = () => {
      if (this.stopped || this.work) return;
      this.work = this.drain().catch(() => this.log.warn("Personal invitation processing will retry"))
        .finally(() => { this.work = undefined; });
    };
    this.timer = setInterval(tick,this.config.telegramContextPollMs);
    this.timer.unref();
    tick();
  }

  async onModuleDestroy() {
    this.stopped = true;
    clearInterval(this.timer);
    await this.work;
  }

  private async drain() {
    while (!this.stopped && await this.runOnce()) { /* Every claim yields to other due chats. */ }
  }

  private async claim(): Promise<Claim | undefined> {
    return this.db.$transaction(async tx => {
      const [job] = await tx.$queryRaw<Claim[]>`SELECT c.user_id,c.session_id,c.chat_id,c.grant_id,j.message_id
        FROM telegram_context_cursors c ${active}
        CROSS JOIN LATERAL (SELECT next_at,message_id FROM telegram_personal_invitation_jobs
          WHERE user_id=c.user_id AND session_id=c.session_id AND chat_id=c.chat_id
            ${this.classifier.enabled ? Prisma.empty : Prisma.sql`AND EXISTS (SELECT 1 FROM telegram_context_messages v
              WHERE (v.user_id,v.session_id,v.chat_id,v.message_id)=(c.user_id,c.session_id,c.chat_id,telegram_personal_invitation_jobs.message_id)
              AND v.voice_document_id IS NOT NULL AND NOT v.outgoing AND v.body='' AND v.invitation_eligible)`}
            ORDER BY message_id LIMIT 1) j
        WHERE ${valid} AND j.next_at<=statement_timestamp()
          AND (c.before_id IS NULL OR EXISTS (SELECT 1 FROM telegram_context_messages m WHERE m.user_id=c.user_id
            AND m.session_id=c.session_id AND m.chat_id=c.chat_id AND m.sent_at<c.invitation_since))
        ORDER BY c.invitation_last_claim NULLS FIRST,j.next_at,j.message_id LIMIT 1 FOR UPDATE OF c SKIP LOCKED`;
      if (!job) return;
      const token = randomUUID();
      await tx.$executeRaw`UPDATE telegram_context_cursors SET invitation_last_claim=clock_timestamp()
        WHERE grant_id=${job.grant_id}::uuid`;
      const claimed = await tx.$executeRaw`UPDATE telegram_personal_invitation_jobs SET token=${token}::uuid,
        next_at=clock_timestamp()+interval '2 minutes' WHERE user_id=${job.user_id}::uuid AND session_id=${job.session_id}::uuid
        AND chat_id=${job.chat_id} AND message_id=${job.message_id} AND next_at<=statement_timestamp()`;
      if (!claimed) return;
      return { ...job,token };
    });
  }

  private async snapshot(tx: Prisma.TransactionClient, job: Claim): Promise<Snapshot | undefined> {
    const [scope] = await tx.$queryRaw<Scope[]>`SELECT p.name AS contact,c.access_hash,u.preferences->>'time_zone' AS zone
      FROM telegram_context_cursors c ${active}
      JOIN people_identities pi ON pi.user_id=c.user_id AND pi.provider='telegram' AND pi.external_id=c.chat_id
      JOIN people p ON (p.id,p.user_id)=(pi.person_id,pi.user_id)
      WHERE c.grant_id=${job.grant_id}::uuid AND ${valid} FOR UPDATE OF c FOR SHARE OF i,s,pi,u`;
    if (!scope) return;
    const [current] = await tx.$queryRaw<{sent_at:Date;pending_voice:string|null}[]>`SELECT m.sent_at,
      CASE WHEN m.body='' THEN m.voice_document_id END AS pending_voice FROM telegram_personal_invitation_jobs j
      JOIN telegram_context_messages m USING(user_id,session_id,chat_id,message_id) WHERE ${jobKey(job)}
        AND j.next_at>clock_timestamp() FOR UPDATE OF j`;
    if (!current) return;
    const bounds = Prisma.sql`user_id=${job.user_id}::uuid AND session_id=${job.session_id}::uuid AND chat_id=${job.chat_id}
      AND message_id<=${job.message_id} AND invitation_eligible AND sent_at >= (SELECT invitation_since FROM telegram_context_cursors WHERE grant_id=${job.grant_id}::uuid)
      AND sent_at >= ${current.sent_at}::timestamptz-${this.classifier.contextMinutes}*interval '1 minute'`;
    // Jobs advance in message order even when Telegram delivers a whole page at once.
    const messages = await tx.$queryRaw<InvitationMessage[]>`SELECT id,text,speaker,"sentAt" FROM (
      SELECT message_id AS id,left(body,600) AS text,CASE WHEN outgoing THEN 'owner' ELSE 'contact' END AS speaker,
        floor(extract(epoch FROM sent_at))::float8 AS "sentAt"
      FROM telegram_context_messages WHERE ${bounds}
      ORDER BY message_id DESC
      LIMIT ${this.classifier.contextMessages}) list ORDER BY id`;
    return { ...scope,messages,pendingVoice:current.pending_voice };
  }

  async runOnce(): Promise<boolean> {
    if (!this.classifier.enabled && !this.telegram) return false;
    const job = await this.claim();
    if (!job) return false;
    const before = await this.db.$transaction(tx => this.snapshot(tx,job));
    if (!before) return true;
    let decision: InvitationDecision | null = null;
    let transcript: string | undefined;
    try {
      if (before.pendingVoice) {
        const turn = before.messages.find(message => message.id === job.message_id);
        if (!this.telegram || !before.access_hash || !turn?.sentAt) throw new Error("Missing Telegram voice context");
        const started = Date.now();
        try {
          transcript = invitationText(await this.telegram.transcribeInvitationVoice({
          userId:job.user_id,sessionId:job.session_id,chatId:job.chat_id,grantId:job.grant_id,
          peer:{kind:"user",id:job.chat_id,hash:before.access_hash},
        }, {id:job.message_id,date:turn.sentAt,speaker:turn.speaker,voiceDocumentId:before.pendingVoice}),4096);
        } finally {
          const duration_ms = Date.now() - started;
          const outcome = transcript === undefined ? "retry" : transcript ? "ok" : "skipped";
          observeStage("telegram_voice_transcription", outcome, duration_ms);
          this.log.log({event:"telegram_voice_transcription", outcome, duration_ms, operation_id:job.token});
        }
      } else {
        decision = await this.classifier.classify(before.messages,job.message_id,before.zone);
      }
    } catch { /* The durable job retains its position and retries below. */ }
    await this.db.$transaction(async tx => {
      const after = await this.snapshot(tx,job);
      if (!after) return;
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        await tx.$executeRaw`UPDATE telegram_personal_invitation_jobs SET next_at=now(),token=NULL WHERE ${jobKey(job)}`;
        return;
      }
      if (transcript !== undefined) {
        await tx.$queryRaw`SELECT set_config('app.personal_invitation_mode', CASE WHEN EXISTS
          (SELECT 1 FROM telegram_personal_invitation_cursors WHERE session_id=${job.session_id}::uuid
          AND chat_id=${job.chat_id} AND owns_invitations) THEN 'rules' ELSE ${this.config.telegramInvitationMode ?? "llm"}::text END,true)`;
        // The existing source-change trigger queues the resolved text, or removes an unusable voice job.
        await tx.$executeRaw`UPDATE telegram_context_messages SET body=${transcript},invitation_eligible=${!!transcript}
          WHERE user_id=${job.user_id}::uuid AND session_id=${job.session_id}::uuid AND chat_id=${job.chat_id}
            AND message_id=${job.message_id} AND voice_document_id=${before.pendingVoice}`;
        return;
      }
      if (!decision) {
        await tx.$executeRaw`UPDATE telegram_personal_invitation_jobs SET attempts=least(attempts+1,20),token=NULL,
          next_at=clock_timestamp()+least(900,power(2,least(attempts,10))) * interval '1 second' WHERE ${jobKey(job)}`;
        return;
      }
      await this.apply(tx,job,after,decision);
      await tx.$executeRaw`DELETE FROM telegram_personal_invitation_jobs WHERE ${jobKey(job)}`;
    });
    return true;
  }

  private async apply(tx: Prisma.TransactionClient,job: Claim,snapshot: Snapshot,decision: InvitationDecision) {
    const anchor = snapshot.messages.find(m => m.id === decision.anchorId);
    if (decision.action === "none" || !anchor || !anchor.sentAt) return;
    const trigger = snapshot.messages.find(m => m.id === job.message_id);
    if (!trigger?.sentAt) return;
    const pending = decision.action === "suggest";
    const evidence = decision.evidenceIds ?? snapshot.messages.filter(m => m.id >= anchor.id).map(m => m.id);
    await saveInvitationDecision(tx,{personalGrantId:job.grant_id},{
      userId:job.user_id,chatId:job.chat_id,anchor:anchor.id,trigger:trigger.id,date:trigger.sentAt,revision:trigger.id,
      status:pending ? "pending" : "withdrawn",contact:pending ? invitationText(snapshot.contact,160) : "",
      title:pending ? decision.title : "",evidence,proposedAt:pending ? decision.scheduledAt ?? null : null,
    });
  }
}
