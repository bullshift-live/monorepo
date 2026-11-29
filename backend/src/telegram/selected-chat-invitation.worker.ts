import { observeStage } from "../common/metrics";
import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { DatabaseService } from "../database/database.service";
import { writeDecision } from "./business-dialogue";
import { meetingInvitation } from "./business-webhook";
import { invitationSchedule } from "./invitation-schedule";
import { TelegramInvitationClassifier, MAX_INVITATION_MESSAGE_CHARS, type InvitationDecision, type InvitationMessage } from "./telegram-invitation-classifier";
import { invitationText } from "./invitation-text";
import { TelegramClientService } from "./telegram-client.service";
import type { Peer } from "./telegram-context-page";

type Claim = { live_owned:boolean; session_id: string; chat_id: string; grant_id: string; peer: Peer; high_id: number; failures: number };
type Message = InvitationMessage & { sentAt: number };
type VoiceTurn = { id:number; date:number; speaker:"owner"|"contact"; senderId?:string; voiceDocumentId:string };
type Scope = {user_id:string;subject:string;zone:string|null;title:string;since:Date;dialogue:Message[];
  pending_voice:(VoiceTurn & {text:string})|null};
const active = Prisma.sql`s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND u.personal_telegram_enabled
  AND EXISTS (SELECT 1 FROM auth_identities i WHERE i.user_id=u.id AND i.provider='telegram' AND i.subject=s.telegram_user->>'id')`;

@Injectable()
export class SelectedChatInvitationWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(SelectedChatInvitationWorker.name);
  private timer?: NodeJS.Timeout;
  private work?: Promise<void>;
  private stopped = false;
  private lastSweep = 0;

  constructor(private readonly db: DatabaseService, private readonly telegram: TelegramClientService,
    private readonly classifier: TelegramInvitationClassifier) {}

  onApplicationBootstrap() {
    if (!this.telegram.contextSyncConfigured) return;
    const poll = () => {
      if (this.work || this.stopped) return;
      this.work = this.drain().catch(() => this.log.warn("Personal invitation polling will retry"))
        .finally(() => { this.work = undefined; });
    };
    this.timer = setInterval(poll, 1000);
    this.timer.unref();
    poll();
  }

  async onModuleDestroy() { this.stopped = true; clearInterval(this.timer); await this.work; }

  private async drain() {
    while (!this.stopped && await this.runOnce()) { /* Continue with the oldest due grant. */ }
  }

  async runOnce() {
    if (Date.now() - this.lastSweep >= 60_000) {
      await this.db.$executeRaw`UPDATE telegram_personal_invitation_cursors SET dialogue='[]',pending_voice=NULL,dialogue_expires_at=NULL
        WHERE dialogue_expires_at<=clock_timestamp()`;
      this.lastSweep = Date.now();
    }
    const lease = randomUUID();
    const [grant] = await this.db.$queryRaw<Claim[]>`WITH due AS (
      SELECT c.session_id,c.chat_id,s.live_owned FROM telegram_personal_invitation_cursors c
      JOIN telegram_sessions s ON s.id=c.session_id JOIN app_users u ON u.id=s.app_owner_id
      WHERE c.next_at<=statement_timestamp() AND ${active} AND (c.owns_invitations OR ${!this.classifier.enabled})
      AND (s.live_rpc_after IS NULL OR s.live_rpc_after<=now())
        AND (NOT s.live_owned OR s.connection_expires_at<=now() OR s.connection_token=ANY(${this.telegram.liveTokens ?? []}::uuid[]))
      ORDER BY c.next_at,c.session_id,c.chat_id LIMIT 1 FOR UPDATE OF c SKIP LOCKED
    ) UPDATE telegram_personal_invitation_cursors c SET lease_token=${lease}::uuid, next_at=clock_timestamp()+interval '2 minutes'
      FROM due WHERE (c.session_id,c.chat_id)=(due.session_id,due.chat_id) RETURNING c.*,due.live_owned`;
    if (!grant) return false;
    const match = Prisma.sql`c.grant_id=${grant.grant_id}::uuid AND c.session_id=${grant.session_id}::uuid
      AND c.chat_id=${grant.chat_id} AND c.lease_token=${lease}::uuid`;
    try {
      const page = await this.telegram.readInvitations(grant.session_id, grant.chat_id, grant.grant_id, grant.peer, grant.high_id,
        this.classifier.enabled ? "llm" : "rules");
      // Commit each reply and its cursor together. After an outage (including mid-page),
      // the next replica resumes with the bounded dialogue that produced the last decision.
      for (const row of page.messages.filter(row => row.id > grant.high_id).sort((a,b) => a.id-b.id)) {
        const initial = await this.scope(this.db, match, false);
        if (!initial) return true;
        if (row.date < Math.floor(initial.since.getTime()/1000)) continue;
        const prepared = row.voiceDocumentId
          ? await this.voiceText(grant,match,initial,{id:row.id,date:row.date,speaker:row.speaker,
              senderId:row.senderId,voiceDocumentId:row.voiceDocumentId})
          : {text:row.text,scope:initial};
        if (!prepared) return true; // Access or lease changed during transcription.
        const {text,scope} = prepared;
        if (!text) continue;
        const message: Message = {id:row.id, speaker:row.speaker, senderId:row.senderId, sentAt:row.date,
          text:invitationText(text, MAX_INVITATION_MESSAGE_CHARS)};
        const cutoff = message.sentAt - this.classifier.contextMinutes*60;
        const dialogue = [...scope.dialogue.filter(item => item.id < message.id && item.sentAt >= cutoff), message]
          .slice(-this.classifier.contextMessages);
        const group = grant.peer.kind === "chat" || grant.peer.kind === "channel";
        if (group && row.notifyGroup) {
          // Make the notification available before waiting for meeting suggestion generation.
          const start = Date.now();
          let outcome: "error" | "ok" | "skipped" = "error";
          try {
            const n = await this.db.$executeRaw`INSERT INTO telegram_group_notification_messages
              (grant_id,session_id,chat_id,message_id,sender_id,sender_name,outgoing,body,voice_document_id,sent_at,reply_to_id,link_preview)
              SELECT c.grant_id,c.session_id,c.chat_id,${row.id},${row.senderId ?? null},${row.senderName ?? null},
                ${row.speaker==="owner"},${text},${row.voiceDocumentId ?? null},${new Date(row.date*1000)},
                ${row.replyToId ?? null}::int,${row.linkPreview ?? null}
              FROM telegram_personal_invitation_cursors c JOIN telegram_sessions s ON s.id=c.session_id
              JOIN app_users u ON u.id=s.app_owner_id WHERE ${match} AND ${active} AND c.next_at>clock_timestamp()
              ON CONFLICT(grant_id,message_id) DO NOTHING`;
            outcome = n ? "ok" : "skipped";
          } finally {
            const duration_ms = Date.now()-start;
            observeStage("telegram_group_notification",outcome,duration_ms);
            this.log.debug({event:"telegram_group_notification",outcome,duration_ms,operation_id:lease});
          }
        }
        const decision = this.classifier.enabled ?
          await this.classifier.classify(dialogue, message.id, scope.zone, group) : this.rules(message,scope.zone);
        if (!decision) throw new Error("Invitation classifier unavailable");
        const applied = await this.db.$transaction(async tx => {
          const current = await this.scope(tx,match,true);
          if (!current) return false;
          if (current.zone !== scope.zone || JSON.stringify(current.dialogue) !== JSON.stringify(scope.dialogue)) {
            await tx.$executeRaw`UPDATE telegram_personal_invitation_cursors c SET next_at=clock_timestamp(),lease_token=NULL WHERE ${match}`;
            return false;
          }
          await this.apply(tx,grant,current,message,decision);
          const keep = this.classifier.enabled ? dialogue : [];
          await tx.$executeRaw`UPDATE telegram_personal_invitation_cursors c SET high_id=${message.id},pending_voice=NULL,dialogue=${JSON.stringify(keep)}::jsonb,
            dialogue_expires_at=${keep.length ? new Date(Date.now()+this.classifier.contextMinutes*60_000) : null},
            next_at=clock_timestamp()+interval '2 minutes' WHERE ${match}`;
          return true;
        });
        if (!applied) return true;
      }
      await this.db.$executeRaw`UPDATE telegram_personal_invitation_cursors c SET high_id=greatest(high_id,${page.highId}),failures=0,lease_token=NULL,pending_voice=NULL,
        next_at=clock_timestamp()+${page.backlog ? 0 : grant.live_owned ? 120 : 30}*interval '1 second' WHERE ${match}`;
    } catch (error) {
      const flood = Number((error as {seconds?: number})?.seconds);
      const rateLimited = Number.isSafeInteger(flood) && flood > 0;
      const wait = rateLimited ? flood : Math.min(900, 2 ** Math.min(10, grant.failures + 1));
      await this.db.$transaction(async tx => {
        const updated = await tx.$executeRaw`UPDATE telegram_personal_invitation_cursors c SET failures=CASE WHEN ${rateLimited} THEN failures ELSE least(20,failures+1) END,lease_token=NULL,
          next_at=clock_timestamp()+${wait}*interval '1 second' WHERE ${match}`;
        if (updated && rateLimited) await tx.$executeRaw`UPDATE telegram_personal_invitation_cursors SET
          next_at=greatest(next_at,clock_timestamp()+${wait}*interval '1 second') WHERE session_id=${grant.session_id}::uuid AND lease_token IS NULL`;
      });
    }
    return true;
  }

  private async voiceText(grant: Claim, match: Prisma.Sql, scope: Scope, turn: VoiceTurn) {
    const prior = scope.pending_voice;
    if (prior && prior.id === turn.id && prior.voiceDocumentId === turn.voiceDocumentId &&
      prior.date === turn.date && prior.speaker === turn.speaker && prior.senderId === turn.senderId) return {text:prior.text,scope};
    const text = invitationText(await this.telegram.transcribeInvitationVoice({
      sessionId:grant.session_id,chatId:grant.chat_id,grantId:grant.grant_id,peer:grant.peer,
    },turn),4096);
    return this.db.$transaction(async tx => {
      const current = await this.scope(tx,match,true);
      if (!current) return;
      await tx.$executeRaw`UPDATE telegram_personal_invitation_cursors c SET dialogue=${JSON.stringify(current.dialogue)}::jsonb,
        pending_voice=${JSON.stringify({...turn,text})}::jsonb,
        dialogue_expires_at=clock_timestamp()+${this.classifier.contextMinutes}*interval '1 minute' WHERE ${match}`;
      return {text,scope:current};
    });
  }

  private async scope(tx: Prisma.TransactionClient, match: Prisma.Sql, lock: boolean) {
    const [scope] = await tx.$queryRaw<Scope[]>`SELECT u.id AS user_id,s.telegram_user->>'id' AS subject,u.preferences->>'time_zone' AS zone,
        c.title,g.created_at AS since,CASE WHEN c.dialogue_expires_at>clock_timestamp() THEN c.pending_voice END AS pending_voice,
        CASE WHEN c.dialogue_expires_at>clock_timestamp() THEN c.dialogue ELSE '[]'::jsonb END AS dialogue
      FROM telegram_personal_invitation_cursors c JOIN telegram_selected_chats g USING(session_id,chat_id)
      JOIN telegram_sessions s ON s.id=c.session_id JOIN app_users u ON u.id=s.app_owner_id
      WHERE ${match} AND ${active} AND (c.owns_invitations OR ${!this.classifier.enabled}) AND c.next_at>clock_timestamp() ${lock ? Prisma.sql`FOR UPDATE OF c FOR SHARE OF s,u,g` : Prisma.empty}`;
    return scope;
  }

  private rules(message: Message, zone: string | null): InvitationDecision {
    if (message.speaker === "contact" && meetingInvitation(message.text)) return {action:"suggest", anchorId:message.id,
      title:invitationText(message.text.replace(/\s+/g," ").trim(),200), evidenceIds:[message.id],
      scheduledAt:invitationSchedule(message,message,zone)};
    return {action:"none",anchorId:null,title:""};
  }

  private async apply(tx: Prisma.TransactionClient, grant: Claim, scope: Scope, message: Message, decision: InvitationDecision) {
    if (decision.action === "none" || decision.anchorId === null) return;
    const connectionId = "personal:" + grant.grant_id;
    await tx.telegramBusinessConnection.upsert({where:{id:connectionId},update:{},
      create:{id:connectionId,telegramSubject:scope.subject,enabled:true,revision:0}});
    const chat = {userId:scope.user_id,connectionId,chatId:grant.chat_id,timeZone:scope.zone};
    await writeDecision(tx,chat,{...message,date:message.sentAt,revision:message.id,contact:invitationText(scope.title,160),edited:false},
      decision.anchorId,decision.action === "suggest" ? "pending" : "withdrawn",decision.title,decision.evidenceIds ?? [],decision.scheduledAt ?? null);
  }

}
