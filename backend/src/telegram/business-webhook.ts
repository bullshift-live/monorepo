import { telegramApiQueue } from "./telegram-api-queue";
import { BadRequestException, HttpException, Injectable, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { timingSafeEqual } from "node:crypto";
import { DatabaseService } from "../database/database.service";

import { businessVoiceFileId, downloadBusinessVoice } from "./business-voice";
import { TelegramInvitationVoiceService } from "./telegram-invitation-voice.service";
import { invitationSchedule } from "./invitation-schedule";
import { invitationText } from "./invitation-text";
import { TelegramInvitationClassifier, type InvitationDecision } from "./telegram-invitation-classifier";
import { currentSnapshot, lockBusinessOwner, markProcessed, redactDeleted, redactStoredEdit, sameWindow, saveBusinessTranscript, releaseBusinessClaim, stageDialogue, writeDecision,
  type Chat, type Snapshot, type Update } from "./business-dialogue";

type Fields = Record<string, unknown>;
function fields(value: unknown): Fields {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
}
function id(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function key(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}

export function meetingInvitation(text: string) {
  const subject = /встре[чт]|созвон|созванива|созвони|совещан|план[её]рк|гугл.?мит|zoom|meet\.google\.com|\b(meet(?:ing)?|call|sync)\b/iu;
  const intent = /давай|предлага|договор|назнач|заплан|провед|организ|собер|можем|сможе|удобно|завтра|сегодня|послезавтра|недел|понедель|вторник|сред[уы]|четверг|пятниц|суббот|воскресен|\d{1,2}[:.]\d{2}|в\s+\d{1,2}\b|во сколько|когда|let['’]?s|tomorrow|today|can we|shall we|schedule|monday|tuesday|wednesday|thursday|friday|next week/iu;
  const cancelled = /отмен|отложим|не (?:будет|сможем|получится|состоится|встречаемся|встретимся|созвонимся)|cancel(?:led|ed)?|called off/iu;
  return subject.test(text) && (intent.test(text) || /meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}/i.test(text)) && !cancelled.test(text);
}

@Injectable()
export class BusinessWebhookService {
  private lastReceiptCleanup = 0;
  private cleanup?: NodeJS.Timeout;

  constructor(private readonly db: DatabaseService, private readonly classifier: TelegramInvitationClassifier,
    private readonly voice: TelegramInvitationVoiceService) {}

  onModuleInit() {
    const sweep = () => this.db.$executeRaw`DELETE FROM telegram_invitation_messages WHERE expires_at<=clock_timestamp()`.catch(() => {});
    void sweep();
    this.cleanup = setInterval(sweep, 60_000);
    this.cleanup.unref();
  }

  onModuleDestroy() { clearInterval(this.cleanup); }

  async receive(secret: string | undefined, input: unknown) {
    const expected = process.env.TELEGRAM_BUSINESS_WEBHOOK_SECRET;
    if (!expected) throw new ServiceUnavailableException("Telegram Business webhook is not configured");
    const a = Buffer.from(secret ?? ""), b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new UnauthorizedException();
    const update = fields(input);
    const revision = update.update_id;
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) throw new BadRequestException("Invalid update_id");
    if (update.business_connection) {
      await this.connection(fields(update.business_connection), revision);
    } else if (update.business_message || update.edited_business_message || update.deleted_business_messages) {
      await this.message(fields(update.business_message ?? update.edited_business_message ?? update.deleted_business_messages), revision,
        Boolean(update.deleted_business_messages), Boolean(update.edited_business_message));
    }
    // Telegram retains outstanding updates for 24h. Keep redacted receipts through a longer retry window.
    if (Date.now() - this.lastReceiptCleanup > 3_600_000) {
      this.lastReceiptCleanup = Date.now();
      try {
        await this.db.$executeRaw`DELETE FROM meeting_suggestions WHERE id IN (
          SELECT id FROM meeting_suggestions WHERE status IN ('withdrawn','deleted') AND title=''
            AND created_at<now()-interval '48 hours' AND message_date<extract(epoch FROM now()-interval '48 hours')
          ORDER BY created_at LIMIT 10000)`;
      } catch { this.lastReceiptCleanup = 0; }
    }
    return { ok: true };
  }

  private async connection(connection: Fields, revision: number) {
    const subject = fields(connection.user).id;
    if (!key(connection.id) || !id(subject) || typeof connection.is_enabled !== "boolean") return;
    await this.db.$transaction(async tx => {
      const applied = await tx.$executeRaw`
        INSERT INTO telegram_business_connections (id,telegram_subject,enabled,revision)
        VALUES (${connection.id},${String(subject)},${connection.is_enabled},${revision}::bigint)
        ON CONFLICT (id) DO UPDATE SET enabled=EXCLUDED.enabled,revision=EXCLUDED.revision,updated_at=now()
        WHERE telegram_business_connections.telegram_subject=EXCLUDED.telegram_subject AND
          (telegram_business_connections.revision<EXCLUDED.revision OR telegram_business_connections.updated_at < now() - interval '7 days')`;
      if (applied && !connection.is_enabled) {
        await tx.$executeRaw`UPDATE telegram_context_cursors c SET last_webhook_at=NULL,
          webhook_generation=webhook_generation+1, next_at=CASE WHEN failures=0 THEN least(next_at,now()) ELSE next_at END
          FROM auth_identities i WHERE i.provider='telegram' AND i.subject=${String(subject)}
          AND c.user_id=i.user_id AND c.last_webhook_at IS NOT NULL`;
        await tx.$executeRaw`DELETE FROM telegram_invitation_messages WHERE connection_id=${connection.id}`;
        await tx.meetingSuggestion.updateMany({
          where: { connectionId: connection.id as string, status: "pending" }, data: { status: "withdrawn", title: "", proposedScheduledAt: null },
        });
      }
    });
  }

  private async recoverConnection(connectionId: string) {
    // A bot may already be connected when the application first registers its webhook.
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) throw new ServiceUnavailableException("Missing bot credentials for business connection lookup");
    let payload: Fields;
    try {
      const response = await telegramApiQueue(this.db).run(() => fetch(`https://api.telegram.org/bot${token}/getBusinessConnection`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ business_connection_id: connectionId }),
        signal: AbortSignal.timeout(4000), redirect: "error",
      }));
      if (response.status === 400 || response.status === 403) return;
      if (!response.ok) throw new Error();
      payload = fields(await response.json());
    } catch { throw new ServiceUnavailableException("Telegram connection lookup unavailable"); }
    if (payload.ok === true && fields(payload.result).id === connectionId) await this.connection(fields(payload.result), -1);
  }

  private async message(message: Fields, revision: number, deleted: boolean, edited: boolean) {
    const connectionId = message.business_connection_id;
    const chat = fields(message.chat);
    if (!key(connectionId) || chat.type !== "private" || !id(chat.id)) return;
    const chatId = String(chat.id);
    if (!await this.db.telegramBusinessConnection.findUnique({ where: { id: connectionId }, select: { id: true } })) {
      await this.recoverConnection(connectionId);
    }
    const voiceId = this.classifier.enabled && !message.has_protected_content ? businessVoiceFileId(fields(message.voice)) : undefined;
    const snapshot = await this.db.$transaction(async tx => {
      const owner = await lockBusinessOwner(tx,connectionId,chatId);
      if (!owner || chatId === owner.telegram_subject) return;
      // Telegram may choose a new random update_id after a week without updates.
      if (owner.recent_revision !== null && BigInt(revision) <= owner.recent_revision) return;
      const scope = { userId: owner.user_id, connectionId, chatId, timeZone: owner.time_zone };
      // A notification schedules an authorized MTProto read. It never creates a grant or advances the history cursor.
      const changedIds = deleted && Array.isArray(message.message_ids) ? message.message_ids :
        edited ? [message.message_id] : [];
      const verifyIds = changedIds.filter((n): n is number => id(n) && n <= 2147483647);
      await tx.$executeRaw`WITH woken AS (
        UPDATE telegram_context_cursors c SET webhook_generation=webhook_generation+1, last_webhook_at=clock_timestamp(),
          next_at=CASE WHEN failures=0 THEN least(next_at,clock_timestamp()) ELSE next_at END
        FROM telegram_sessions s,app_users u WHERE u.id=c.user_id AND c.user_id=${owner.user_id}::uuid AND c.chat_id=${chatId}
          AND c.session_id=s.id AND s.telegram_user->>'id'=${owner.telegram_subject}
          AND (u.personal_telegram_enabled IS NULL OR (u.personal_telegram_enabled AND s.app_owner_id=u.id))
          AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
        RETURNING c.grant_id,c.webhook_generation
      ) INSERT INTO telegram_context_verifications(grant_id,message_id,generation)
        SELECT DISTINCT w.grant_id,id,w.webhook_generation FROM woken w CROSS JOIN unnest(${verifyIds}::int[]) AS id
        ON CONFLICT (grant_id,message_id) DO UPDATE SET generation=EXCLUDED.generation`;
      if (deleted) {
        if (Array.isArray(message.message_ids)) await redactDeleted(tx,scope,[...new Set(message.message_ids.filter(id))],revision);
        return;
      }
      const from = fields(message.from);
      if (!id(message.message_id) || !id(message.date) || !id(from.id) || from.is_bot || message.sender_business_bot || message.forward_origin ||
          (String(from.id) !== chatId && String(from.id) !== owner.telegram_subject)) return;
      const text = typeof message.text === "string" ? message.text : typeof message.caption === "string" ? message.caption : "";
      const name = [chat.first_name,chat.last_name].filter(x => typeof x === "string" && x.trim()).join(" ");
      const contact = invitationText(name,160) || (typeof chat.username === "string" && invitationText(chat.username,160)) || chatId;
      const update: Update = { id: message.message_id, sentAt: message.date, date: id(message.edit_date) ? message.edit_date : message.date,
        revision, speaker: String(from.id) === owner.telegram_subject ? "owner" : "contact", text, contact, edited };
      if (this.classifier.enabled) {
        if (!edited && !text.trim() && !voiceId) return;
        return stageDialogue(tx,scope,update,this.classifier.contextMessages,this.classifier.contextMinutes, Boolean(voiceId));
      }
      if (edited) await redactStoredEdit(tx,scope,update);
      await this.apply(tx,scope,update,this.rules(update,scope.timeZone));
    });
    if (!snapshot) return;
    if (!voiceId || snapshot.update.text.trim()) return this.classify(snapshot);
    const cached = snapshot.entries.find(e => e.claim === snapshot.claim)?.text;
    if (cached) return this.classify({ ...snapshot, update: { ...snapshot.update, text: cached } });
    let transcript = "";
    try {
      const file = await downloadBusinessVoice(voiceId, telegramApiQueue(this.db));
      if (file) {
        if (!await this.db.$transaction(tx => currentSnapshot(tx,snapshot))) return;
        transcript = await this.voice.transcribe(file);
      }
    } catch (error) {
      if (!(error instanceof HttpException && [400,413].includes(error.getStatus()))) {
        await this.db.$transaction(tx => releaseBusinessClaim(tx,snapshot));
        throw new ServiceUnavailableException("Telegram voice transcription unavailable");
      }
    }
    const updated = await this.db.$transaction(tx => saveBusinessTranscript(tx,snapshot,transcript));
    if (updated) await this.classify(updated);
  }

  private rules(update: Update, zone: string | null): InvitationDecision {
    if (meetingInvitation(update.text)) return { action: "suggest", anchorId: update.id, scheduledAt: invitationSchedule(update,update,zone), title: invitationText(update.text.replace(/\s+/g," ").trim(),200) };
    return { action: "none", anchorId: null, title: "" };
  }

  private async classify(snapshot: Snapshot) {
    // A concurrent edit, delayed earlier message or deletion can change the model input.
    for (let attempt = 0; attempt < 2; attempt++) {
      const messages = snapshot.entries.filter(e => e.text.trim());
      const update = snapshot.update;
      const decision: InvitationDecision | null = update.text.trim() ? await this.classifier.classify(messages,update.id,snapshot.chat.timeZone) :
        { action: "none", anchorId: null, title: "" };
      const retry = await this.db.$transaction(async tx => {
        const current = await currentSnapshot(tx,snapshot);
        if (!current) return;
        if (!sameWindow(snapshot,current) || current.chat.timeZone !== snapshot.chat.timeZone) return current;
        if (!decision) {
          // Release only this delivery's lease so Telegram can retry immediately.
          await releaseBusinessClaim(tx,current);
          return "unavailable" as const;
        }
        await this.apply(tx,current.chat,update,decision);
        await markProcessed(tx,current);
      });
      if (retry === "unavailable") throw new ServiceUnavailableException("Telegram invitation analysis unavailable");
      if (!retry) return;
      snapshot = retry;
    }
    throw new ServiceUnavailableException("Telegram conversation changed during analysis");
  }

  private async apply(tx: Prisma.TransactionClient, chat: Chat, update: Update, decision: InvitationDecision) {
    if (decision.action === "suggest" && decision.anchorId !== null) {
      await writeDecision(tx,chat,update,decision.anchorId,"pending",decision.title,decision.evidenceIds ?? [],decision.scheduledAt ?? null);
    } else if (decision.action === "withdraw" && decision.anchorId !== null) {
      await writeDecision(tx,chat,update,decision.anchorId,"withdrawn","",[]);
    } else if (update.edited) {
      // A redacted edit may arrive before delivery of the original.
      await writeDecision(tx,chat,update,update.id,"withdrawn","",[]);
    }
  }
}
