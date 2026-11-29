require("reflect-metadata");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, randomBytes } = require("node:crypto");

test(
  "shared pages flow through OAuth, nested blocks, Memory and live retrieval with revocable citations",
  { skip: !process.env.MCP_TEST_DATABASE_URL },
  async (t) => {
    const { DatabaseService } = require("../dist/database/database.service");
    const { NotionController } = require("../dist/notion/notion.controller");
    const { NotionSync } = require("../dist/notion/notion-sync");
    const { NotionStore } = require("../dist/notion/notion-store");
    const { KnowledgeService } = require("../dist/knowledge/knowledge.service");
    const { MemoryLocalSources } = require("../dist/memory/memory-local-sources");
    const db = new DatabaseService({ datasourceUrl: process.env.MCP_TEST_DATABASE_URL });
    const owner = randomUUID(),
      other = randomUUID(),
      meetingId = randomUUID(),
      workspace = randomUUID();
    const page = randomUUID(),
      child = randomUUID(),
      nested = randomUUID();
    await db.appUser.createMany({ data: [owner, other].map((id) => ({ id, name: "Fixture" })) });
    t.after(async () => {
      await db.appUser.deleteMany({ where: { id: { in: [owner, other] } } });
      await db.$disconnect();
    });
    await db.meeting.create({
      data: {
        id: meetingId,
        userId: owner,
        title: "Planning",
        type: "negotiation",
        goals: ["Confirm delivery reserve"],
      },
    });
    Object.assign(process.env, {
      NOTION_CLIENT_ID: "fixture",
      NOTION_CLIENT_SECRET: "fixture",
      NOTION_REDIRECT_URI: "https://example.test/callback",
      NOTION_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    });
    let revoked = false,
      outage = false,
      revised = false,
      refreshed = false,
      rateLimited = false;
    const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
    const row = (id) => ({
      id,
      last_edited_time: revised ? "2026-10-02" : "2026-10-01",
      properties: { title: { type: "title", title: [{ plain_text: id === page ? "Cedar" : "Conference" }] } },
    });
    t.mock.method(global, "fetch", async (url, init) => {
      const path = new URL(url).pathname,
        body = init.body && JSON.parse(init.body);
      if (path.endsWith("/oauth/token")) {
        if (body.grant_type === "refresh_token") refreshed = true;
        return json({
          access_token: refreshed ? "renewed" : "token",
          refresh_token: "refresh",
          workspace_id: workspace,
          workspace_name: "Demo",
        });
      }
      if (path.endsWith("/search")) {
        if (rateLimited) return json({}, 429);
        if (!refreshed) return json({}, 401);
        if (body.start_cursor && outage) return json({}, 503);
        return body.start_cursor
          ? json({ results: [row(child)], has_more: false })
          : json({ results: revoked ? [] : [row(page)], has_more: true, next_cursor: "next" });
      }
      if (path.endsWith("/pages/" + page) && revoked) return json({}, 404);
      let results = [];
      if (path.includes(page))
        results = [
          { id: nested, type: "toggle", has_children: true, toggle: { rich_text: [] } },
          { id: child, type: "child_page", has_children: true },
        ];
      else if (path.includes(nested))
        results = [
          {
            type: "paragraph",
            paragraph: {
              rich_text: [{ plain_text: "Cedar delivery reserve is " + (revised ? "54" : "47") + " days." }],
            },
          },
        ];
      else if (path.includes(child))
        results = [{ type: "paragraph", paragraph: { rich_text: [{ plain_text: "Conference starts at noon." }] } }];
      else throw Error("Unexpected endpoint " + path);
      return json({ results, has_more: false });
    });
    const auth = new NotionController(db, { corsOrigins: ["https://workspace.test", "*"] }),
      req = { auth: { userId: owner } },
      stranger = { auth: { userId: other } };
    const response = {
      setHeader() {},
      type() {
        return this;
      },
      send(html) {
        return html;
      },
    };
    const start = async () => new URL((await auth.start(req)).authorization_url).searchParams.get("state");
    await auth.callback(await start(), "", "denied", response);
    assert.equal((await auth.status(req)).connected, false);
    const state = await start();
    const html = await auth.callback(state, "allowed", undefined, response);
    await assert.rejects(auth.callback(state, "replay", undefined, response));
    assert.match(html, /window\.opener\.postMessage/);
    assert.match(html, /of \["https:\/\/workspace.test"\]/);
    const code = html.match(/<strong>([0-9A-F]{16})<\/strong>/)[1];
    await assert.rejects(auth.complete(stranger, code));
    await auth.complete(req, code);
    await assert.rejects(auth.complete(req, code));
    const worker = new NotionSync(db, new NotionStore(db));
    const run = async () => {
      await db.query("UPDATE notion_connections SET due=now() WHERE user_id=$1::uuid", [owner]);
      await worker.tick();
    };
    await run();
    assert.equal((await auth.status(req)).status, "ready");
    const knowledge = new KnowledgeService(db, {}, { search: async () => [], searchMailbox: async () => [] });
    const memory = new MemoryLocalSources(db, { isConfigured: () => false }, {});
    const docs = (await knowledge.list(owner)).items;
    assert.equal(docs.length, 2);
    const doc = docs.find((d) => d.title === "Cedar");
    assert.equal(doc.origin, "notion");
    assert.equal((await knowledge.detail(owner, doc.id)).passages.length, 1);
    const query = "The Cedar delivery reserve is twelve days.";
    const retrieve = () =>
      knowledge.retrieve(owner, meetingId, query, "automatic", false, new AbortController().signal);
    const globalHits = await retrieve();
    assert.match((await knowledge.authorized(owner, meetingId, globalHits))[0].excerpt, /47 days/);
    await knowledge.replace(owner, meetingId, { ids: [doc.id] });
    const saved = await knowledge.selection(owner, meetingId);
    assert.deepEqual(saved.ids, [doc.id]);
    const hits = await retrieve();
    assert.equal(hits[0].item_id, doc.id);
    assert.equal(hits[0].url, doc.source_url);
    const { parseMeetingHint } = require("../dist/assistant/meeting-hints");
    const verified = await knowledge.authorized(owner, meetingId, hits);
    const hint = parseMeetingHint(
      JSON.stringify({
        hint: {
          type: "fact_check",
          text: "The agreed reserve is 47 days.",
          goal_id: null,
          source_ids: ["knowledge_1"],
        },
      }),
      {
        types: ["fact_check"],
        goals: [],
        mode: "automatic",
        language: "en",
        now: new Date(),
        sources: verified.map((hit, i) => ({ ...hit, id: "knowledge_" + (i + 1) })),
      },
    );
    assert.equal(hint.evidence, "cited");
    assert.equal(hint.sources[0].url, doc.source_url);
    const evidence = await memory.search(owner, null, query);
    assert.match(evidence[0].quote, /47 days/);
    assert.deepEqual(await memory.search(other, null, query), []);
    revised = true;
    await run();
    assert.deepEqual((await knowledge.selection(owner, meetingId)).ids, [doc.id]);
    assert.deepEqual(await knowledge.authorized(owner, meetingId, hits), []);
    assert.match((await retrieve())[0].excerpt, /54 days/);
    revoked = true;
    outage = true;
    await run();
    assert.equal((await auth.status(req)).status, "retry");
    assert.equal((await knowledge.list(owner)).items.length, 2);
    outage = false;
    rateLimited = true;
    await run();
    assert.equal((await auth.status(req)).status, "retry");
    rateLimited = false;
    await run();
    assert.deepEqual(await memory.resolve(owner, null, evidence), []);
    assert.deepEqual(await retrieve(), []);
    const remaining = (await knowledge.list(owner)).items[0];
    await knowledge.replace(owner, meetingId, { ids: [remaining.id] });
    const reconnectHtml = await auth.callback(await start(), "renew", undefined, response);
    assert.equal((await auth.status(req)).awaiting_confirmation, true);
    await auth.complete(req, reconnectHtml.match(/<strong>([0-9A-F]{16})<\/strong>/)[1]);
    assert.deepEqual((await knowledge.detail(owner, remaining.id)).passages, []);
    await run();
    assert.deepEqual((await knowledge.selection(owner, meetingId)).ids, [remaining.id]);
    assert.match((await knowledge.detail(owner, remaining.id)).passages[0].text, /noon/);
    await auth.disconnect(req);
    assert.equal((await auth.status(req)).connected, false);
    assert.deepEqual((await knowledge.list(owner)).items, []);
  },
);
