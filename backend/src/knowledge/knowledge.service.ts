import { participantMail, meetingChatHits, chatVersions } from "./meeting-correspondence";
import { searchTerms, excerptAroundMatch } from "./passage-search";
import { createHash } from "node:crypto";
import { checkDecisionEvidence, evidenceFields, evidenceVersion, listEvidence, savedEvidence } from "./decision-evidence";
import { KnowledgeEmbeddingsService } from "./knowledge-embeddings.service";
import { BadRequestException, ConflictException, HttpException, Injectable, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { KnowledgeItem, Prisma } from "@prisma/client";
import { record, stringField, uuidField } from "../common/validation";
import { DatabaseService } from "../database/database.service";
import { KnowledgeGbrainService } from "./knowledge-gbrain.service";

const connectionAccess = { select: { status: true, userId: true } } as const;
const relatedSource = { connection: connectionAccess, source: { include: { connection: connectionAccess } } } as const;
const selectionContext = { item: { include: relatedSource }, meeting: { select: {
  personId: true, additionalParticipants: { select: { personId: true } },
} } } as const;

function audienceMatches(personId: string | null, roster: { personId: string | null; additionalParticipants: {personId: string}[] }) {
  return !personId || roster.personId === personId || roster.additionalParticipants.some(person => person.personId === personId);
}

type Mode = "briefing" | "manual" | "automatic";
export type KnowledgeHit = {
  kind: "knowledge"; item_id: string; title: string; excerpt: string; locator?: string;
  revision?: string | null; source_id?: string; source_title?: string; url?: string;
};

function pageRevision(page: { id: string; text: string; title: string; locator: string; url?: string }) {
  return "gbrain:" + createHash("sha256").update(JSON.stringify([page.id, page.title, page.locator, page.url, page.text])).digest("hex");
}

type Selection = Prisma.MeetingKnowledgeSourceGetPayload<{ include: typeof selectionContext }>;

function gbrainSource(item: Selection["item"], userId: string) {
  const source = item.kind === "decision" ? item.source : item;
  if (source?.kind !== "gbrain" || !source.enabled || source.status !== "ready" || source.userId !== userId ||
      source.connection?.userId !== userId || source.connection.status !== "connected" || !source.connectionId || !source.pageRef) return null;
  return { id: source.id, connection: source.connectionId, ref: source.pageRef };
}

function notionUrl(origin: string | null) {
  return origin?.startsWith("notion:") ? "https://www.notion.so/" + origin.split(":")[2].replaceAll("-", "") : undefined;
}

function view(item: KnowledgeItem, evidenceTitle?: string) {
  return {
    ...evidenceFields(item), ...(evidenceTitle && { source_title: evidenceTitle }),
    id: item.id, kind: item.kind, title: item.title, enabled: item.enabled, status: item.status,
    person_id: item.personId, condition: item.condition, source_id: item.sourceId,
    date: item.date?.toISOString().slice(0, 10) ?? null, created_at: item.createdAt,
    ...(item.kind === "document" && { origin: item.gmailMailboxId ? "gmail" : notionUrl(item.originKey) ? "notion" : item.originKey?.startsWith("drive:") ? "drive" : "upload" }),
    source_url: notionUrl(item.originKey),
    connection_id: item.connectionId, page_ref: item.pageRef,
  };
}

function validDate(value: unknown) {
  const text = stringField(value, "date", 10);
  const date = new Date(text + "T00:00:00Z");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || !Number.isFinite(+date) || date.toISOString().slice(0, 10) !== text)
    throw new BadRequestException("Invalid date");
  return date;
}

export function ruleApplies(condition: string | null, query: string, mode: Mode, atStart: boolean) {
  switch (condition) {
    case "price": return /цен[аыуе]|стоимост|бюджет|скидк|оплат|тариф|\b(pric\w*|costs?|budget\w*|discount\w*|payment\w*|fees?)\b/i.test(query);
    case "scope": return /объ[её]м|рамк[иа]|требован|границ|\b(scope|requirements?|deliverables?)\b/i.test(query);
    case "request": return mode === "manual";
    case "start": return atStart;
    default: return false;
  }
}

@Injectable()
export class KnowledgeService {
  constructor(private readonly db: DatabaseService, private readonly gbrain: KnowledgeGbrainService,
    private readonly embeddings: KnowledgeEmbeddingsService) {}

  async list(userId: string) {
    const items = await this.db.knowledgeItem.findMany({ where: { userId }, include: { _count: { select: { passages: true } } }, orderBy: [{ createdAt: "desc" }, { id: "asc" }] });
    const evidence = await savedEvidence(this.db, userId, items, false);
    return { items: items.map(item => ({ ...view(item, evidence.get(item.id)?.title), passage_count: item._count.passages })) };
  }

  decisionSources(userId: string, kind: unknown, person: unknown, q: unknown) {
    return listEvidence(this.db, userId, kind, person, q);
  }

  private async item(userId: string, rawId: string) {
    const item = await this.db.knowledgeItem.findFirst({ where: { id: uuidField(rawId, "id"), userId } });
    if (!item) throw new NotFoundException("Knowledge item not found");
    return item;
  }

  async detail(userId: string, id: string) {
    const item = await this.item(userId, id);
    const passages = await this.db.knowledgePassage.findMany({ where: { itemId: item.id }, orderBy: { ordinal: "asc" },
      select: { text: true, location: true }, take: 12 });
    const evidence = await savedEvidence(this.db, userId, [item], false);
    return { ...view(item, evidence.get(item.id)?.title), passages };
  }

  async create(userId: string, input: unknown) {
    const body = record(input);
    const { kind } = body;
    if (kind !== "rule" && kind !== "decision") throw new BadRequestException("Expected rule or decision");
    const title = stringField(body.title, "title", 2000);
    const personId = body.person_id == null && kind === "rule" ? null : uuidField(body.person_id, "person_id");
    const condition = kind === "rule" ? stringField(body.condition, "condition", 16) : null;
    if (condition && !["price", "scope", "start", "request"].includes(condition)) throw new BadRequestException("Invalid condition");
    const date = kind === "decision" ? validDate(body.date) : null;
    const sourceId = kind === "decision" && body.source_id != null ? uuidField(body.source_id, "source_id") : null;
    if (personId && !await this.db.person.findFirst({ where: { id: personId, userId }, select: { id: true } }))
      throw new NotFoundException("Person not found");
    const archive = body.source_ref != null || body.source_kind != null;
    if (archive && (kind !== "decision" || sourceId || !personId)) throw new BadRequestException("Choose one decision source");
    const evidence = archive ? await checkDecisionEvidence(this.db, userId, personId!, body.source_kind, body.source_ref) : null;
    if (sourceId) {
      const source = await this.item(userId, sourceId);
      if (!["document", "gbrain"].includes(source.kind) || source.status !== "ready"
        || (source.kind === "gbrain" && !(source.connectionId && source.pageRef &&
          await this.gbrain.readPage(userId, source.connectionId, source.pageRef))))
        throw new BadRequestException("Unavailable decision source");
    }
    return view(await this.db.knowledgeItem.create({ data: { userId, kind, title, personId, condition, date, sourceId, ...evidence?.data } }), evidence?.title);
  }

  async toggle(userId: string, id: string, input: unknown) {
    const { enabled } = record(input);
    if (typeof enabled !== "boolean") throw new BadRequestException("Expected boolean enabled");
    const itemId = uuidField(id, "id");
    return this.db.$transaction(async tx => {
      const items = await tx.knowledgeItem.updateManyAndReturn({ where: { id: itemId, userId }, data: { enabled } });
      if (!items[0]) throw new NotFoundException("Knowledge item not found");
      await tx.meetingBriefing.deleteMany({ where: { meeting: { userId, knowledgeSources: { some: {
        OR: [{ itemId }, { item: { sourceId: itemId } }],
      } } } } });
      return view(items[0]);
    });
  }

  async selection(userId: string, id: string) {
    const meeting = await this.db.meeting.findFirst({ where: { id: uuidField(id, "meeting_id"), userId },
      select: { knowledgeSources: { orderBy: { position: "asc" }, select: { itemId: true } } } });
    if (!meeting) throw new NotFoundException("Meeting not found");
    return { ids: meeting.knowledgeSources.map(row => row.itemId) };
  }

  async replace(userId: string, id: string, input: unknown) {
    const meetingId = uuidField(id, "meeting_id");
    const values = record(input).ids;
    if (!Array.isArray(values) || values.length > 10) throw new BadRequestException("Select up to ten items");
    const ids = values.map(value => uuidField(value, "item_id").toLowerCase());
    if (new Set(ids).size !== ids.length) throw new BadRequestException("Duplicate selection");
    return this.db.$transaction(async tx => {
      const [meeting] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM meetings
        WHERE id=${meetingId}::uuid AND user_id=${userId}::uuid FOR UPDATE`;
      if (!meeting) throw new NotFoundException("Meeting not found");
      if (meeting.status !== "draft") throw new ConflictException("Meeting is not a draft");
      const available = await tx.knowledgeItem.findMany({ where: { id: { in: ids }, userId }, select: { id: true, kind: true, connection: connectionAccess } });
      if (available.length !== ids.length) throw new NotFoundException("Unknown selection");
      const previous = await tx.meetingKnowledgeSource.findMany({ where: { meetingId }, orderBy: { position: "asc" } });
      const retained = new Set(previous.map(row => row.itemId));
      if (available.some(item => item.kind === "gbrain" && !retained.has(item.id) &&
        (item.connection?.status !== "connected" || item.connection.userId !== userId)))
        throw new BadRequestException("GBrain connection unavailable");
      if (ids.length === previous.length && ids.every((value,i) => previous[i].itemId === value)) return { ids };
      await tx.meetingKnowledgeSource.deleteMany({ where: { meetingId } });
      if (ids.length) await tx.meetingKnowledgeSource.createMany({ data: ids.map((itemId, position) => ({ userId, meetingId, itemId, position })) });
      await tx.meetingBriefing.deleteMany({ where: { meetingId } });
      return { ids };
    });
  }

  async retrieve(userId: string, meetingId: string, query: string, mode: Mode, atStart: boolean, signal: AbortSignal) {
    const where = { userId, meetingId, item: { enabled: true, status: "ready" } };
    const selectionQuery = { where, orderBy: { position: "asc" as const }, include: selectionContext };
    const selections = await this.db.meetingKnowledgeSource.findMany(selectionQuery);
    const archive = await savedEvidence(this.db, userId, selections.map(row => row.item));
    const groups = await Promise.all(selections.map(async ({ item, meeting }): Promise<KnowledgeHit[]> => {
      const base = { kind: "knowledge" as const, item_id: item.id, title: item.title };
      if (item.kind === "rule") {
        const audience = audienceMatches(item.personId, meeting);
        return audience && ruleApplies(item.condition, query, mode, atStart) ? [{ ...base, excerpt: item.title }] : [];
      }
      const evidence = archive.get(item.id);
      if (evidence) {
        const terms = searchTerms(item.title);
        let sourceTitle = evidence.title;
        let body = evidence.body;
        if (evidence.segments?.length) {
          // Choose one recorded turn before trimming; speaker-like text within a quote is never an author label.
          let highest = -1;
          for (const segment of evidence.segments) {
            const lower = segment.text.toLowerCase();
            const score = terms.filter(term => lower.includes(term)).length;
            if (score > highest) {
              highest = score;
              sourceTitle = `${evidence.title} · Автор цитаты: ${segment.author}`;
              body = segment.text;
            }
          }
        }
        const excerpt = excerptAroundMatch(body, terms) ?? body.trim().slice(0, 700);
        return [{ ...base, source_id: evidence.kind + ":" + evidence.ref, source_title: sourceTitle,
          excerpt, locator: evidence.locator, revision: evidenceVersion(evidence) }];
      }
      const source = item.kind === "decision" ? item.source : item;
      if (!source || source.userId !== userId || !source.enabled || source.status !== "ready") return [];
      const reference = { ...base, source_id: source.id, source_title: source.title, url: notionUrl(source.originKey), revision: source.contentDigest };
      const terms = searchTerms(item.kind === "decision" ? item.title : query);
      if (!terms.length) return [];
      if (source.kind === "gbrain" && source.connectionId && source.pageRef && source.connection?.status === "connected" && source.connection.userId === userId) {
        const page = await this.gbrain.readPage(userId, source.connectionId, source.pageRef, signal).catch(() => null);
        const excerpt = page && excerptAroundMatch(page.text, terms);
        return page && excerpt ? [{ ...reference, excerpt, locator: page.locator, url: page.url, revision: pageRevision(page) }] : [];
      }
      if (source.kind !== "document") return [];
      const search = terms.join(" | ");
      const passages = await this.db.$queryRaw<{ text: string; location: string | null }[]>`
        SELECT text,location FROM knowledge_passages, to_tsquery('simple',${search}) AS query
        WHERE item_id=${source.id}::uuid AND to_tsvector('simple',text) @@ query
        ORDER BY ts_rank(to_tsvector('simple',text),query) DESC, ordinal LIMIT 2`;
      return passages.flatMap(p => {
        const excerpt = excerptAroundMatch(p.text, terms);
        return excerpt ? [{ ...reference, excerpt, locator: p.location ?? undefined }] : [];
      });
    }));
    const hits = groups.flat();
    const missing = selections.filter(({ item }, i) => item.kind === "document" && !groups[i].length);
    const documents = new Map(missing.map(({ item }) => [item.id, item]));
    for (const passage of await this.embeddings.search([...documents.keys()], query, signal)) {
      const doc = documents.get(passage.item_id);
      if (doc) hits.push({ kind: "knowledge", item_id: doc.id, source_id: doc.id, title: doc.title, revision: doc.contentDigest,
        source_title: doc.title, url: notionUrl(doc.originKey), excerpt: passage.text.slice(0, 1200), locator: passage.location ?? undefined });
    }
    const words = searchTerms(query);
    if (words.length && !signal.aborted) {
      // A selected decision already cites its original message. Fill the chat results with other matches.
      const selectedMessages = [...archive.values()].filter(evidence => evidence.kind === "telegram").map(evidence => evidence.ref);
      hits.push(...await meetingChatHits(this.db,userId,meetingId,words,selectedMessages));
      // Mail explicitly shared with the workspace is searchable without attaching each email to a meeting.
      const matches = await this.db.$queryRaw<KnowledgeHit[]>`WITH tokens AS (
        SELECT DISTINCT unnest(tsvector_to_array(to_tsvector(CASE WHEN word ~ '[а-яё]' THEN 'russian'::regconfig
          ELSE 'english'::regconfig END,word))) AS stem FROM unnest(${words}::text[]) word
      ), terms AS (
        SELECT to_tsquery('simple',string_agg(quote_literal(stem)||':*',' | ')) AS q FROM tokens WHERE stem<>''
      ), passages AS (
        SELECT k.id,k.title,k.content_digest,k.origin_key,p.text,p.location,p.ordinal,
          ts_rank(to_tsvector('simple',p.text),q) * (CASE WHEN ${participantMail(userId,meetingId,Prisma.sql`p.location`)} THEN 2 ELSE 1 END) AS score
        FROM knowledge_items k JOIN knowledge_passages p ON p.item_id=k.id CROSS JOIN terms
        WHERE k.user_id=${userId}::uuid AND (k.gmail_mailbox_id IS NOT NULL OR k.origin_key LIKE 'notion:%') AND k.enabled AND k.status='ready'
          AND EXISTS(SELECT FROM meetings WHERE id=${meetingId}::uuid AND user_id=k.user_id)
          AND to_tsvector('simple',p.text) @@ q
      ), best AS (SELECT DISTINCT ON(id) * FROM passages ORDER BY id,score DESC,ordinal)
      SELECT 'knowledge' AS kind,id AS item_id,id AS source_id,title,title AS source_title,content_digest AS revision,
        text AS excerpt, location AS locator, CASE WHEN origin_key LIKE 'notion:%' THEN
        'https://www.notion.so/'||replace(split_part(origin_key,':',3),'-','') END AS url FROM best ORDER BY score DESC,id LIMIT 3`;
      if (!matches.length) {
        const similar = await this.embeddings.searchMailbox(userId,meetingId,query,signal);
        for (const passage of similar) {
          matches.push({kind:"knowledge",item_id:passage.item_id,source_id:passage.item_id,source_title:passage.title,title:passage.title,
            url:notionUrl(passage.origin_key ?? null),excerpt:passage.text,locator:passage.location ?? undefined,revision:passage.revision});
        }
      }
      for (const match of matches) if (!hits.some(hit => hit.source_id === match.source_id)) hits.push(match);
    }
    return hits;
  }

  // A remote page read can outlive the selection or connection that started it.
  // Read each distinct page once and recheck the database after those network reads.
  async currentRevisions(userId: string, meetingId: string, ids: string[], signal = AbortSignal.timeout(5000), requireReachable = false) {
    const chatIds = ids.filter(id => /^tg:[a-f0-9-]{36}:\d+$/.test(id));
    ids = ids.filter(id => !id.startsWith("tg:"));
    const select = () => this.db.meetingKnowledgeSource.findMany({
      where: { meetingId, userId, itemId: { in: ids }, item: { enabled: true, status: "ready" } }, include: selectionContext,
    });
    let selections = await select();
    const pages = new Map<string, { id: string; connection: string; ref: string }>();
    for (const { item } of selections) {
      const page = gbrainSource(item, userId);
      if (page) pages.set(page.id, page);
    }
    const revisions = new Map<string, string>();
    if (pages.size) {
      let unavailable = false;
      let stop: () => void;
      const stopped = new Promise<void>(resolve => { stop = resolve; });
      signal.addEventListener("abort", stop!, { once: true });
      try {
        if (!signal.aborted) await Promise.race([stopped, Promise.all([...pages.values()].map(async page => {
          try {
            const content = await this.gbrain.readPage(userId, page.connection, page.ref, signal);
            if (content && !signal.aborted) revisions.set(page.id, pageRevision(content));
          } catch (error) {
            if (!(error instanceof HttpException && [401, 403, 404].includes(error.getStatus()))) unavailable = true;
          }
        }))]);
      } finally {
        signal.removeEventListener("abort", stop!);
      }
      if (requireReachable && (signal.aborted || unavailable))
        throw new ServiceUnavailableException("Could not verify access to briefing sources. Try again.");
      selections = await select();
    }
    const allowed = new Map<string, string | null>();
    for (const { item, meeting } of selections) {
      if (item.kind === "rule") {
        if (audienceMatches(item.personId, meeting)) allowed.set(item.id, null);
        continue;
      }
      const source = item.kind === "decision" ? item.source : item;
      if (!source?.enabled || source.status !== "ready" || source.userId !== userId) continue;
      if (source.kind === "gbrain") {
        const page = gbrainSource(item, userId);
        const prior = pages.get(source.id);
        const revision = revisions.get(source.id);
        if (page && prior && page.connection === prior.connection && page.ref === prior.ref && revision)
          allowed.set(item.id, revision);
      } else {
        allowed.set(item.id, source.contentDigest);
      }
    }
    const evidence = await savedEvidence(this.db, userId, selections.map(row => row.item));
    for (const [id, row] of evidence) allowed.set(id, evidenceVersion(row));
    if (ids.length) {
      const mail = await this.db.$queryRaw<{id:string;digest:string}[]>`SELECT id,content_digest AS digest FROM knowledge_items
        WHERE id=ANY(${ids}::uuid[]) AND (gmail_mailbox_id IS NOT NULL OR origin_key LIKE 'notion:%') AND user_id=${userId}::uuid AND enabled AND status='ready'
        AND EXISTS(SELECT FROM meetings WHERE id=${meetingId}::uuid AND user_id=${userId}::uuid)`;
      for (const item of mail) allowed.set(item.id,item.digest);
    }
    if (chatIds.length) for (const row of await chatVersions(this.db,userId,meetingId,chatIds)) allowed.set(row.id,row.revision);
    return allowed;
  }

  async authorized(userId: string, meetingId: string, hits: KnowledgeHit[], deadline?: AbortSignal) {
    if (!hits.length) return [];
    const allowed = await this.currentRevisions(userId, meetingId, hits.map(hit => hit.item_id), deadline);
    return hits.filter(hit => allowed.has(hit.item_id) && (hit.revision ?? null) === allowed.get(hit.item_id))
      .map(({ revision: _revision, ...citation }) => citation);
  }
}
