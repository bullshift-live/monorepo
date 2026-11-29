import { Injectable } from "@nestjs/common";
import { createHash } from "node:crypto";
import { DatabaseService } from "../database/database.service";
import { KnowledgeGbrainService } from "../knowledge/knowledge-gbrain.service";
import { MaterialEmbeddingsService } from "../meetings/material-embeddings.service";
import { readAgenda } from "./meeting-agenda";
import { catalog, catalogWithPortraits, scope } from "./memory-local-catalog";
import { drivePassage, type Evidence } from "./memory.types";

type ProfileFocus = "overview" | "behavior" | "commitments";
type Row = { origin?: string; stems?: string[]; key: string; kind: string; title: string; body: string; href: string | null; stamp: Date | null };
// A Drive attachment has a meeting-local ID. Keep the upstream identity internal
// so equal excerpts can share a citation without changing existing evidence IDs.
const driveOrigin = `CASE WHEN r.kind='drive' THEN CASE split_part(r.key,':',1)
  WHEN 'material' THEN (SELECT m.origin_key FROM materials m WHERE m.id=split_part(r.key,':',2)::uuid)
  WHEN 'document' THEN (SELECT k.origin_key FROM library k WHERE k.id=split_part(r.key,':',2)::uuid)
  END END AS origin`;
const quoteLimit = 700;
const noise = new Set("i a an is do did does can we you me my what when how about that which the with was were our are have has tell please show from this for and of to in by on as it at or be что это для нам вам про какие какой когда если чем как был было были или мне мои мой меня меня тут есть где что так из мы вы во на по за".split(" "));

function queryWords(query: string) {
  return [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])]
    .filter(w => w.length > 1 && !noise.has(w)).slice(0, 40);
}

function aliases(words: string[]) {
  const text = words.join(" ");
  const names: Record<string, RegExp> = {
    commitment: /commitment|deadline|due date|обязательств|срок/,
    contact_note: /contact notes?|мои заметки|заметк.*контакт/,
    moment: /saved moments?|marked moments?|сохран[её]нн.*момент/,
    decision: /decision|решени/, report: /report|отч[её]т/,
  };
  return Object.keys(names).filter(kind => names[kind].test(text));
}

function excerpt(row: Row, offset: number): Evidence {
  const date = row.stamp?.toISOString();
  const revision = createHash("sha256").update(JSON.stringify([row.kind,row.title,row.body,row.href,date])).digest("base64url");
  let end = offset + quoteLimit;
  if (/[\uDC00-\uDFFF]/.test(row.body.charAt(end))) end--;
  return { id: `local~${row.key}~${offset}~${revision}`, kind: row.kind,
    ...(row.origin && { [drivePassage]: JSON.stringify([row.origin,offset,row.body.slice(offset,end)]) }),
    title: row.title.slice(0, 480), quote: row.body.slice(offset,end), ...(row.href && {href:row.href}), ...(date && {date}) };
}

const indexed = `
  SELECT 'document:'||k.id||':'||p.ordinal AS key, p.embedding AS embedding
  FROM library k JOIN knowledge_passages p ON p.item_id=k.id
  WHERE k.kind='document' AND p.embedding_model=$3 AND p.embedding_dimensions=$4::int AND p.embedding IS NOT NULL
  UNION ALL
  SELECT 'material:'||m.id||':'||c.ordinal,c.embedding FROM materials m JOIN material_chunks c ON c.material_id=m.id
  WHERE m.index_status='ready' AND c.embedding_model=$3 AND c.dimensions=$4::int
  UNION ALL
  SELECT CASE i.kind WHEN 'report' THEN 'report:'||i.report_id||':summary'
    ELSE 'commitment:'||i.commitment_id END, v.embedding FROM person_memory_items i
  JOIN contacts p ON p.id=i.person_id AND p.user_id=i.user_id
  JOIN person_memory_vectors v ON v.source_id=i.source_id AND v.content_hash=i.content_hash
  WHERE v.model=$3 AND v.dimensions=$4::int`;

@Injectable()
export class MemoryLocalSources {
  constructor(private readonly db: DatabaseService, private readonly embeddings: MaterialEmbeddingsService,
    private readonly pages: KnowledgeGbrainService) {}

  private async semantic(owner: string, person: string | null, query: string) {
    if (!this.embeddings.isConfigured()) return [];
    const params = [owner,person,this.embeddings.model,this.embeddings.dimensions];
    const available = await this.db.query(`${scope} SELECT 1 FROM (${indexed}) i LIMIT 1`,params);
    if (!available.rowCount) return [];
    try {
      const [vector] = await this.embeddings.embed([query.slice(0,4000)], AbortSignal.timeout(2000));
      const hits = await this.db.query<{ key: string }>(`${scope}, vectors AS MATERIALIZED (${indexed})
        SELECT key FROM vectors WHERE embedding <=> $5::vector <= 0.75
        ORDER BY embedding <=> $5::vector,key LIMIT 10`, [...params,JSON.stringify(vector)]);
      return hits.rows.map(row => row.key);
    } catch { return []; }
  }

  agenda(owner: string, person: string | null) {
    return readAgenda(this.db, owner, person);
  }

  async contactOverview(owner: string, person: string | null, subject: string, focus: ProfileFocus = "overview", variants: string[] = []) {
    if (person && !subject) return this.personEvidence(owner,person,focus);
    if (!subject) return [];
    const normalize = (name: string) => name.normalize("NFKC").trim().replace(/\s+/gu," ");
    const name = normalize(subject);
    const qualified = name.includes(" ");
    const handles = name.match(/@[\p{L}\p{N}_]+/gu) ?? [];
    const names = [name, ...variants.map(normalize).filter(candidate => candidate &&
      (!qualified || candidate.includes(" ")) && handles.every(handle =>
        candidate.toLowerCase().split(" ").includes(handle.toLowerCase())))];
    const matches = await this.db.query<{id: string}>(`WITH candidates AS (
      SELECT id, lower(regexp_replace(btrim(normalize(name,NFKC)), '[[:space:]]+', ' ', 'g')) AS full_name
      FROM people WHERE user_id=$1::uuid AND ($2::uuid IS NULL OR id=$2::uuid)
    ), named AS (
      SELECT id, full_name, split_part(full_name,' ',1) AS first FROM candidates
    ) SELECT id FROM named WHERE EXISTS (
      SELECT 1 FROM unnest($3::text[]) AS variants(alias)
      WHERE full_name=lower(alias) OR first=lower(alias)
        OR (alias=$4 AND alias ~* '^[а-яё]+$' AND
          (to_tsvector('russian',first) @@ plainto_tsquery('russian',alias)
          OR (first ~ 'ей$' AND lower(alias) IN (left(first,-1)||'я',left(first,-1)||'ю',
            left(first,-1)||'е',left(first,-1)||'ем'))))
    ) ORDER BY id LIMIT 6`, [owner, person, names, name]);
    if (!matches.rows.length) return [];
    const candidates = matches.rows;
    if (candidates.length > 1) {
      const names = await this.db.query<Row>(`${catalogWithPortraits} SELECT * FROM overview_sources
        WHERE kind='contact' AND key=ANY($3::text[]) ORDER BY title,key`,
        [owner,person,candidates.map(row => "contact:"+row.id)]);
      return names.rows.map(row => excerpt(row,0));
    }
    return this.personEvidence(owner,candidates[0].id,focus);
  }

  async personEvidence(owner: string, person: string, focus: ProfileFocus = "overview") {
    const {rows} = await this.db.query<Row>(`${catalogWithPortraits}, ranked AS (
      SELECT *, row_number() OVER (PARTITION BY split_part(key,':',1) ORDER BY stamp DESC NULLS LAST,key) AS position FROM overview_sources
      WHERE body<>'' AND (key LIKE 'portrait:%' OR kind IN ('contact_note','commitment','report','meeting','contact'))
      ) SELECT * FROM ranked ORDER BY
        CASE WHEN $3='behavior' AND key LIKE 'portrait:%' AND title LIKE '% · behavior' AND position<=4 THEN 0
          WHEN $3='commitments' AND kind='commitment' AND position<=4 THEN 0 ELSE 1 END,
        position, CASE WHEN kind='contact_note' THEN 0 WHEN key LIKE 'portrait:%' AND title LIKE '% · behavior' THEN 1
        WHEN kind='commitment' THEN 2 WHEN key LIKE 'portrait:%' THEN 3 WHEN kind='report' THEN 4 WHEN kind='meeting' THEN 5 ELSE 6 END,
        stamp DESC NULLS LAST,key LIMIT 8`, [owner,person,focus]);
    return rows.map(row => excerpt(row,0));
  }

  async search(owner: string, person: string | null, query: string): Promise<Evidence[]> {
    const words = queryWords(query);
    if (!words.length) return [];
    const keys = await this.semantic(owner, person, query);
    const {rows} = await this.db.query<Row>(`${catalog}, terms AS (
      SELECT to_tsquery('simple',string_agg(quote_literal(stem)||':*',' | ')) AS q, array_agg(stem ORDER BY length(stem) DESC) AS stems FROM (
        SELECT DISTINCT unnest(tsvector_to_array(to_tsvector(CASE WHEN word ~ '[а-яё]' THEN 'russian'::regconfig
          ELSE 'english'::regconfig END,word))) AS stem FROM unnest($3::text[]) word
        UNION SELECT unnest($3::text[])) t WHERE stem<>''
      ), ranked AS (
        SELECT sources.*,terms.stems,ts_rank(to_tsvector('simple',body),q) + ts_rank(to_tsvector('simple',title),q)
          + CASE WHEN key=ANY($4::text[]) THEN 0.24 / array_position($4::text[], key) ELSE 0 END
          + CASE WHEN kind=ANY($5::text[]) THEN 0.015 ELSE 0 END AS score
        FROM sources CROSS JOIN terms WHERE body<>'' AND (to_tsvector('simple',body) @@ q
          OR to_tsvector('simple',title) @@ q OR key=ANY($4::text[]) OR kind=ANY($5::text[]))
      ), per_record AS (
        SELECT ranked.*,row_number() OVER (
          PARTITION BY split_part(key,':',1),split_part(key,':',2)
          ORDER BY score DESC,key) AS position FROM ranked
      ) SELECT r.*, ${driveOrigin} FROM per_record r WHERE position<=3 ORDER BY score DESC,stamp DESC NULLS LAST,key LIMIT 48`,
    [owner,person,words,keys,aliases(words)]);
    const current = await this.hydrateDecisions(owner,person,rows,3);
    const quotes = new Set<string>();
    const hits: Evidence[] = [];
    for (const row of current) {
      const lower = row.body.toLowerCase();
      const offsets = (row.stems ?? words).map(w => lower.indexOf(w)).filter(at => at >= 0);
      let offset = offsets.length ? Math.max(0,Math.min(...offsets)-120) : 0;
      if (/[\uDC00-\uDFFF]/.test(row.body.charAt(offset))) offset--;
      const hit = excerpt(row,offset);
      // Keep separate provenance for independent sources that happen to agree.
      const dedup = hit[drivePassage] ?? JSON.stringify([hit.href,hit.kind,hit.quote]);
      if (!quotes.has(dedup)) hits.push(hit);
      quotes.add(dedup);
      if (hits.length === 18) break;
    }
    return hits;
  }

  async resolve(owner: string, person: string | null, refs: Evidence[]): Promise<Evidence[]> {
    const selected = refs.flatMap(ref => {
      const match = /^local~([^~]{1,180})~(\d{1,8})~[\w-]{43}$/.exec(ref.id);
      return match ? [{id:ref.id,key:match[1],offset:Number(match[2])}] : [];
    });
    const agenda = refs.some(ref => ref.id.startsWith("agenda:")) ? [await this.agenda(owner,person)] : [];
    if (!selected.length) return agenda;
    const portraits = selected.some(item => item.key.startsWith("portrait:") || item.key.startsWith("contact:"));
    const {rows} = await this.db.query<Row>(`${portraits ? catalogWithPortraits : catalog} SELECT r.*, ${driveOrigin} FROM ${portraits ? "overview_sources" : "sources"} r WHERE key=ANY($3::text[])`,
      [owner,person,selected.map(item => item.key)]);
    const current = new Map((await this.hydrateDecisions(owner,person,rows)).map(row => [row.key,row]));
    return agenda.concat(selected.flatMap(item => {
      const row = current.get(item.key);
      if (!row || !row.body || item.offset >= row.body.length) return [];
      const hit = excerpt(row,item.offset);
      return hit.id === item.id ? [hit] : [];
    }));
  }

  private async hydrateDecisions(owner: string, person: string | null, rows: Row[], limit = rows.length) {
    const remote = rows.filter(row => row.key.startsWith("decision-page:")).slice(0,limit);
    if (!remote.length) return rows;
    const query = `${scope} SELECT d.id, d.title, k.id AS source, k.connection_id, k.page_ref FROM library d
      JOIN library k ON d.source_id=k.id AND k.kind='gbrain'
      JOIN mcp_connections c ON c.id=k.connection_id AND c.user_id=d.user_id AND c.status='connected'
      WHERE d.id=ANY($3::uuid[]) AND d.kind='decision'`;
    const params = [owner,person,remote.map(r => r.key.split(":")[1])];
    type Page = { id:string; title:string; source:string; connection_id:string; page_ref:string };
    const before = await this.db.query<Page>(query,params);
    const fetched = new Map<string, Awaited<ReturnType<KnowledgeGbrainService["readPage"]>>>();
    for (let i=0; i<before.rows.length; i+=3) {
      await Promise.all(before.rows.slice(i,i+3).map(async row => {
        const page = await this.pages.readPage(owner,row.connection_id,row.page_ref,AbortSignal.timeout(3000)).catch(() => null);
        fetched.set(JSON.stringify(row),page);
      }));
    }
    const after = await this.db.query<Page>(query,params);
    const valid = new Map(after.rows.map(row => [`decision-page:${row.id}:${row.source}`,{title:row.title,page:fetched.get(JSON.stringify(row))}]));
    return rows.flatMap(row => {
      if (!row.key.startsWith("decision-page:")) return [row];
      const current = valid.get(row.key);
      if (!current?.page || current.title !== row.title) return [];
      const page = current.page;
      return [{...row,title:`${row.title} · ${page.title} · ${page.locator}`,body:page.text}];
    });
  }
}
