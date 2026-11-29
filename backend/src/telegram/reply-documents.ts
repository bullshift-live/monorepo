import { DatabaseService } from "../database/database.service";
import { excerptAroundMatch, searchTerms } from "../knowledge/passage-search";

// Contact-specific material is supplied separately for direct messages.
// Only unassigned library documents may supplement a reply in a group.
export async function replyDocuments(db:DatabaseService, user:string, message:string) {
  const terms = searchTerms(message);
  if (!terms.length) return [];
  const hits = await db.$queryRaw<{title:string;text:string}[]>`WITH words AS (
    SELECT DISTINCT stem FROM unnest(${terms}::text[]) term
    CROSS JOIN LATERAL unnest(tsvector_to_array(to_tsvector(
      CASE WHEN term ~ '[А-Яа-яЁё]' THEN 'russian'::regconfig ELSE 'english'::regconfig END,term))) stem
  ), search AS (
    SELECT to_tsquery('simple',string_agg(quote_literal(stem) ||
      CASE WHEN length(stem)>=4 THEN ':*' ELSE '' END,' | ')) AS q FROM words
  ), ranked AS (
    SELECT k.id,k.title,p.text,p.ordinal,
      ts_rank(to_tsvector('simple',p.text),q) + ts_rank(to_tsvector('simple',k.title),q) AS score
    FROM knowledge_items k JOIN knowledge_passages p ON p.item_id=k.id CROSS JOIN search
    WHERE k.user_id=${user}::uuid AND k.enabled AND k.status='ready' AND k.kind='document' AND k.person_id IS NULL
      AND (to_tsvector('simple',p.text) @@ q OR to_tsvector('simple',k.title) @@ q)
  ), limited AS (
    SELECT *,row_number() OVER (PARTITION BY id ORDER BY score DESC,ordinal) AS n FROM ranked
  ) SELECT title,text FROM limited WHERE n<=2 ORDER BY score DESC,id,ordinal LIMIT 5`;
  return hits.map(hit=>({title:hit.title,excerpt:excerptAroundMatch(hit.text,terms) ?? hit.text.slice(0,700)}));
}
