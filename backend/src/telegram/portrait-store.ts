import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import type { DatabaseService } from "../database/database.service";

type Grant = {
  user_id: string;
  session_id: string;
  chat_id: string;
  grant_id: string;
  person_id: string;
};
type Source = {
  id: number;
  body: string;
  outgoing: boolean;
  sent_at: Date;
  attachment?: { name: string; text: string } | null;
};
export type PortraitFact = {
  message_id: number;
  kind: string;
  text: string;
  topic_key?: string;
  evidence?: { message_id: number; quote: string }[];
};
export type PortraitBatch = Grant & {
  token: string;
  messages: Source[];
};

export function portraitHistoryDays() {
  const days = Number(process.env.TELEGRAM_PORTRAIT_HISTORY_DAYS ?? 30);
  if (!Number.isSafeInteger(days) || days < 1 || days > 30)
    throw new Error("TELEGRAM_PORTRAIT_HISTORY_DAYS must be between 1 and 30");
  return days;
}

function bootstrapStart() {
  return Prisma.sql`coalesce(c.portrait_since,c.portrait_bootstrap_at - ${portraitHistoryDays()}::integer * interval '24 hours')`;
}

// All consumers use the cursor alias c. The bootstrap boundary is frozen on
// first claim; later changes to defaults cannot widen access for existing grants.
export function portraitHistoryStart() {
  return Prisma.sql`greatest(telegram_portrait_month_start(),${bootstrapStart()})`;
}

export async function claimPortraitBatch(db: DatabaseService): Promise<PortraitBatch | null> {
  return db.$transaction(async tx => {
    const [grant] = await tx.$queryRaw<(Grant & { since: Date })[]>`SELECT g.*, ${bootstrapStart()} AS since
      FROM telegram_context_cursors c JOIN telegram_portrait_grants g USING(grant_id)
      WHERE c.portrait_monthly_due<=statement_timestamp()
      ORDER BY c.portrait_monthly_due,c.grant_id LIMIT 1 FOR UPDATE OF c SKIP LOCKED`;
    if (!grant) return null;

    const messages = await tx.$queryRaw<Source[]>`SELECT message_id AS id, outgoing, sent_at,
      CASE WHEN invitation_eligible THEN body ELSE '' END AS body,
      CASE WHEN portrait_attachment_text IS NOT NULL THEN jsonb_build_object(
        'name',coalesce(portrait_attachment->>'name','Вложение'),'text',portrait_attachment_text) END AS attachment
      FROM telegram_context_messages WHERE user_id=${grant.user_id}::uuid AND session_id=${grant.session_id}::uuid
        AND chat_id=${grant.chat_id} AND portrait_source_verified AND (invitation_eligible OR portrait_attachment_text IS NOT NULL)
        AND sent_at>=greatest(telegram_portrait_month_start(),${grant.since}::timestamptz) AND sent_at<=statement_timestamp()
      ORDER BY sent_at,message_id`;
    const token = randomUUID();
    await tx.$executeRaw`UPDATE telegram_context_cursors SET portrait_since=${grant.since}::timestamptz,
      portrait_monthly_claim=${token}::uuid,portrait_dirty=false,
      portrait_monthly_due=clock_timestamp()+interval '12 minutes' WHERE grant_id=${grant.grant_id}::uuid`;
    return { ...grant, token, messages };
  }, { timeout: 30_000 });
}

function currentLease(batch: PortraitBatch) {
  const first = batch.messages[0]?.sent_at ?? null;
  return Prisma.sql`c.grant_id=${batch.grant_id}::uuid AND g.grant_id=c.grant_id
    AND g.person_id=${batch.person_id}::uuid AND c.portrait_monthly_claim=${batch.token}::uuid
    AND c.portrait_monthly_due>clock_timestamp()
    AND (${first}::timestamptz IS NULL OR ${first}::timestamptz>=${portraitHistoryStart()})`;
}

// A long analysis may issue several provider requests. Renew and recheck the
// grant before each disclosure; source edits also fence this token.
export async function renewPortraitBatch(db: DatabaseService, batch: PortraitBatch): Promise<boolean> {
  const changed = await db.$executeRaw`UPDATE telegram_context_cursors c
    SET portrait_monthly_due=clock_timestamp()+interval '12 minutes'
    FROM telegram_portrait_grants g WHERE ${currentLease(batch)}`;
  return changed === 1;
}

export async function finishPortraitBatch(db: DatabaseService, batch: PortraitBatch, facts: PortraitFact[]) {
  const sources = new Map(batch.messages.filter(m => !m.outgoing && m.body).map(m => [m.id, m]));
  const snapshot = facts.flatMap(fact => {
    const anchor = sources.get(fact.message_id);
    if (!anchor || !fact.evidence?.length) return [];
    const evidence = fact.evidence.flatMap(ref => {
      const source = sources.get(ref.message_id);
      return source && ref.quote && source.body.includes(ref.quote) ? [{ ...ref, sent_at: source.sent_at }] : [];
    });
    if (evidence.length !== fact.evidence.length || !evidence.some(ref => ref.message_id === anchor.id)) return [];
    return [{ ...fact, sent_at: anchor.sent_at, evidence }];
  });

  // The first included UTC day to leave the 30-day window invalidates the whole
  // analysis, including facts which relied on that day's context indirectly.
  const first = batch.messages[0]?.sent_at;
  const validUntil = first ? new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), first.getUTCDate()+30)) : null;
  // Source edits, deletions and relinks clear portrait_monthly_claim in the same DB
  // transaction as the change. Appends leave the claim intact and set dirty.
  await db.$executeRaw`UPDATE telegram_context_cursors c SET
    portrait_snapshot=${JSON.stringify(snapshot)}::jsonb, portrait_snapshot_person_id=${batch.person_id}::uuid,
    portrait_valid_until=${validUntil}::timestamptz,portrait_refreshed_at=clock_timestamp(),portrait_monthly_claim=NULL,
    portrait_monthly_attempts=0,portrait_monthly_due=least(${validUntil}::timestamptz,
      CASE WHEN portrait_dirty THEN clock_timestamp()+monthly_portrait_refresh_delay(${snapshot.length>0}::boolean) END)
    FROM telegram_portrait_grants g WHERE ${currentLease(batch)}`;
}

export async function deferPortraitBatch(db: DatabaseService, batch: PortraitBatch) {
  await db.$executeRaw`UPDATE telegram_context_cursors SET portrait_monthly_claim=NULL,portrait_monthly_attempts=least(10,portrait_monthly_attempts+1),
    portrait_monthly_due=clock_timestamp()+least(1800,15*(1<<least(7,portrait_monthly_attempts)))*interval '1 second'
    WHERE grant_id=${batch.grant_id}::uuid AND portrait_monthly_claim=${batch.token}::uuid`;
}
