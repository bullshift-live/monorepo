import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { suggestionAccess } from "./suggestion-access";

type Source = { connectionId: string } | { personalGrantId: string };
type Decision = {
  userId: string; chatId: string; anchor: number; trigger: number;
  date: number; revision: number; status: "pending" | "withdrawn";
  title: string; contact: string; evidence: number[]; proposedAt: Date | null;
};

/** Serialize decisions with deletion receipts for every referenced message. Lock sorted IDs
 * so overlapping decisions from different readers acquire locks in the same order. */
export async function lockInvitationMessages(tx: Prisma.TransactionClient,userId: string,chatId: string,ids: number[]) {
  const keys = [...new Set(ids)].sort((a,b)=>a-b).map(id=>JSON.stringify(["telegram-invitation",userId,chatId,id]));
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(key,0))
    FROM unnest(${keys}::text[]) WITH ORDINALITY AS locks(key,n) ORDER BY n`;
}

/** Both Telegram APIs use the same peer, message IDs and server timestamps.
 * Provider revision counters only order edits delivered by the same writer. */
export async function saveInvitationDecision(tx: Prisma.TransactionClient, source: Source, d: Decision) {
  const referenced = [d.anchor,...d.evidence,d.trigger];
  await lockInvitationMessages(tx,d.userId,d.chatId,referenced);
  if (d.status === "pending") {
    const deleted = await tx.$queryRaw<{id:string}[]>`SELECT s.id FROM meeting_suggestions s
      WHERE s.user_id=${d.userId}::uuid AND s.chat_id=${d.chatId} AND s.status='deleted'
        AND s.message_id=ANY(${referenced}::bigint[]) AND ${suggestionAccess()} LIMIT 1`;
    if (deleted.length) return;
  }
  const connectionId = "connectionId" in source ? source.connectionId : null;
  const grantId = "personalGrantId" in source ? source.personalGrantId : null;
  const writer = connectionId === null ? "grant:" + grantId : "connection:" + connectionId;
  const [existing] = await tx.$queryRaw<{id:string}[]>`SELECT s.id FROM meeting_suggestions s
    WHERE s.user_id=${d.userId}::uuid AND s.chat_id=${d.chatId} AND s.message_id=${d.anchor}::bigint AND
      (s.status IN ('accepted','dismissed') OR s.connection_id=${connectionId} OR s.personal_grant_id=${grantId}::uuid
        OR ${suggestionAccess()})
    ORDER BY (s.status IN ('accepted','dismissed','deleted')) DESC,(s.connection_id IS NOT DISTINCT FROM ${connectionId} AND s.personal_grant_id IS NOT DISTINCT FROM ${grantId}::uuid) DESC,s.created_at,s.id LIMIT 1 FOR UPDATE OF s`;
  if (!existing) {
    await tx.$executeRaw`INSERT INTO meeting_suggestions
      (id,user_id,connection_id,personal_grant_id,chat_id,message_id,message_date,revision,decision_trigger_id,decision_writer,
        contact_name,title,status,evidence_ids,proposed_scheduled_at)
      VALUES (${randomUUID()}::uuid,${d.userId}::uuid,${connectionId},${grantId}::uuid,${d.chatId},${d.anchor},
        ${d.date},${d.revision},${d.trigger},${writer},${d.contact},${d.title},${d.status},${d.evidence}::bigint[],${d.proposedAt})
      ON CONFLICT DO NOTHING`;
    return;
  }
  await tx.$executeRaw`UPDATE meeting_suggestions SET connection_id=${connectionId},personal_grant_id=${grantId}::uuid,
    status=${d.status},title=${d.title},contact_name=${d.contact},
    evidence_ids=${d.evidence}::bigint[], proposed_scheduled_at=${d.proposedAt}, message_date=${d.date},
    decision_trigger_id=${d.trigger}, decision_writer=${writer}, revision=${d.revision}
    WHERE id=${existing.id}::uuid AND status IN ('pending','withdrawn') AND (
      (message_date,coalesce(decision_trigger_id,message_id))<(${d.date}::bigint,${d.trigger}::bigint)
      OR ((message_date,coalesce(decision_trigger_id,message_id))=(${d.date}::bigint,${d.trigger}::bigint)
        AND coalesce(decision_writer,'connection:'||connection_id,'grant:'||personal_grant_id::text)=${writer} AND revision<=${d.revision}::bigint))`;
}
