import { ServiceUnavailableException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { suggestionAccess } from "./suggestion-access";
import { lockInvitationMessages, saveInvitationDecision } from "./invitation-owner";
import { invitationText } from "./invitation-text";
import { MAX_INVITATION_MESSAGE_CHARS, type InvitationMessage } from "./telegram-invitation-classifier";

export type Chat = { userId: string; connectionId: string; chatId: string; timeZone: string | null };
export type Update = { id: number; date: number; sentAt: number; revision: number; speaker: InvitationMessage["speaker"]; text: string; contact: string; edited: boolean };
type Entry = InvitationMessage & { sentAt: number | null; revision: bigint; claim: string };
export type Snapshot = { chat: Chat; update: Update; claim: string; entries: Entry[] };

type Tx = Prisma.TransactionClient;
function inChat(chat: Chat) {
  return Prisma.sql`user_id=${chat.userId}::uuid AND connection_id=${chat.connectionId} AND chat_id=${chat.chatId}`;
}

// Existing Business-only accounts keep their bot grant. Personal integrations use the selected chats.
export function authorizedBusinessChat(chatId: Prisma.Sql) {
  return Prisma.sql`(u.personal_telegram_enabled IS NULL OR (u.personal_telegram_enabled AND EXISTS (
    SELECT 1 FROM telegram_sessions ts JOIN telegram_selected_chats g ON g.session_id=ts.id
    WHERE ts.app_owner_id=u.id AND ts.revoked_at IS NULL AND ts.expires_at>clock_timestamp() AND g.chat_id=${chatId}
  )))`;
}

export async function lockBusinessOwner(tx: Tx, connectionId: string, chatId: string) {
  // Serialize one dialogue's short writes; row locks keep the connection enabled through commit.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([connectionId,chatId])},0))`;
  const [owner] = await tx.$queryRaw<{ user_id: string; telegram_subject: string; time_zone: string | null; recent_revision: bigint | null }[]>`
    SELECT i.user_id,c.telegram_subject,u.preferences->>'time_zone' AS time_zone,CASE WHEN c.updated_at > now()-interval '7 days' THEN c.revision END AS recent_revision
    FROM telegram_business_connections c
    JOIN auth_identities i ON i.provider='telegram' AND i.subject=c.telegram_subject
    JOIN app_users u ON u.id=i.user_id
    WHERE c.id=${connectionId} AND c.enabled AND ${authorizedBusinessChat(Prisma.sql`${chatId}`)} FOR SHARE OF c,i,u`;
  return owner;
}

export async function writeDecision(tx: Tx, chat: Chat, update: Update, anchor: number,
  status: "pending" | "withdrawn", title: string, evidence: number[], proposedAt: Date | null = null) {
  return saveInvitationDecision(tx,{connectionId:chat.connectionId},{
    userId:chat.userId,chatId:chat.chatId,anchor,trigger:update.id,date:update.date,revision:update.revision,
    status,title,contact:status === "pending" ? update.contact : "",evidence,proposedAt,
  });
}

export async function redactDeleted(tx: Tx, chat: Chat, ids: number[], revision: number) {
  if (!ids.length) return;
  await lockInvitationMessages(tx,chat.userId,chat.chatId,ids);
  const deleted = Prisma.sql`ARRAY[${Prisma.join(ids)}]::bigint[]`;
  await tx.$executeRaw`DELETE FROM telegram_invitation_messages WHERE ${inChat(chat)} AND message_id=ANY(${deleted})`;
  await tx.$executeRaw`UPDATE meeting_suggestions s SET status=CASE WHEN s.message_id=ANY(${deleted}) THEN 'deleted' ELSE 'withdrawn' END,
    title='',contact_name='',evidence_ids='{}',proposed_scheduled_at=NULL,decision_writer='deleted',
    message_date=greatest(message_date,floor(extract(epoch FROM statement_timestamp()))::bigint)
    WHERE s.user_id=${chat.userId}::uuid AND s.chat_id=${chat.chatId} AND ${suggestionAccess()}
      AND s.status IN ('pending','withdrawn') AND (s.message_id=ANY(${deleted}) OR s.evidence_ids && ${deleted})`;
  // A deletion can arrive before its original message. Keep a redacted receipt.
  const values = ids.map(n => Prisma.sql`(${randomUUID()}::uuid,${chat.userId}::uuid,${chat.connectionId},${chat.chatId},
    ${n}::bigint,0,${revision}::bigint,'','','deleted')`);
  await tx.$executeRaw`INSERT INTO meeting_suggestions(id,user_id,connection_id,chat_id,message_id,message_date,revision,contact_name,title,status)
    VALUES ${Prisma.join(values)} ON CONFLICT (connection_id,chat_id,message_id) DO UPDATE
    SET status='deleted',title='',contact_name='',evidence_ids='{}',proposed_scheduled_at=NULL,message_date=extract(epoch FROM now())::bigint,revision=EXCLUDED.revision
    WHERE meeting_suggestions.user_id=EXCLUDED.user_id AND meeting_suggestions.status IN ('pending','withdrawn')`;
}

async function readWindow(tx: Tx, chat: Chat): Promise<Entry[]> {
  const rows = await tx.$queryRaw<{ id: bigint; sent_at: bigint | null; speaker: Entry["speaker"]; text: string; revision: bigint; claim: string }[]>`
    SELECT message_id AS id,sent_at,speaker,content AS text,revision,claim FROM telegram_invitation_messages
    WHERE ${inChat(chat)} AND expires_at>clock_timestamp() ORDER BY message_id`;
  return rows.map(({ sent_at, ...row }) => ({ ...row, id: Number(row.id), sentAt: sent_at === null ? null : Number(sent_at) }));
}

async function redactEditSummaries(tx: Tx, chat: Chat, update: Update) {
  // The summary may have been written by another authorized source for the same Telegram peer.
  await tx.$executeRaw`UPDATE meeting_suggestions s SET status='withdrawn',title='',contact_name='',evidence_ids='{}',proposed_scheduled_at=NULL,
      message_date=greatest(message_date,${update.date}),revision=${update.revision},decision_trigger_id=${update.id},
      decision_writer=${"connection:"+chat.connectionId}
    WHERE s.user_id=${chat.userId}::uuid AND s.chat_id=${chat.chatId} AND ${suggestionAccess()} AND status='pending'
      AND (${update.id}::bigint=ANY(evidence_ids) OR (message_id=${update.id}::bigint AND
        (message_date,revision) <= (${update.date}::bigint,${update.revision}::bigint)))`;
}

export async function redactStoredEdit(tx: Tx, chat: Chat, update: Update) {
  const where = inChat(chat);
  // In rules mode and after the user acts, retain only a version marker until the existing TTL.
  const redacted = await tx.$executeRaw`UPDATE telegram_invitation_messages SET content='',processed=true,
      claim=${randomUUID()}::uuid,message_date=${update.date},revision=${update.revision}
    WHERE ${where} AND message_id=${update.id}::bigint AND (message_date,revision)<(${update.date}::bigint,${update.revision}::bigint)`;
  if (redacted) await redactEditSummaries(tx,chat,update);
}

export async function stageDialogue(tx: Tx, chat: Chat, update: Update, limit: number, minutes: number, voice = false): Promise<Snapshot | undefined> {
  const expiry = new Date(Math.min(Date.now(), update.date * 1000) + minutes * 60_000);
  if (expiry.getTime() <= Date.now()) return;
  const where = inChat(chat);
  const [receipt] = await tx.$queryRaw<{ status: string }[]>`
    SELECT status FROM meeting_suggestions WHERE ${where} AND message_id=${update.id}::bigint`;
  if (receipt && ["deleted","accepted","dismissed"].includes(receipt.status)) {
    if (update.edited) await redactStoredEdit(tx,chat,update);
    return;
  }
  const claim = randomUUID();
  const changed = await tx.$executeRaw`INSERT INTO telegram_invitation_messages
    (user_id,connection_id,chat_id,message_id,message_date,sent_at,revision,speaker,content,expires_at,claim)
    VALUES (${chat.userId}::uuid,${chat.connectionId},${chat.chatId},${update.id}::bigint,${update.date}::bigint,${update.sentAt}::bigint,
      ${update.revision}::bigint,${update.speaker},${invitationText(update.text,MAX_INVITATION_MESSAGE_CHARS)},${expiry},${claim}::uuid)
    ON CONFLICT (user_id,connection_id,chat_id,message_id) DO UPDATE SET message_date=EXCLUDED.message_date,sent_at=EXCLUDED.sent_at,
      revision=EXCLUDED.revision,speaker=EXCLUDED.speaker,
      content=CASE WHEN ${voice} AND telegram_invitation_messages.revision=EXCLUDED.revision
        THEN telegram_invitation_messages.content ELSE EXCLUDED.content END,expires_at=EXCLUDED.expires_at,
      claim=EXCLUDED.claim,claimed_at=now(),processed=false
    WHERE (telegram_invitation_messages.message_date,telegram_invitation_messages.revision)<(EXCLUDED.message_date,EXCLUDED.revision)
       OR (telegram_invitation_messages.revision=EXCLUDED.revision AND NOT telegram_invitation_messages.processed
        AND telegram_invitation_messages.claimed_at<now()-${voice ? 2 : 1}*interval '1 minute')`;
  if (!changed) {
    const [busy] = await tx.$queryRaw<{ exists: number }[]>`SELECT 1 AS exists FROM telegram_invitation_messages WHERE ${where}
      AND message_id=${update.id}::bigint AND revision=${update.revision}::bigint AND NOT processed`;
    if (busy) throw new ServiceUnavailableException("Telegram invitation analysis in progress");
    return;
  }
  if (update.edited) await redactEditSummaries(tx,chat,update);
  await tx.$executeRaw`DELETE FROM telegram_invitation_messages WHERE ${where} AND
    (expires_at<=clock_timestamp() OR message_id IN (SELECT message_id FROM telegram_invitation_messages
      WHERE ${where} AND expires_at>clock_timestamp() ORDER BY message_id DESC OFFSET ${limit}))`;
  const entries = await readWindow(tx,chat);
  return entries.some(e => e.claim === claim) ? { chat, update, claim, entries } : undefined;
}

export async function currentSnapshot(tx: Tx, snapshot: Snapshot): Promise<Snapshot | undefined> {
  const owner = await lockBusinessOwner(tx,snapshot.chat.connectionId,snapshot.chat.chatId);
  if (owner?.user_id !== snapshot.chat.userId) return;
  const entries = await readWindow(tx,snapshot.chat);
  return entries.some(e => e.claim === snapshot.claim) ? { ...snapshot, chat: { ...snapshot.chat, timeZone: owner.time_zone }, entries } : undefined;
}

export function sameWindow(a: Snapshot, b: Snapshot) {
  return a.entries.length === b.entries.length && a.entries.every((e,i) => e.claim === b.entries[i].claim);
}

export async function saveBusinessTranscript(tx: Tx, snapshot: Snapshot, transcript: string) {
  const current = await currentSnapshot(tx,snapshot);
  if (!current) return;
  const text = invitationText(transcript.trim(),MAX_INVITATION_MESSAGE_CHARS);
  const where = inChat(snapshot.chat);
  const claim = randomUUID();
  // Bump the claim so any classifier reading the window before STT finishes must re-read it.
  await tx.$executeRaw`UPDATE telegram_invitation_messages SET content=${text},claim=${claim}::uuid,claimed_at=now()
    WHERE ${where} AND claim=${snapshot.claim}::uuid AND message_id=${snapshot.update.id}::bigint`;
  return currentSnapshot(tx, { ...current, claim, update: { ...snapshot.update, text } });
}

export async function releaseBusinessClaim(tx: Tx, snapshot: Snapshot) {
  await tx.$executeRaw`UPDATE telegram_invitation_messages SET claimed_at=now()-interval '3 minutes'
    WHERE ${inChat(snapshot.chat)} AND message_id=${snapshot.update.id}::bigint AND claim=${snapshot.claim}::uuid`;
}

export async function markProcessed(tx: Tx, snapshot: Snapshot) {
  await tx.$executeRaw`UPDATE telegram_invitation_messages SET processed=true WHERE ${inChat(snapshot.chat)}
    AND message_id=${snapshot.update.id}::bigint AND claim=${snapshot.claim}::uuid`;
}
