import { Prisma } from "@prisma/client";
import type { DatabaseService } from "../database/database.service";
import type { KnowledgeHit } from "./knowledge.service";

// Existing indexed passages keep the From and To headers in location.
export function participantMail(owner: string, meeting: string, location: Prisma.Sql) {
  return Prisma.sql`EXISTS (SELECT FROM meetings m JOIN people_identities i ON i.user_id=m.user_id AND i.provider='email'
    WHERE m.id=${meeting}::uuid AND m.user_id=${owner}::uuid
    AND (i.person_id=m.person_id OR EXISTS (SELECT FROM meeting_participants mp WHERE mp.meeting_id=m.id AND mp.person_id=i.person_id))
    AND i.external_id=ANY(regexp_split_to_array(lower(${location}), '[[:space:]<>,;()"]+')))`;
}

const key = Prisma.sql`'tg:'||grant_id::text||':'||message_id::text`;
const version = Prisma.sql`md5(jsonb_build_array(title,occurred_at,body)::text)`;

export function meetingChatHits(db: DatabaseService, owner: string, meeting: string, terms: string[], selectedMessageRefs: string[]) {
  return db.$queryRaw<KnowledgeHit[]>`SELECT 'knowledge' AS kind,${key} AS item_id,${key} AS source_id,
    title,title AS source_title,url,left(body,1200) AS excerpt,occurred_at::text||' · #'||message_id AS locator,
    ${version} AS revision
    FROM meeting_telegram_evidence, (
      SELECT to_tsquery('simple',string_agg(quote_literal(stem)||':*',' | ')) AS q
      FROM unnest(${terms}::text[]) word,
        LATERAL unnest(array_append(tsvector_to_array(to_tsvector(CASE WHEN word ~ '[а-яё]' THEN 'russian'::regconfig ELSE 'english'::regconfig END,word)),word)) stem
    ) query
    WHERE user_id=${owner}::uuid AND meeting_id=${meeting}::uuid AND to_tsvector('simple',body) @@ q
      AND (grant_id::text||':'||message_id::text) <> ALL(${selectedMessageRefs}::text[])
    ORDER BY ts_rank(to_tsvector('simple',body),q) DESC,occurred_at DESC,grant_id,message_id LIMIT 3`;
}

export function chatVersions(db: DatabaseService, owner: string, meeting: string, ids: string[]) {
  return db.$queryRaw<{id:string;revision:string}[]>`SELECT ${key} AS id,${version} AS revision
    FROM meeting_telegram_evidence WHERE user_id=${owner}::uuid AND meeting_id=${meeting}::uuid
    AND grant_id::text=ANY(${ids.map(id => id.split(":")[1])}::text[])
    AND message_id=ANY(${ids.map(id => Number(id.split(":")[2]))}::int[]) AND ${key}=ANY(${ids}::text[])`;
}
