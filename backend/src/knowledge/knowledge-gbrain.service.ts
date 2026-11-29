import { BadRequestException, Injectable, ServiceUnavailableException } from "@nestjs/common";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { citationUrl, object } from "../mcp/gbrain-search";
import { McpService } from "../mcp/mcp.service";
import { stringField, uuidField } from "../common/validation";

function payload(result: CallToolResult): unknown {
  if (result.isError) return undefined;
  if (result.structuredContent) return result.structuredContent;
  const block = result.content.find(part => part.type === "text");
  if (block?.type !== "text") return undefined;
  try { return JSON.parse(block.text); } catch { return undefined; }
}

function identifier(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max
    && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
}

// The same slug may identify a different page in each federated source.
function pageId(...parts: string[]) {
  return Buffer.from(JSON.stringify(parts)).toString("base64url");
}

function decodePage(id: string) {
  try {
    const parts = JSON.parse(Buffer.from(id, "base64url").toString("utf8"));
    if (!Array.isArray(parts) || pageId(...parts) !== id) throw new Error();
    if (parts.length === 1 && identifier(parts[0], 1024)) return { hostedId: parts[0] } as const;
    const [source, slug] = parts;
    if (identifier(source, 240) && identifier(slug, 512) && source !== "__all__" && pageId(source, slug) === id) {
      return { source_id: source, slug } as const;
    }
  } catch { /* Invalid opaque page reference. */ }
  throw new BadRequestException("Invalid GBrain page reference");
}

@Injectable()
export class KnowledgeGbrainService {
  constructor(private readonly mcp: McpService) {}

  async search(userId: string, connectionId: unknown, query: unknown) {
    const result = await this.mcp.searchLibraryPages(userId, uuidField(connectionId, "connection_id"),
      stringField(query, "q", 320), AbortSignal.timeout(6000));
    if (!result) throw new BadRequestException("Connection does not support page search");
    const data = payload(result.result);
    const hits = Array.isArray(data) ? data : object(data)?.results;
    if (!Array.isArray(hits)) throw new ServiceUnavailableException("Invalid GBrain search response");
    const pages = new Map<string, { id: string; title: string }>();
    for (const hit of hits.slice(0, 50)) {
      const row = object(hit);
      const slug = row?.slug ?? row?.page_slug;
      const source = row?.source_id;
      if (result.hosted) {
        if (!identifier(row?.id, 1024)) continue;
        const id = pageId(row.id);
        pages.set(id, { id, title: identifier(row.title, 512) ? row.title : row.id });
        continue;
      }
      if (!identifier(slug, 512) || !identifier(source, 240) || source === "__all__") continue;
      const id = pageId(source, slug);
      pages.set(id, { id, title: typeof row?.title === "string" && row.title.trim() ? row.title.trim().slice(0, 240) : slug });
    }
    return { pages: [...pages.values()] };
  }

  async readPage(userId: string, connectionId: string, id: string, deadline?: AbortSignal) {
    const ref = decodePage(stringField(id, "page_id", 4096));
    const hosted = ref.hostedId !== undefined;
    const result = hosted ? await this.mcp.fetchLibraryPage(userId, connectionId, ref.hostedId, deadline)
      : await this.mcp.callReadTool(userId, connectionId, "get_page", { source_id: ref.source_id, slug: ref.slug, fuzzy: false }, deadline);
    const row = object(payload(result));
    if (!row || row.deleted_at || row.quarantined) return null;
    if (hosted ? row.id !== ref.hostedId : row.slug !== ref.slug || row.source_id !== ref.source_id) return null;
    const text = hosted ? row.text : row.compiled_truth ?? row.content;
    if (typeof text !== "string" || !text.trim()) return null;
    const locator = ref.hostedId ?? ref.slug!;
    return { id, title: typeof row.title === "string" && row.title.trim() ? row.title.trim().slice(0, 240) : locator,
      text: text.trim(), locator, url: citationUrl(row.url ?? row.source_uri) };
  }
}
