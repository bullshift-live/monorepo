require("reflect-metadata");
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");

test("meeting materials enforce ownership and publish only current matching vectors", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async (t) => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  process.env.OPENROUTER_EMBEDDING_DIMENSIONS = "3";
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { AuthService } = require("../dist/auth/auth.service");
  const { DatabaseService } = require("../dist/database/database.service");
  const { MaterialEmbeddingsService } = require("../dist/meetings/material-embeddings.service");
  const { MaterialIndexService } = require("../dist/meetings/material-index.service");
  const { OpenRouterService } = require("../dist/llm/openrouter.service");
  const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  const db = app.get(DatabaseService);
  const embeddings = app.get(MaterialEmbeddingsService);
  embeddings.isConfigured = () => true;
  embeddings.embed = async (values) => values.map((text) => text.includes("contract") ? [1, 0, 0] : [0, 1, 0]);
  const fetchLocal = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input, options) => {
    if (input === "https://1.1.1.1/material.txt") {
      assert.equal(options.redirect, "error");
      return new Response("Budget extracted from public URL", { headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }
    return fetchLocal(input, options);
  });
  const users = [];
  try {
    await app.listen(0, "127.0.0.1");
    const base = await app.getUrl();
    const auth = app.get(AuthService);
    async function login() {
      const user = await auth.authenticateIdentity({ provider: "telegram", subject: randomUUID(), name: "Material test" });
      users.push(user.user.id);
      return user;
    }
    const owner = await login();
    const outsider = await login();
    const meeting = await db.meeting.create({ data: {
      id: randomUUID(), userId: owner.user.id, title: "contract", type: "negotiation", goals: [{ text: "Set terms" }],
    } });
    const endpoint = `/api/meetings/${meeting.id}`;
    const request = async (method, path, body, token = owner.access_token) => {
      const multipart = body instanceof FormData;
      const response = await fetch(base + endpoint + path, {
        method, headers: { Authorization: `Bearer ${token}`, ...(body && !multipart ? { "Content-Type": "application/json" } : {}) },
        body: body && (multipart ? body : JSON.stringify(body)),
      });
      return { status: response.status, body: await response.json() };
    };
    const waitFor = async (path, predicate) => {
      for (let attempt = 0; attempt < 125; attempt++) {
        const { body } = await request("GET", path);
        if (predicate(body)) return body;
        await delay(40);
      }
      assert.fail("Processing did not finish");
    };
    const note = (content) => ({ type: "note", title: "Terms", content });
    assert.equal((await request("POST", "/materials", note(" "))).status, 400);
    assert.equal((await request("POST", "/materials", note("a".repeat(20_001)))).status, 400);
    assert.equal((await request("GET", "/materials", undefined, outsider.access_token)).status, 404);
    const saved = await request("POST", "/materials", note("contract delivery is due Friday"));
    assert.equal(saved.status, 202);
    const path = `/materials/${saved.body.id}`;
    assert.equal((await request("GET", path, undefined, outsider.access_token)).status, 404);
    assert.equal((await request("DELETE", path, undefined, outsider.access_token)).status, 404);
    assert.equal((await request("GET", "/materials")).body[0].content, undefined);
    assert.equal((await waitFor(path, (body) => body.index_status === "ready")).content, "contract delivery is due Friday");

    const bad = new FormData();
    bad.set("file", new Blob([Buffer.from([0, 255])], { type: "text/plain" }), "binary.txt");
    assert.ok([400, 415].includes((await request("POST", "/materials", bad)).status));
    const file = new FormData();
    file.set("file", new Blob(["# Notes\r\nText from file"], { type: "text/markdown" }), "notes.md");
    const uploaded = await request("POST", "/materials", file);
    assert.equal(uploaded.status, 202);
    assert.equal((await request("GET", `/materials/${uploaded.body.id}`)).body.content, "# Notes\nText from file");

    assert.equal((await request("POST", "/materials", { type: "url", title: "Private", url: "https://127.0.0.1/" })).status, 400);
    const link = await request("POST", "/materials", { type: "url", title: "Budget", url: "https://1.1.1.1/material.txt" });
    assert.equal(link.body.status, "processing");
    const downloaded = await waitFor(`/materials/${link.body.id}`, (body) => body.status === "ready");
    assert.equal(downloaded.content, "Budget extracted from public URL");

    const index = app.get(MaterialIndexService);
    const own = (query) => index.search(owner.user.id, meeting.id, query, AbortSignal.timeout(2_000));
    assert.deepEqual((await own("contract")).hits.map(({ material_id }) => material_id), [saved.body.id]);
    assert.equal((await index.search(outsider.user.id, meeting.id, "contract", AbortSignal.timeout(2_000))).status, "empty");

    app.get(OpenRouterService).complete = async function* (input) {
      const prompt = JSON.parse(input);
      assert.equal(prompt.untrusted_material_fragments[0].excerpt, "contract delivery is due Friday");
      yield { event: "token", data: { text: JSON.stringify({
        key_arguments: [{ text: "Confirm Friday", source_ids: ["material_1", "material_999"] }],
        expected_objections: [], questions: [], red_lines: [],
      }) } };
    };
    assert.equal((await request("POST", "/prepare")).status, 202);
    const briefing = (await waitFor("/briefing", (body) => body.status === "ready")).briefing;
    assert.equal(briefing.material_search_status, "ready");
    assert.equal(briefing.sources[0].material_id, saved.body.id);
    assert.deepEqual(briefing.key_arguments[0].source_ids, ["material_1"]);

    const changed = await request("PATCH", path, { title: "Terms", content: "New details" });
    assert.equal(changed.status, 200);
    await waitFor(path, (body) => body.index_status === "ready");
    assert.equal((await own("contract")).status, "empty");
    assert.equal((await request("POST", path + "/reindex")).status, 202);
    await waitFor(path, (body) => body.index_status === "ready");
    assert.equal((await request("DELETE", path)).status, 200);
    const [remaining] = await db.$queryRaw`SELECT count(*)::int AS count FROM material_chunks WHERE material_id = ${saved.body.id}::uuid`;
    assert.equal(remaining.count, 0);
  } finally {
    try { await db.appUser.deleteMany({ where: { id: { in: users } } }); }
    finally { await app.close(); }
  }
});

test("replaying draft and material POSTs after a lost response creates one resource per scope", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async (t) => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { AuthService } = require("../dist/auth/auth.service");
  const { DatabaseService } = require("../dist/database/database.service");
  const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  const db = app.get(DatabaseService);
  const users = [];
  t.after(async () => {
    try { await db.appUser.deleteMany({ where: { id: { in: users.map(user => user.user.id) } } }); }
    finally { await app.close(); }
  });
  await app.listen(0, "127.0.0.1");
  const base = await app.getUrl();
  const fetchLocal = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input, options) => input === "https://1.1.1.1/material.txt"
    ? new Response("public text", { headers: { "Content-Type": "text/plain" } }) : fetchLocal(input, options));
  for (let i = 0; i < 2; i++) users.push(await app.get(AuthService).authenticateIdentity({
    provider: "telegram", subject: randomUUID(), name: "Retry test",
  }));
  async function post(path, body, user = users[0]) {
    const headers = { Authorization: `Bearer ${user.access_token}` };
    if (!(body instanceof FormData)) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(body);
    }
    return fetch(base + path, { method: "POST", headers, body });
  }
  async function replay(path, body, status) {
    // Two in-flight attempts overlap. Discard their response bodies, then recover by replay.
    const responses = await Promise.all([post(path, body), post(path, body)]);
    for (const response of responses) {
      assert.equal(response.status, status);
      await response.body.cancel();
    }
    const recovered = await post(path, body);
    assert.equal(recovered.status, status);
    return (await recovered.json()).id;
  }
  const draft = { request_id: randomUUID(), title: "Draft", goals: ["Review"] };
  const meetingId = await replay("/api/meetings", draft, 201);
  const second = await post("/api/meetings", draft, users[1]);
  assert.equal(second.status, 201);
  assert.notEqual((await second.json()).id, meetingId);
  assert.equal(await db.meeting.count({ where: { userId: users[0].user.id } }), 1);

  const path = `/api/meetings/${meetingId}/materials`;
  const link = { request_id: randomUUID(), type: "url", title: "Budget", url: "https://1.1.1.1/material.txt" };
  const linkId = await replay(path, link, 202);
  assert.equal((await post(path, link, users[1])).status, 404);
  const file = new FormData();
  file.set("request_id", randomUUID());
  file.set("file", new Blob(["Notes"], { type: "text/plain" }), "notes.txt");
  const fileId = await replay(path, file, 202);
  const rows = await db.meetingMaterial.findMany({ where: { meetingId }, select: { id: true } });
  assert.deepEqual(rows.map(row => row.id).sort(), [fileId, linkId].sort());

  const another = await post("/api/meetings", { title: "Another draft", goals: ["Review"] });
  assert.equal(another.status, 201);
  const separate = await post(`/api/meetings/${(await another.json()).id}/materials`, link);
  assert.equal(separate.status, 202);
  assert.notEqual((await separate.json()).id, linkId);
});
