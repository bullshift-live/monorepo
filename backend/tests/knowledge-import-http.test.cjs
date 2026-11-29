require("reflect-metadata");
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { randomUUID } = require("node:crypto");

test("PostgreSQL library uploads, Drive refreshes and page imports retain stable identifiers", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async t => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { AuthService } = require("../dist/auth/auth.service");
  const { DatabaseService } = require("../dist/database/database.service");
  const { GoogleDriveService } = require("../dist/google/google-drive.service");
  const { KnowledgeService } = require("../dist/knowledge/knowledge.service");
  const { McpService } = require("../dist/mcp/mcp.service");
  const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  const db = app.get(DatabaseService);
  let userId;
  t.after(async () => {
    try { if (userId) await db.appUser.delete({ where: { id: userId } }); }
    finally { await app.close(); }
  });
  await app.listen(0, "127.0.0.1");
  const base = (await app.getUrl()) + "/api/knowledge/";
  const subject = randomUUID();
  const owner = await app.get(AuthService).authenticateIdentity({ provider: "google", subject, name: "Library imports" });
  userId = owner.user.id;
  const post = async (path, body, status) => {
    const multipart = body instanceof FormData;
    const response = await fetch(base + path, { method: "POST", headers: {
      Authorization: "Bearer " + owner.access_token, ...(multipart ? {} : { "Content-Type": "application/json" }),
    }, body: multipart ? body : JSON.stringify(body) });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  };
  const form = new FormData();
  form.set("file", new Blob(["Документ"], { type: "text/plain" }), "Договор.txt");
  const upload = await post("upload", form, 201);
  assert.equal(upload.title, "Договор.txt");
  assert.equal((await post("upload", form, 201)).id, upload.id);
  const malformed = new FormData();
  malformed.set("file", new Blob([new Uint8Array([255])], { type: "text/plain" }), "bad.txt");
  await post("upload", malformed, 400);
  assert.equal(await db.knowledgeItem.count({ where: { userId, status: "failed" } }), 1);
  let content = "Original Drive terms";
  t.mock.method(app.get(GoogleDriveService), "prepareSelectedFile", async () => ({
    subject, fileId: "selected", download: async () => ({ originalname: "Drive.txt", mimetype: "text/plain", buffer: Buffer.from(content) }),
  }));
  const drive = await post("drive", {}, 201);
  content = "Updated terms";
  assert.equal((await post("drive", {}, 201)).id, drive.id);
  assert.deepEqual(await db.knowledgePassage.findMany({ where: { itemId: drive.id }, select: { text: true } }), [{ text: content }]);
  const connection = await db.mcpConnection.create({ data: { id: randomUUID(), userId, name: "GBrain",
    serverUrl: "https://example.test/mcp", status: "connected" } });
  const mcp = app.get(McpService);
  t.mock.method(mcp, "searchLibraryPages", async () => ({
    hosted: true, result: { content: [], structuredContent: { results: [{ id: "selected-page", title: "Page" }] } },
  }));
  t.mock.method(mcp, "fetchLibraryPage", async () => ({ content: [], structuredContent: {
    id: "selected-page", title: "Page", text: "Introduction. ".repeat(1300) + "Acceptance milestone is due in November.",
  } }));
  const search = await fetch(base + "gbrain/search?connection_id=" + connection.id + "&q=verified",
    {headers: {Authorization: "Bearer " + owner.access_token}});
  assert.equal(search.status, 200);
  const { pages } = await search.json();
  const selected = { connection_id: connection.id, query: "verified", page_id: pages[0].id };
  const page = await post("gbrain", selected, 200);
  assert.equal(page.connection_id, connection.id);
  assert.equal((await post("gbrain", selected, 200)).id, page.id);
  const meeting = await db.meeting.create({data: {id: randomUUID(), userId, title: "Terms", type: "negotiation", goals: [{text: "Confirm timeline"}]}});
  const library = app.get(KnowledgeService);
  await library.replace(userId, meeting.id, { ids: [page.id] });
  const [hit] = await library.retrieve(userId, meeting.id, "milestone", "briefing", true, AbortSignal.timeout(2000));
  assert.match(hit.excerpt, /Acceptance milestone is due in November/);
  assert.ok(hit.excerpt.length <= 700);
});
