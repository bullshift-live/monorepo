import { BadRequestException } from "@nestjs/common";
import { Prisma, type KnowledgeItem } from "@prisma/client";
import { createHash } from "node:crypto";
import { stringField, uuidField } from "../common/validation";
import type { KnowledgeService } from "./knowledge.service";
import type { DatabaseService } from "../database/database.service";

type Kind = "call" | "telegram";
type Evidence = { item_id: string | null; kind: Kind; ref: string; title: string; body: string; locator: string;
  segments: {author: string; text: string}[] | null };
type Stored = Pick<KnowledgeItem, "callEventId" | "telegramGrantId" | "telegramMessageId">;

export function evidenceFields(item: Stored) {
  if (item.callEventId != null) return { source_kind: "call", source_ref: String(item.callEventId) };
  if (item.telegramMessageId != null) return { source_kind: "telegram",
    source_ref: item.telegramGrantId ? `${item.telegramGrantId}:${item.telegramMessageId}` : null };
  return {};
}

export function evidenceKind(value: unknown): Kind {
  if (value !== "call" && value !== "telegram") throw new BadRequestException("Choose a call or Telegram source");
  return value;
}

function ids(kind: Kind, value: unknown) {
  const input = stringField(value, "source_ref", 64);
  if (kind === "call" && /^[1-9][0-9]{0,18}$/.test(input) && BigInt(input) <= 9223372036854775807n) return { callEventId: BigInt(input) };
  const match = /^([a-f0-9-]{36}):([1-9][0-9]{0,9})$/i.exec(input);
  if (kind === "telegram" && match && Number(match[2]) <= 2147483647) {
    return { telegramGrantId: uuidField(match[1], "grant_id"), telegramMessageId: Number(match[2]) };
  }
  throw new BadRequestException("Invalid decision source reference");
}

function queryParts(kind: Kind) {
  return kind === "call" ? {
    view: Prisma.sql`knowledge_call_evidence`, ref: Prisma.sql`e.event_id::text`,
    locator: Prisma.sql`e.meeting_id::text || ' · #' || e.event_id::text`, join: Prisma.sql`k.call_event_id=e.event_id`,
  } : {
    view: Prisma.sql`knowledge_telegram_evidence`, ref: Prisma.sql`e.grant_id::text || ':' || e.message_id::text`,
    locator: Prisma.sql`to_char(e.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI "UTC"') || ' · #' || e.message_id::text`,
    join: Prisma.sql`k.telegram_grant_id=e.grant_id AND k.telegram_message_id=e.message_id`,
  };
}

export async function listEvidence(db: DatabaseService, userId: string, kindValue: unknown, person: unknown, search: unknown) {
  const personId = uuidField(person, "person_id");
  const kind = evidenceKind(kindValue);
  const q = search === undefined ? "" : stringField(search, "q", 200, 0);
  const p = queryParts(kind);
  const sources = await db.$queryRaw<{id: string; title: string; excerpt: string}[]>`
    SELECT ${p.ref} AS id,e.title,left(e.body,280) AS excerpt FROM ${p.view} e
    WHERE e.user_id=${userId}::uuid AND e.person_id=${personId}::uuid
    AND (strpos(lower(e.title),lower(${q}))>0 OR strpos(lower(e.body),lower(${q}))>0)
    ORDER BY e.occurred_at DESC, ${kind === "call" ? Prisma.sql`e.event_id` : Prisma.sql`e.message_id`} DESC LIMIT 40`;
  return { sources };
}

export async function checkDecisionEvidence(db: DatabaseService, userId: string, personId: string, kindValue: unknown, ref: unknown) {
  const kind = evidenceKind(kindValue);
  const data = ids(kind, ref);
  const p = queryParts(kind);
  const condition = data.callEventId !== undefined ? Prisma.sql`e.event_id=${data.callEventId}::bigint`
    : Prisma.sql`e.grant_id=${data.telegramGrantId}::uuid AND e.message_id=${data.telegramMessageId}::int`;
  const rows = await db.$queryRaw<{title: string}[]>`SELECT e.title FROM ${p.view} e
    WHERE e.user_id=${userId}::uuid AND e.person_id=${personId}::uuid AND ${condition}`;
  if (!rows.length) throw new BadRequestException("Decision source unavailable");
  return { data, title: rows[0].title };
}

export async function savedEvidence(db: DatabaseService, userId: string, items: (Stored & {id: string})[], includeBody = true) {
  const groups = await Promise.all((["call", "telegram"] as const).map(async kind => {
    const itemIds = items.filter(item => evidenceFields(item).source_kind === kind).map(item => item.id);
    if (!itemIds.length) return [];
    const p = queryParts(kind);
    return db.$queryRaw<Evidence[]>`SELECT k.id AS item_id, ${kind} AS kind, ${p.ref} AS ref, e.title,
      ${includeBody ? Prisma.sql`left(e.body,12000)` : Prisma.sql`''`} AS body, ${p.locator} AS locator,
      ${kind === "call" && includeBody ? Prisma.sql`e.segments` : Prisma.sql`NULL::jsonb`} AS segments
      FROM knowledge_items k JOIN ${p.view} e ON k.user_id=e.user_id AND k.person_id=e.person_id AND ${p.join}
      WHERE k.user_id=${userId}::uuid AND k.id=ANY(${itemIds}::uuid[]) AND k.kind='decision'`;
  }));
  return new Map(groups.flat().map(row => [row.item_id!, row]));
}

export function evidenceVersion(row: Evidence) {
  return createHash("sha256").update(JSON.stringify([row.kind,row.ref,row.title,row.locator,row.body, ...(row.segments ?? [])])).digest("hex");
}

// Keep the source versions used to generate a cached briefing, including sources the model did
// not cite. A generated sentence can depend on any excerpt present in its input.
export async function readableBriefing(db: DatabaseService, userId: string, meetingId: string, payload: Prisma.JsonValue | undefined,
  knowledge?: KnowledgeService) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  if ("knowledge_versions" in payload) {
    const { knowledge_versions: versions, ...briefing } = payload;
    if (!knowledge || !Array.isArray(versions) || !versions.length || versions.length > 18) return null;
    const expected = new Map<string, string | null>();
    for (const version of versions) {
      if (!version || typeof version !== "object" || Array.isArray(version) || typeof version.item_id !== "string" ||
        !(version.revision === null || typeof version.revision === "string")) return null;
      expected.set(version.item_id, version.revision);
    }
    if (expected.size !== versions.length) return null;
    const current = await knowledge.currentRevisions(userId, meetingId, [...expected.keys()], undefined, true);
    return [...expected].every(([id, revision]) => current.has(id) && current.get(id) === revision) ? briefing : null;
  }
  // Older library briefings did not track every GBrain input, including uncited pages.
  if (payload.used_knowledge === true) return null;
  if (!("decision_versions" in payload)) return payload;
  const { decision_versions: versions, ...briefing } = payload;
  if (!Array.isArray(versions) || versions.length > 10) return null;
  const selected = await db.meetingKnowledgeSource.findMany({ where: { userId, meetingId, item: { kind: "decision", enabled: true } },
    select: { item: { select: { id: true, callEventId: true, telegramGrantId: true, telegramMessageId: true } } } });
  const current = await savedEvidence(db,userId,selected.map(row => row.item));
  for (const version of versions) {
    if (!version || typeof version !== "object" || Array.isArray(version) || typeof version.item_id !== "string") return null;
    const row = current.get(version.item_id);
    if (!row || version.revision !== evidenceVersion(row)) return null;
  }
  return briefing;
}
