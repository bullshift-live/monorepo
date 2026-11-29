import { ServiceUnavailableException } from "@nestjs/common";

const base = "https://api.notion.com/v1";
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

export class NotionPageTooLarge extends Error {}

export class NotionError extends Error {
  constructor(
    readonly status: number,
    readonly delay: number,
    readonly code: string,
  ) {
    super("Notion request failed");
  }
}

export function notionConfig() {
  const clientId = process.env.NOTION_CLIENT_ID;
  const secret = process.env.NOTION_CLIENT_SECRET;
  const redirect = process.env.NOTION_REDIRECT_URI;
  if (!clientId || !secret || !redirect) throw new ServiceUnavailableException("Notion is not configured");
  return { clientId, secret, redirect };
}

async function request<T>(path: string, authorization: string, body?: unknown): Promise<T> {
  const response = await fetch(base + path, {
    method: body ? "POST" : "GET",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: { Authorization: authorization, "Notion-Version": "2026-03-11", "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) {
    const error = (await response.json().catch(() => ({}))) as { error?: string; code?: string };
    throw new NotionError(
      response.status,
      Math.max(1, Number(response.headers.get("Retry-After")) || 30),
      error.error || error.code || "",
    );
  }
  return response.json() as Promise<T>;
}

export type Credentials = { access_token: string; refresh_token?: string };
export async function exchange(body: Record<string, string>) {
  const { clientId, secret } = notionConfig();
  const result = await request<Credentials & { workspace_id: string; workspace_name?: string }>(
    "/oauth/token",
    "Basic " + Buffer.from(clientId + ":" + secret).toString("base64"),
    body,
  );
  if (!result.access_token) throw new Error("Missing Notion credentials");
  return result;
}

type Rich = { plain_text?: string };
type Page = {
  id: string;
  archived?: boolean;
  in_trash?: boolean;
  last_edited_time: string;
  properties: Record<string, { type: string; title?: Rich[] }>;
};
type Block = { id: string; type: string; has_children: boolean } & Record<string, unknown>;
type List<T> = { results: T[]; has_more: boolean; next_cursor: string | null };

function pageInfo(p: Page) {
  if (!uuid.test(p.id)) throw new Error("Invalid Notion page identifier");
  const property = Object.values(p.properties).find((value) => value.type === "title");
  return {
    id: p.id,
    title: property?.title?.map((r) => r.plain_text).join("") || "Untitled",
    edited: p.last_edited_time,
    removed: !!(p.archived || p.in_trash),
  };
}

export class NotionApi {
  constructor(private readonly credentials: Credentials) {}
  private nextRequest = 0;
  private async read<T>(path: string, body?: unknown) {
    const wait = this.nextRequest - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    this.nextRequest = Date.now() + 350;
    return request<T>(path, "Bearer " + this.credentials.access_token, body);
  }

  async *pages() {
    let cursor: string | undefined;
    do {
      const page: List<Page> = await this.read("/search", {
        filter: { property: "object", value: "page" },
        start_cursor: cursor,
        page_size: 100,
      });
      for (const row of page.results) yield pageInfo(row);
      if (page.has_more && (!page.next_cursor || page.next_cursor === cursor))
        throw new Error("Invalid Notion search cursor");
      cursor = page.has_more ? page.next_cursor! : undefined;
    } while (cursor);
  }

  async page(id: string) {
    return pageInfo(await this.read<Page>("/pages/" + encodeURIComponent(id)));
  }

  async text(id: string) {
    const lines: string[] = [];
    let length = 0;
    const walk = async (parent: string): Promise<void> => {
      let cursor: string | undefined;
      do {
        const query = new URLSearchParams({ page_size: "100" });
        if (cursor) query.set("start_cursor", cursor);
        const page: List<Block> = await this.read("/blocks/" + encodeURIComponent(parent) + "/children?" + query);
        for (const block of page.results) {
          if (["child_page", "child_database"].includes(block.type)) continue;
          const content = block[block.type] as
            | { rich_text?: Rich[]; cells?: Rich[][]; caption?: Rich[]; expression?: string }
            | undefined;
          const plain = (runs: Rich[]) => runs.map((r) => r.plain_text ?? "").join("");
          const line =
            content?.cells?.map(plain).join(" | ") ||
            plain(content?.rich_text ?? content?.caption ?? []) ||
            content?.expression;
          if (line) {
            length += line.length + 1;
            if (length > 20_000_000) throw new NotionPageTooLarge("Notion page exceeds indexing limit");
            lines.push(line);
          }
          if (block.has_children) await walk(block.id);
        }
        if (page.has_more && (!page.next_cursor || page.next_cursor === cursor))
          throw new Error("Invalid Notion block cursor");
        cursor = page.has_more ? page.next_cursor! : undefined;
      } while (cursor);
    };
    await walk(id);
    return lines.join("\n");
  }
}
