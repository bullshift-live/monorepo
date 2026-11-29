import { Injectable, Logger } from "@nestjs/common";
import { DatabaseService } from "../database/database.service";
import { KnowledgeGbrainService } from "../knowledge/knowledge-gbrain.service";
import { GBRAIN_FRAGMENT_CHARS, GBRAIN_RESULT_LIMIT } from "../mcp/gbrain-search";
import type { Evidence } from "./memory.types";

const MAX_CONNECTIONS = 3;
// A search followed by serial page reads needs more than one MCP operation's timeout.
const RETRIEVAL_MS = 18_000;

// Connection setup and token locks can finish after the HTTP request has aborted.
async function beforeDeadline<T>(signal: AbortSignal, work: PromiseLike<T>): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const expired = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function association(owner: string, personId: string) {
  return { userId: owner, kind: "gbrain", enabled: true, status: "ready", OR: [
    { personId },
    { decisions: { some: { userId: owner, personId, enabled: true, status: "ready" } } },
    { selections: { some: { userId: owner, meeting: { userId: owner, OR: [
      { personId }, { additionalParticipants: { some: { personId } } },
    ] } } } },
  ] };
}

// Select a contiguous, verbatim excerpt around the most query terms in the page.
function excerptStart(text: string, query: string) {
  if (text.length <= GBRAIN_FRAGMENT_CHARS) return 0;
  const terms = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [])];
  let best = 0;
  let bestScore = 0;
  for (let start = 0; start < text.length; start += GBRAIN_FRAGMENT_CHARS / 2) {
    const fragment = text.slice(start, start + GBRAIN_FRAGMENT_CHARS).toLowerCase();
    const score = terms.filter(term => fragment.includes(term)).length;
    if (score > bestScore) { best = start; bestScore = score; }
    if (score === terms.length) break;
  }
  return best;
}

@Injectable()
export class MemoryGbrainSources {
  private readonly logger = new Logger(MemoryGbrainSources.name);

  constructor(private readonly db: DatabaseService, private readonly gbrain: KnowledgeGbrainService) {}

  private async allowed(owner: string, personId: string | null, connectionId: string, pageRefs: string[]) {
    const where = { userId: owner, kind: "gbrain", connectionId, pageRef: { in: pageRefs } };
    if (personId) {
      const rows = await this.db.knowledgeItem.findMany({ where: { ...where, ...association(owner, personId) },
        select: { pageRef: true } });
      return new Set(rows.map(row => row.pageRef));
    }
    const hidden = await this.db.knowledgeItem.findMany({ where: { ...where, OR: [{ enabled: false }, { status: { not: "ready" } }] },
      select: { pageRef: true } });
    const blocked = new Set(hidden.map(row => row.pageRef));
    return new Set(pageRefs.filter(id => !blocked.has(id)));
  }

  async search(owner: string, personId: string | null, query: string): Promise<{sources: Evidence[]; incomplete: boolean}> {
    const terms = query.trim().slice(0, 320);
    if (!terms) return { sources: [], incomplete: false };
    const deadline = AbortSignal.timeout(RETRIEVAL_MS);
    const connections = await beforeDeadline(deadline, this.db.mcpConnection.findMany({ where: { userId: owner,
      status: { in: ["connected", "reauthorization_required"] },
      ...(personId && { knowledgeItems: { some: association(owner, personId) } }) },
      orderBy: [{ status: "asc" }, { connectedAt: "desc" }, { id: "asc" }], take: MAX_CONNECTIONS + 1,
      select: { id: true, status: true } })).catch(() => null);
    if (!connections) return { sources: [], incomplete: true };
    let incomplete = connections.length > MAX_CONNECTIONS;
    const results = await Promise.all(connections.slice(0, MAX_CONNECTIONS).map(async connection => {
      const sources: Evidence[] = [];
      try {
        if (connection.status !== "connected") { incomplete = true; return sources; }
        deadline.throwIfAborted();
        const { pages } = await beforeDeadline(deadline, this.gbrain.search(owner, connection.id, terms));
        const allowed = await beforeDeadline(deadline, this.allowed(owner, personId, connection.id, pages.map(page => page.id)));
        // MCP clients serialize on a connection lock to protect rotating refresh tokens.
        for (const hit of pages.filter(hit => allowed.has(hit.id)).slice(0, GBRAIN_RESULT_LIMIT)) {
          deadline.throwIfAborted();
          try {
            const page = await beforeDeadline(deadline, this.gbrain.readPage(owner, connection.id, hit.id, deadline));
            if (!page) { incomplete = true; continue; }
            const start = excerptStart(page.text, terms);
            const quote = page.text.slice(start, start + GBRAIN_FRAGMENT_CHARS);
            sources.push({ kind: "gbrain", id: `gbrain:${connection.id}:${page.id}:${start}:${quote.length}`, title: page.title,
              quote, ...(page.url && { href: page.url }) });
          } catch { this.logger.warn({operation: "gbrain_page_read", deadline_expired: deadline.aborted}); incomplete = true; }
        }
      } catch { this.logger.warn({operation: "gbrain_search", deadline_expired: deadline.aborted}); incomplete = true; }
      return sources;
    }));
    return { sources: results.flat(), incomplete };
  }

  async resolve(owner: string, personId: string | null, refs: Evidence[]): Promise<Evidence[]> {
    const deadline = AbortSignal.timeout(RETRIEVAL_MS);
    const byConnection = new Map<string, {page: string; start: number; length: number; ref: Evidence}[]>();
    for (const ref of refs) {
      if (ref.kind !== "gbrain") continue;
      const match = /^gbrain:([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}):([A-Za-z0-9_-]{1,4096}):(\d{1,9}):(\d{1,4})$/i.exec(ref.id);
      if (!match) continue;
      const [, connection, page, offset, size] = match;
      const start = Number(offset), length = Number(size);
      if (!length || length > GBRAIN_FRAGMENT_CHARS) continue;
      const group = byConnection.get(connection) ?? [];
      group.push({page, start, length, ref});
      byConnection.set(connection, group);
    }
    const results = await Promise.all([...byConnection].map(async ([connection, group]) => {
      const sources: Evidence[] = [];
      const allowed = await beforeDeadline(deadline, this.allowed(owner, personId, connection, group.map(item => item.page))).catch(() => []);
      for (const id of allowed) {
        if (!id || deadline.aborted) break;
        const page = await beforeDeadline(deadline, this.gbrain.readPage(owner, connection, id, deadline)).catch(() => null);
        if (!page) continue;
        for (const item of group.filter(item => item.page === id && item.start + item.length <= page.text.length)) {
          sources.push({ kind: "gbrain", id: item.ref.id, quote: page.text.slice(item.start, item.start + item.length), title: page.title,
            ...(page.url && { href: page.url }) });
        }
      }
      return sources;
    }));
    return results.flat();
  }
}
