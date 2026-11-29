import { Prisma } from "@prisma/client";
import type { DatabaseService } from "../database/database.service";
import type { MaterialHit } from "./material-index.service";

type Row = { material_id: string; title: string; message_id: number; sent_at: Date; outgoing: boolean;
  body: string; stems: string[]; score: number };

/** Material positions normally identify offsets within the imported document. For Telegram archive
 * citations they identify offsets within the original message, addressed by telegram_message_id. */
export async function searchTelegramArchive(db: DatabaseService, userId: string, meetingId: string,
  query: string, origins: string[] | undefined, limit: number, signal: AbortSignal): Promise<MaterialHit[]> {
  if (origins?.length === 0 || signal.aborted) return [];
  const permitted = origins === undefined ? Prisma.empty : Prisma.sql`AND m.origin_key=ANY(${origins}::text[])`;
  const lookup = db.$queryRaw<Row[]>`
    WITH lexemes AS (
      SELECT DISTINCT stem
      FROM unnest(tsvector_to_array(to_tsvector('simple',${query.slice(0,4000)}))) token,
        LATERAL unnest(tsvector_to_array(to_tsvector(
          CASE WHEN token ~ '[а-яА-ЯёЁ]' THEN 'russian'::regconfig ELSE 'english'::regconfig END,token))) stem
      WHERE length(stem)>=3 OR stem ~ '^[0-9]{2}$' ORDER BY stem LIMIT 32
    ), terms AS (
      SELECT array_agg(stem) AS stems,string_agg(quote_literal(stem)||':*',' | ')::tsquery AS q FROM lexemes
    ), grants AS MATERIALIZED (
      SELECT m.id AS material_id,m.title,c.user_id,c.session_id,c.chat_id
      FROM meetings t JOIN meeting_materials m ON m.meeting_id=t.id
      JOIN telegram_context_cursors c ON c.grant_id=m.telegram_grant_id AND c.user_id=t.user_id
      JOIN telegram_sessions s ON s.id=c.session_id
      JOIN app_users u ON u.id=t.user_id
      JOIN auth_identities a ON a.provider='telegram' AND a.user_id=c.user_id AND a.subject=s.telegram_user->>'id'
      JOIN people_identities p ON p.provider='telegram' AND p.user_id=c.user_id AND p.external_id=c.chat_id
      LEFT JOIN meeting_briefings b ON b.meeting_id=t.id
      WHERE t.id=${meetingId}::uuid AND t.user_id=${userId}::uuid AND m.status='ready'
        AND m.origin_key='telegram:'||p.person_id::text||':'||c.chat_id ${permitted}
        AND (u.personal_telegram_enabled IS NULL OR (u.personal_telegram_enabled AND s.app_owner_id=u.id))
        AND s.revoked_at IS NULL AND s.expires_at>statement_timestamp()
        AND (t.person_id=p.person_id OR EXISTS (SELECT 1 FROM meeting_participants mp
          WHERE mp.meeting_id=t.id AND mp.person_id=p.person_id))
        AND (t.preparation_scope IS NULL OR
          ((t.preparation_scope->'telegram') ? m.origin_key AND (t.preparation_scope->'people') ? p.person_id::text))
        AND (b.calendar_scope IS NULL OR
          ((b.calendar_scope->'telegram') ? m.origin_key AND (b.calendar_scope->'people') ? p.person_id::text))
        AND (b.calendar_scope IS NOT NULL OR t.preparation_scope IS NOT NULL OR
          (coalesce(t.origin_key,'') NOT LIKE 'google:%'
          AND NOT EXISTS (SELECT 1 FROM auto_preparations ap WHERE ap.meeting_id=t.id)
          AND NOT EXISTS (SELECT 1 FROM calendar_publications cp WHERE cp.meeting_id=t.id)))
    )
    SELECT g.material_id,g.title,h.message_id,h.sent_at,h.outgoing,h.body,terms.stems,
      ts_rank_cd(to_tsvector('simple',h.body),terms.q) AS score
    FROM grants g JOIN telegram_context_messages h USING(user_id,session_id,chat_id) CROSS JOIN terms
    WHERE to_tsvector('simple',h.body) @@ terms.q
    ORDER BY score DESC,h.sent_at DESC,g.material_id,h.message_id DESC LIMIT ${limit}`;
  // Telegram archives can outgrow a single Live retrieval interval. Bound database
  // work as well as the amount of material delivered to the model.
  const transaction = db.$transaction([db.$executeRaw`SET LOCAL statement_timeout = '1s'`, lookup]);
  let stop: () => void;
  const aborted = new Promise<null>(resolve => { stop = () => resolve(null); });
  signal.addEventListener("abort", stop!, { once: true });
  let result;
  try {
    result = await Promise.race([transaction, aborted]);
  } finally {
    signal.removeEventListener("abort", stop!);
  }
  if (!result) return [];
  const [, rows] = result;
  if (signal.aborted) return [];
  return rows.map(row => {
    const lower = row.body.toLowerCase();
    const matches = row.stems.map(stem => lower.indexOf(stem)).filter(i => i>=0);
    let start = Math.max(0, (matches.length ? Math.min(...matches) : 0)-80);
    if (/[\uDC00-\uDFFF]/.test(row.body.charAt(start))) start--;
    let end = Math.min(row.body.length,start+600);
    if (/[\uDC00-\uDFFF]/.test(row.body.charAt(end))) end--;
    const date = row.sent_at.toISOString();
    return { material_id:row.material_id, title:`${row.title} · ${date} · ${row.outgoing ? "Вы" : "Собеседник"}`,
      filename:null,url:null,ordinal:0,start_offset:start,end_offset:end,excerpt:row.body.slice(start,end),
      telegram_message_id:row.message_id, telegram_sent_at:date, score:row.score };
  });
}
