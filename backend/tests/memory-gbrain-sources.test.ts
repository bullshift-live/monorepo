import "reflect-metadata";
import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import type { DatabaseService } from "../src/database/database.service";
import { KnowledgeGbrainService } from "../src/knowledge/knowledge-gbrain.service";
import type { McpService } from "../src/mcp/mcp.service";
import { MemoryGbrainSources } from "../src/memory/memory-gbrain-sources";

function fixture() {
  const owner = randomUUID(), contact = randomUUID(), connection = randomUUID();
  const remoteId = "directory/projects/doc-02";
  const remoteRef = Buffer.from(JSON.stringify([remoteId])).toString("base64url");
  const state = { text: "background ".repeat(300) + "SSO delivery in June", connected: true, associated: true,
    down: false, hidden: false, fetchedId: remoteId, hits: true };
  const queries: string[] = [];
  const reads: string[] = [];
  const db = {
    mcpConnection: { findMany: async ({where}: {where: {userId: string; knowledgeItems?: unknown}}) =>
      where.userId === owner && state.connected && (!where.knowledgeItems || state.associated)
        ? [{ id: connection, status: "connected" }] : [] },
    knowledgeItem: { findMany: async ({where}: {where: {userId: string; connectionId: string; enabled?: boolean; OR: unknown}}) => {
      assert.equal(where.connectionId, connection);
      const scoped = where.enabled === true;
      if (scoped) assert.ok(JSON.stringify(where.OR).includes(contact));
      return where.userId === owner && (scoped ? state.associated : state.hidden) ? [{pageRef: remoteRef}] : [];
    } },
  };
  const mcp = {
    async searchLibraryPages(user: string, id: string, query: string) {
      assert.equal(user, owner);
      assert.equal(id, connection);
      queries.push(query);
      if (state.down) throw Error("connection timed out");
      return { hosted: true, result: { structuredContent: { results: state.hits ? [{id: remoteId, title: "Search title", text: "unverified snippet"}] : [] } } };
    },
    async fetchLibraryPage(user: string, id: string, page: string, deadline: AbortSignal) {
      assert.equal(id, connection);
      assert.equal(page, remoteId);
      assert.ok(deadline instanceof AbortSignal);
      reads.push(user);
      if (user !== owner || !state.connected || state.down) throw Error("connection unavailable");
      return { structuredContent: { id: state.fetchedId, text: state.text, title: "Scope", url: "https://example.org/scope" } };
    },
  };
  const service = new MemoryGbrainSources(db as unknown as DatabaseService, new KnowledgeGbrainService(mcp as unknown as McpService));
  return { service, owner, contact, queries, reads, remoteRef, state };
}

test("live search cites a fetched unimported page and can reconstruct its excerpt without stored text", async () => {
  const { service, owner, queries, remoteRef, state } = fixture();
  const result = await service.search(owner, null, "SSO delivery");
  assert.deepEqual(queries, ["SSO delivery"]);
  assert.equal(result.incomplete, false);
  assert.equal(result.sources.length, 1);
  const [page] = result.sources;
  assert.deepEqual([page.title, page.href], ["Scope", "https://example.org/scope"]);
  assert.ok(page.id.includes(remoteRef));
  assert.ok(page.quote.endsWith("SSO delivery in June"));
  assert.ok(state.text.includes(page.quote));
  const refs = [{ ...page, title: "", quote: "" }];
  assert.deepEqual(await service.resolve(owner, null, refs), [page]);
  state.text = state.text.replace("June", "July");
  const [changed] = await service.resolve(owner, null, refs);
  assert.ok(changed.quote.endsWith("July"));
  assert.deepEqual(await service.resolve(randomUUID(), null, refs), []);
  state.connected = false;
  assert.deepEqual(await service.resolve(owner, null, refs), []);
});

test("contact results and replay require a local page association", async () => {
  const { service, owner, contact, state, queries, reads } = fixture();
  const { sources } = await service.search(owner, contact, "SSO");
  assert.equal(sources.length, 1);
  state.associated = false;
  assert.deepEqual(await service.search(owner, contact, "SSO"), {sources: [], incomplete: false});
  assert.deepEqual(await service.resolve(owner, contact, sources), []);
  assert.deepEqual(queries, ["SSO"]);
  assert.deepEqual(reads, [owner]);
});

test("empty hits and unavailable or unverifiable reads produce different search states", async () => {
  const { service, owner, state } = fixture();
  state.hits = false;
  assert.deepEqual(await service.search(owner, null, "Scope"), {sources: [], incomplete: false});
  state.hits = true;
  state.hidden = true;
  assert.deepEqual(await service.search(owner, null, "Scope"), {sources: [], incomplete: false});
  state.hidden = false;
  state.fetchedId = "different-page";
  assert.deepEqual(await service.search(owner, null, "Scope"), {sources: [], incomplete: true});
  state.down = true;
  assert.deepEqual(await service.search(owner, null, "Scope"), {sources: [], incomplete: true});
});
