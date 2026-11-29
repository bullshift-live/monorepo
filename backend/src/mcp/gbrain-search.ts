import type { CallToolResult, Tool } from "@modelcontextprotocol/client";

export const GBRAIN_RESULT_LIMIT = 4;
export const GBRAIN_FRAGMENT_CHARS = 1200;

export type GBrainSearchTool = "query" | "search";

export function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function meetingSearchText(title: string, goals: unknown): string {
  const normalize = (value: string, limit: number) => value.replace(/\s+/g, " ").trim().slice(0, limit);
  const goalTexts = Array.isArray(goals) ? goals.slice(0, 3).map((goal: unknown) => {
    const text = object(goal)?.text;
    return typeof text === "string" ? normalize(text, 200) : "";
  }) : [];
  return [normalize(title, 200), ...goalTexts].filter(Boolean).join("\n");
}

const FILLER_WORDS = new Set(
  "это этот этом как какие какой какая сколько когда почему что нас вам нам для про если есть можно пожалуйста давайте the this that what which when how does are for and can you please"
    .split(" "),
);

export function liveSearchQueries(transcript: string, recentTurns: string[], title: string): string[] {
  const normalize = (value: string) => value.replace(/\s+/g, " ").trim();
  const current = normalize(transcript.slice(-600)).slice(-320).trim();
  if (!/[\p{L}\p{N}]/u.test(current)) return [];
  const previous = recentTurns.slice(-3).reverse().map((turn) => normalize(turn.slice(-200)))
    .find((turn) => turn && turn !== current);
  const subject = previous || normalize(title).slice(0, 160);
  const terms = [...new Set((current.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((word) => (word.length >= 3 || /\d/.test(word)) && !FILLER_WORDS.has(word)))].slice(-8);
  // Keep a short follow-up such as "А сроки?" attached to the subject of the previous turn.
  const initial = previous && terms.length < 3 ? `${previous}\n${current}` : current;
  const keywords = terms.join(" ");
  const contextual = subject && keywords ? `${subject}\n${keywords}` : "";
  const candidates = [initial, contextual, keywords];
  const seen = new Set<string>();
  return candidates.filter((query) => {
    const key = query.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function findSearchCall(tools: Tool[], query: string) {
  for (const name of ["query", "search"] as const) {
    const schema = tools.find((tool) => tool.name === name)?.inputSchema;
    const properties = schema?.properties;
    if (!properties || object(properties.query)?.type !== "string") continue;

    const args: Record<string, string | number | boolean> = { query };
    for (const [key, cap] of [["limit", GBRAIN_RESULT_LIMIT], ["snippet_chars", GBRAIN_FRAGMENT_CHARS]] as const) {
      const field = object(properties[key]);
      if (field?.type !== "integer" && field?.type !== "number") continue;
      const value = typeof field.maximum === "number" ? Math.min(cap, Math.floor(field.maximum)) : cap;
      if (value > 0 && (typeof field.minimum !== "number" || value >= field.minimum)) args[key] = value;
    }
    const expand = object(properties.expand);
    if (expand?.type === "boolean" && (!Array.isArray(expand.enum) || expand.enum.includes(false))) args.expand = false;
    const unit = object(properties.return_unit);
    if (unit?.type === "string" && (!Array.isArray(unit.enum) || unit.enum.includes("chunk"))) args.return_unit = "chunk";

    if (schema.required?.some((key) => !Object.hasOwn(args, key))) continue;
    return { name, arguments: args };
  }
}

function text(value: unknown, limit: number): string | undefined {
  return typeof value === "string" ? value.trim().slice(0, limit) || undefined : undefined;
}

export function citationUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048) return;
  try {
    const url = new URL(value);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch {
    return;
  }
}

export function readSearchResults(result: CallToolResult) {
  if (result.isError) throw new Error("MCP search failed");
  // GBrain uses the first text block for the JSON payload and later blocks for notices.
  const content = result.content?.find((block) => block.type === "text");
  let payload: unknown = result.structuredContent;
  let rows = resultRows(payload);
  if (!rows && content?.type === "text") {
    payload = JSON.parse(content.text);
    rows = resultRows(payload);
  }
  if (!rows) throw new Error("Invalid GBrain response");

  return rows.slice(0, GBRAIN_RESULT_LIMIT).flatMap((hit) => {
    const row = object(hit);
    if (!row) return [];
    const excerpt = text(row.chunk_text, GBRAIN_FRAGMENT_CHARS) ?? text(row.chunk, GBRAIN_FRAGMENT_CHARS);
    if (!excerpt) return [];
    return [{
      excerpt,
      title: text(row.title, 240),
      locator: text(row.slug, 512) ?? text(row.page_slug, 512),
      source_id: text(row.source_id, 240),
      url: citationUrl(row.url ?? row.source_uri),
    }];
  });
}

function resultRows(payload: unknown): unknown[] | undefined {
  if (Array.isArray(payload)) return payload;
  const results = object(payload)?.results;
  return Array.isArray(results) ? results : undefined;
}
