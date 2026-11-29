import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { Tool } from "@modelcontextprotocol/client";
import type { DatabaseService } from "../src/database/database.service";
import { findSearchCall } from "../src/mcp/gbrain-search";
import { MeetingMcpContextService } from "../src/mcp/meeting-mcp-context.service";
import type { McpService } from "../src/mcp/mcp.service";

test("meeting MCP context keeps partial results and uses only the owned meeting's selected sources", async () => {
  const userId = randomUUID();
  const meetingId = randomUUID();
  const sources = ["ready", "failed", "empty", "revoked", "unsupported"].map((name) => ({
    connection: { id: randomUUID(), name, serverName: null, status: name === "revoked" ? "reauthorization_required" : "connected" },
  }));
  const db = {
    meeting: {
      findFirst: async (query: { where: { id: string; userId: string }; select: { mcpSources: { where: unknown } } }) => {
        assert.deepEqual(query.select.mcpSources.where, { connection: { userId: query.where.userId } });
        if (query.where.userId !== userId || query.where.id !== meetingId) return null;
        return { title: "Контракт", goals: [{ text: "Уточнить сроки" }], mcpSources: sources };
      },
    },
  };
  let inFlight = 0;
  let peak = 0;
  const mcp = {
    searchMeetingSource: async (owner: string, id: string, query: string) => {
      assert.equal(owner, userId);
      assert.equal(query, "Контракт\nУточнить сроки");
      const source = sources.find(({ connection }) => connection.id === id)?.connection;
      assert.ok(source && source.status === "connected");
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      inFlight--;
      if (source.name === "failed") throw new Error("private provider details");
      if (source.name === "unsupported") return null;
      const rows = source.name === "empty" ? [] : [{
        slug: "meetings/terms", source_id: "shared", title: "Terms", chunk_text: "The agreed deadline",
        source_uri: "https://example.test/document",
      }, { title: "Unlinked text", chunk_text: "Second fragment", url: "javascript:alert(1)" }];
      return { tool: "query", result: { content: [
        { type: "text", text: JSON.stringify(rows) }, { type: "text", text: "Internal provider notice" },
      ] } };
    },
  };
  const service = new MeetingMcpContextService(db as unknown as DatabaseService, mcp as unknown as McpService);
  await assert.rejects(service.collect(randomUUID(), meetingId), /Meeting not found/);
  const result = await service.collect(userId, meetingId);
  assert.deepEqual(result.map(({ status }) => status), ["ready", "error", "empty", "unavailable", "unsupported"]);
  assert.equal(result[3].connection_status, "reauthorization_required");
  assert.equal(result[0].fragments[0].connection_id, sources[0].connection.id);
  assert.equal(result[0].fragments[0].locator, "meetings/terms");
  assert.equal(result[0].fragments[0].url, "https://example.test/document");
  assert.equal(result[0].fragments[1].url, undefined);
  assert.doesNotMatch(JSON.stringify(result), /private provider details|Internal provider notice/);
  assert.equal(peak, 3);
});

test("search chooses a compatible allowed tool and sends only advertised arguments", () => {
  const tools: Tool[] = [
    { name: "write", inputSchema: { type: "object", properties: { query: { type: "string" } } } },
    { name: "query", inputSchema: { type: "object", required: ["image"], properties: { query: { type: "string" } } } },
    { name: "search", inputSchema: { type: "object", required: ["query"], properties: {
      query: { type: "string" }, limit: { type: "integer" },
    } } },
  ];
  assert.deepEqual(findSearchCall(tools, "contract"), { name: "search", arguments: { query: "contract", limit: 4 } });
  assert.equal(findSearchCall(tools.slice(0, 2), "contract"), undefined);
});

function liveFixture(names: string[], search: (source: string, query: string, signal: AbortSignal) => Promise<unknown>) {
  const user = randomUUID();
  const meeting = randomUUID();
  const db = {
    meeting: {
      findFirst: async (input: { where: { id: string; userId: string }; select: { mcpSources: { where: unknown } } }) => {
        assert.deepEqual(input.select.mcpSources.where, { connection: { userId: input.where.userId } });
        if (input.where.userId !== user || input.where.id !== meeting) return null;
        return {
          title: "Поставка приборов", goals: [],
          mcpSources: names.map((name) => ({ connection: { id: name, name, serverName: null, status: name === "revoked" ? "disconnected" : "connected" } })),
        };
      },
    },
  };
  const calls: { source: string; query: string }[] = [];
  const mcp = { searchMeetingSource: async (owner: string, source: string, query: string, signal: AbortSignal) => {
    assert.equal(owner, user);
    calls.push({ source, query });
    return search(source, query, signal);
  } };
  const service = new MeetingMcpContextService(db as unknown as DatabaseService, mcp as unknown as McpService);
  return { service, user, meeting, calls };
}

function liveHits(...excerpts: string[]) {
  return { tool: "query", result: { structuredContent: { results: excerpts.map((chunk_text) => ({
    title: "Спецификация", chunk_text, source_id: "shared-doc", slug: "specification", url: "https://example.test/spec",
  })) }, content: [] } };
}

test("live MCP refines only empty searches using the current topic and recent conversation", async () => {
  let attempts = 0;
  const { service, user, meeting, calls } = liveFixture(["revoked", "unsupported", "failed", "selected"], async (source) => {
    if (source === "failed") throw new Error("offline");
    if (source === "unsupported") return null;
    assert.equal(source, "selected");
    return ++attempts === 3 ? liveHits("Оплата через 30 дней") : liveHits();
  });
  const signal = new AbortController().signal;
  const current = "Какие условия оплаты для второй партии?";
  const previous = "Обсуждаем поставку дозаторов";
  assert.deepEqual(await service.collectLive(randomUUID(), meeting, current, [previous], signal), []);
  assert.equal(calls.length, 0);
  const result = await service.collectLive(user, meeting, current, [previous], signal);
  const queries = calls.filter(({ source }) => source === "selected").map(({ query }) => query);
  assert.equal(queries[0], current);
  assert.ok(queries[1].includes(previous));
  assert.match(queries[2], /условия оплаты/);
  assert.equal(new Set(queries).size, 3);
  assert.equal(calls.length, 5);
  assert.equal(result[0].connection_id, "selected");
  assert.equal(result[0].url, "https://example.test/spec");
});

test("live MCP keeps partial hits at a shared deadline even if another source ignores cancellation", async () => {
  const controller = new AbortController();
  const { service, user, meeting, calls } = liveFixture(["slow", "online"], async (source, _query, signal) => {
    if (source === "slow") return new Promise(() => {});
    assert.equal(signal.aborted, false);
    setImmediate(() => controller.abort());
    return liveHits("Срок — три недели");
  });
  const hits = await service.collectLive(user, meeting, "А сроки?", ["Монтаж линии"], controller.signal);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].connection_id, "online");
  assert.ok(calls.every(({ query }) => query.includes("Монтаж линии") && query.includes("А сроки?")));
  assert.deepEqual(await service.collectLive(user, meeting, "Сроки", [], controller.signal), []);
  assert.equal(calls.length, 2);
});

test("live MCP keeps at most three distinct fragments, preserves citations and stops refining after a hit", async () => {
  const { service, user, meeting, calls } = liveFixture(["selected"], async () => liveHits("A", "A", "B", "C"));
  const hits = await service.collectLive(user, meeting, "Условия договора?", [], new AbortController().signal);
  assert.deepEqual(hits.map(({ excerpt }) => excerpt), ["A", "B", "C"]);
  assert.equal(hits[0].locator, "specification");
  assert.equal(calls.length, 1);
});
