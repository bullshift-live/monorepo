import { BadRequestException, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import type { DatabaseService } from "../database/database.service";

type ChatEvidence = { message_id: number; actor: "owner" | "contact"; sent_at: string; quote: string };
export type TelegramAgreement = { id: string; text: string; chat_id: string; evidence: ChatEvidence[] };

type CommitmentRow = {
  id: string; person_id: string; report_id: string | null; meeting_id: string | null; who: string | null;
  what: string; due_date: string | null; status: string; event_ids: Prisma.JsonValue; created_at: Date; updated_at: Date;
  chat_id: string | null; evidence: ChatEvidence[] | null;
};

const telegramTasks = Prisma.sql`
  SELECT a.id,a.person_id,NULL::uuid AS report_id,NULL::uuid AS meeting_id,
    CASE a.actor WHEN 'owner' THEN 'Вы' WHEN 'both' THEN 'Вы и '||p.name ELSE p.name END AS who,
    a.text AS what,a.due_date,a.status,'[]'::jsonb AS event_ids,a.created_at,a.updated_at,a.chat_id,a.evidence
  FROM telegram_chat_actions a JOIN people p ON p.id=a.person_id AND p.user_id=a.user_id
  WHERE a.kind='commitment'`;

function commitmentView({ chat_id, evidence, ...item }: CommitmentRow) {
  return chat_id === null ? item : { ...item, source: "telegram" as const, chat_id, evidence };
}

export async function listPersonCommitments(db: DatabaseService, userId: string, personId: string, status: string,
  offset: number, limit: number) {
  const filter = status === "closed" ? Prisma.sql`WHERE status IN ('done','cancelled')` :
    status === "all" ? Prisma.empty : Prisma.sql`WHERE status=${status}`;
  const rows = await db.$queryRaw<CommitmentRow[]>`
    WITH available AS (
      SELECT c.id,c.person_id,c.report_id,m.id AS meeting_id,c.who,c.what,c.due_date,c.status,c.event_ids,
        c.created_at,c.updated_at,NULL::text AS chat_id,NULL::jsonb AS evidence
      FROM commitments c JOIN people p ON p.id=c.person_id
      JOIN meeting_reports r ON r.id=c.report_id AND r.status='ready' AND r.confirmed_at IS NOT NULL
      JOIN meetings m ON m.id=r.meeting_id AND m.person_id=p.id AND m.user_id=p.user_id
      WHERE p.id=${personId}::uuid AND p.user_id=${userId}::uuid
      UNION ALL
      ${telegramTasks} AND a.user_id=${userId}::uuid AND a.person_id=${personId}::uuid
    )
    SELECT id,person_id,report_id,meeting_id,who,what,to_char(due_date,'YYYY-MM-DD') AS due_date,status,
      event_ids,created_at,updated_at,chat_id,evidence FROM available
    ${filter} ORDER BY available.due_date ASC NULLS LAST,created_at DESC,id ASC
    OFFSET ${offset} LIMIT ${limit}`;
  if (!rows.length && !await db.person.findFirst({where:{id:personId,userId},select:{id:true}}))
    throw new NotFoundException("Person not found");
  return rows.map(commitmentView);
}

export async function updateTelegramCommitment(tx: Prisma.TransactionClient, userId: string, id: string,
  status: string | undefined) {
  // A rewind may remove the selected task while this request waits for q. Every
  // subsequent statement reads the active grant and the latest version again.
  const [grant] = await tx.$queryRaw<{grant_id: string}[]>`SELECT g.grant_id FROM telegram_chat_actions a
    JOIN telegram_portrait_grants g ON g.grant_id=a.grant_id AND g.person_id=a.person_id
    JOIN telegram_chat_action_cursors q ON q.grant_id=g.grant_id
    WHERE a.id=${id}::uuid AND a.user_id=${userId}::uuid AND g.user_id=a.user_id AND a.kind='commitment'
    FOR NO KEY UPDATE OF q`;
  if (!grant) throw new NotFoundException("Commitment not found");
  if (!status) throw new BadRequestException("Telegram commitments support status changes");
  const count = await tx.$executeRaw`INSERT INTO telegram_chat_action_overrides(id,status)
    SELECT a.id,${status}::text FROM telegram_chat_actions a
    WHERE a.id=${id}::uuid AND a.user_id=${userId}::uuid AND a.grant_id=${grant.grant_id}::uuid AND a.kind='commitment'
    ON CONFLICT(id) DO UPDATE SET status=EXCLUDED.status,
      updated_at=CASE WHEN (telegram_chat_action_overrides.status,telegram_chat_action_overrides.after_message_id)=
        (EXCLUDED.status,EXCLUDED.after_message_id) THEN telegram_chat_action_overrides.updated_at ELSE EXCLUDED.updated_at END`;
  if (!count) throw new NotFoundException("Commitment not found");
  const [row] = await tx.$queryRaw<CommitmentRow[]>`SELECT id,person_id,report_id,meeting_id,who,what,
    to_char(due_date,'YYYY-MM-DD') AS due_date,status,event_ids,created_at,updated_at,chat_id,evidence
    FROM (${telegramTasks} AND a.id=${id}::uuid AND a.user_id=${userId}::uuid) AS task`;
  if (!row) throw new NotFoundException("Commitment not found");
  return commitmentView(row);
}
