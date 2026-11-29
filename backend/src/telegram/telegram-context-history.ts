import { Prisma } from "@prisma/client";
import { DatabaseService } from "../database/database.service";

type Row = { kind: number | null; message_id: number | null; sent_at: Date | null; body: string | null; outgoing: boolean | null };

const budget = 20_000;

/** Return a chronological meeting note drawn from the entire authorized cache. */
export async function cachedMeetingHistory(db: DatabaseService, userId: string, meetingId: string,
  sessionId: string, chatId: string, grantId: string): Promise<string | undefined> {
  const peer = Prisma.sql`h.user_id=scope.user_id AND h.session_id=scope.session_id AND h.chat_id=scope.chat_id AND h.body<>''`;
  const rows = await db.$queryRaw<Row[]>`
    WITH scope AS (
      SELECT c.user_id,c.session_id,c.chat_id,m.title,m.goals,m.instructions FROM telegram_context_cursors c
      JOIN meetings m ON m.id=${meetingId}::uuid AND m.user_id=c.user_id
      JOIN telegram_sessions s ON s.id=c.session_id
      JOIN auth_identities a ON a.user_id=c.user_id AND a.provider='telegram' AND a.subject=s.telegram_user->>'id'
      JOIN app_users u ON u.id=c.user_id
      WHERE (u.personal_telegram_enabled IS NULL OR (u.personal_telegram_enabled AND s.app_owner_id=u.id))
        AND c.user_id=${userId}::uuid AND c.session_id=${sessionId}::uuid AND c.chat_id=${chatId}
        AND c.grant_id=${grantId}::uuid AND c.checked AND c.fresh_until>statement_timestamp()
        AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
    ), terms AS (
      SELECT string_agg(quote_literal(word),' | ')::tsquery AS query FROM (
        SELECT DISTINCT word FROM scope,
        LATERAL unnest(tsvector_to_array(to_tsvector('simple',scope.title || ' ' || scope.instructions || ' ' || coalesce((
          SELECT string_agg(goal->>'text',' ') FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(scope.goals)='array' THEN scope.goals ELSE '[]'::jsonb END
          ) AS goal),'')))) AS word WHERE length(word)>2 ORDER BY word LIMIT 64
      ) keywords
    )
    SELECT picked.kind,picked.message_id,picked.sent_at,left(picked.body,${budget}::int) AS body,picked.outgoing FROM scope
    LEFT JOIN LATERAL (
      WITH bounds AS (
        SELECT (SELECT message_id FROM telegram_context_messages h WHERE ${peer} ORDER BY message_id LIMIT 1) AS first_id,
               (SELECT message_id FROM telegram_context_messages h WHERE ${peer} ORDER BY message_id DESC LIMIT 1) AS last_id
      ), timeline AS (
        -- Probe the primary key from the oldest message through the newest. Midpoints come
        -- first so short output budgets still cover the span even when messages are long.
        SELECT sample.*,point.position FROM bounds
        CROSS JOIN unnest(ARRAY[0,8,4,12,2,6,10,14,1,3,5,7,9,11,13,15]) WITH ORDINALITY point(fraction,position)
        CROSS JOIN LATERAL (
          SELECT h.message_id,h.sent_at,h.body,h.outgoing FROM telegram_context_messages h WHERE ${peer}
            AND h.message_id >= (first_id + (last_id::bigint-first_id)*point.fraction/16)::int
          ORDER BY h.message_id LIMIT 1
        ) sample
      ), topical AS (
        SELECT h.message_id,h.sent_at,h.body,h.outgoing,ts_rank(to_tsvector('simple',h.body),terms.query) AS score
          FROM telegram_context_messages h, terms WHERE ${peer} AND to_tsvector('simple',h.body) @@ terms.query
          ORDER BY score DESC,h.message_id DESC LIMIT 16
      ), recent AS (
        -- Each rendered line costs more than 32 characters before its text. 640 rows
        -- therefore cover every complete chat that could possibly fit in the note.
        SELECT h.message_id,h.sent_at,h.body,h.outgoing FROM telegram_context_messages h WHERE ${peer}
          ORDER BY h.message_id DESC LIMIT 640
      ), recent_budget AS (
        SELECT recent.*,sum(length(body)+30) OVER (ORDER BY message_id DESC) AS chars,
          row_number() OVER (ORDER BY message_id DESC) AS position FROM recent
      )
      SELECT message_id,sent_at,body,outgoing,1 AS kind,position FROM timeline
      UNION ALL
      SELECT message_id,sent_at,body,outgoing,2,row_number() OVER (ORDER BY score DESC,message_id DESC) FROM topical
      UNION ALL
      SELECT message_id,sent_at,body,outgoing,3,position FROM recent_budget WHERE chars<=${budget} OR position=1
    ) picked ON true ORDER BY picked.position,picked.kind`;
  if (!rows.length) return undefined;
  const candidates = new Map<number,string>();
  const matches = new Set<number>();
  for (const row of rows) {
    if (row.message_id && row.kind === 2) matches.add(row.message_id);
    if (row.message_id && row.sent_at && row.body && !candidates.has(row.message_id)) {
      candidates.set(row.message_id,`${row.sent_at.toISOString()} · ${row.outgoing ? "Вы" : "Собеседник"}: ${row.body}`);
    }
  }
  const fullLength = [...candidates.values()].reduce((length,line) => length + 1 + line.length,-1);
  const lines: [number,string][] = [];
  let remaining = budget;
  for (const [id, line] of candidates) {
    // Keep the complete matching Telegram message (up to 4096 characters plus the header).
    const limit = matches.has(id) ? 4_200 : 1_000;
    const excerpt = fullLength > budget && line.length > limit ? line.slice(0,limit - 1).replace(/[\uD800-\uDBFF]$/u,"") + "…" : line;
    const cost = excerpt.length + (lines.length ? 1 : 0);
    if (cost <= remaining) {
      lines.push([id,excerpt]);
      remaining -= cost;
    }
  }
  return lines.sort(([a],[b]) => a-b).map(([,line]) => line).join("\n");
}
