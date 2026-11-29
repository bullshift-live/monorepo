require("reflect-metadata");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { test } = require("node:test");

test("Drive imports only user-selected files of the linked account and keeps one bounded local material", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async t => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  Object.assign(process.env, { GOOGLE_CLIENT_ID: "drive-test-client", GOOGLE_PICKER_APP_ID: "123456", GOOGLE_PICKER_API_KEY: "picker-public" });
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { AuthService } = require("../dist/auth/auth.service");
  const { DatabaseService } = require("../dist/database/database.service");
  const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  const db = app.get(DatabaseService);
  const users = [];
  try {
    await app.listen(0, "127.0.0.1");
    const url = await app.getUrl();
    const subject = randomUUID();
    const email = subject + "@example.test";
    for (const [provider, sub] of [["google", subject], ["telegram", randomUUID()]]) {
      users.push(await app.get(AuthService).authenticateIdentity({ provider, subject: sub, email, name: "Drive test" }));
    }
    const [owner, other] = users;
    const meetingId = randomUUID();
    await db.meeting.create({ data: { id: meetingId, userId: owner.user.id, title: "Drive", type: "negotiation", goals: [{ id: randomUUID(), text: "Подготовиться", status: "pending" }] } });
    async function api(path, data, usrToken) {
      const response = await fetch(url + path, { method: data ? "POST" : "GET",
        headers: { ...(usrToken && { Authorization: "Bearer " + usrToken }), ...(data && { "Content-Type": "application/json" }) },
        ...(data && { body: JSON.stringify(data) }) });
      return { status: response.status, data: await response.json() };
    }
    const access = "test.opaque-token";
    const key = "private_resource_key";
    const importFile = (file_id, user = owner.access_token, extras = {}) =>
      api("/api/meetings/" + meetingId + "/google-drive", { file_id, access_token: access, resource_key: key, ...extras }, user);
    const config = "/api/integrations/google/drive/config";
    assert.equal((await api(config)).status, 401);
    assert.equal((await api(config, null, other.access_token)).status, 409);
    assert.deepEqual((await api(config, null, owner.access_token)).data, {
      client_id: "drive-test-client", app_id: "123456", api_key: "picker-public", email,
    });
    const scopedToken = { aud: process.env.GOOGLE_CLIENT_ID, sub: subject, expires_in: "2700", scope: "openid https://www.googleapis.com/auth/drive.file" };
    let token = scopedToken, calls = 0;
    let docText = "Договорились о встрече 15 января.", fileHook;
    const realFetch = globalThis.fetch;
    t.mock.method(globalThis, "fetch", async (input, opts) => {
      const target = new URL(input);
      if (!["oauth2.googleapis.com", "www.googleapis.com"].includes(target.hostname)) return realFetch(input, opts);
      calls++;
      assert.equal(opts.headers.Authorization, "Bearer " + access);
      assert.equal(opts.redirect, "error");
      assert.ok(!target.toString().includes(access));
      if (target.hostname === "oauth2.googleapis.com") {
        assert.equal(target.href, "https://oauth2.googleapis.com/tokeninfo");
        assert.equal(opts.method, "POST");
        assert.ok(!opts.headers["X-Goog-Drive-Resource-Keys"]);
        return Response.json(token);
      }
      const match = target.pathname.match(/^\/drive\/v3\/files\/([\w-]+)(\/export)?$/);
      assert.ok(match);
      const [, id, exporting] = match;
      assert.equal(opts.headers["X-Goog-Drive-Resource-Keys"], id + "/" + key);
      if (target.searchParams.has("fields")) {
        if (id === "revoked") return Response.json({ error: access }, { status: 403 });
        return Response.json({ id, name: "План", isAppAuthorized: id !== "unselected", trashed: id === "trashed",
          capabilities: { canDownload: true },
          mimeType: id === "doc" ? "application/vnd.google-apps.document" : id === "unsupported" ? "text/html" : "text/plain" });
      }
      if (id === "doc") { assert.ok(exporting); assert.equal(target.searchParams.get("mimeType"), "text/plain"); }
      else assert.equal(target.searchParams.get("alt"), "media");
      if (id === "oversize") return new Response(new Uint8Array(1024 * 1024 + 1));
      if (id === "unlink") await db.authIdentity.delete({ where: { userId_provider: { userId: owner.user.id, provider: "google" } } });
      const downloaded = docText;
      if (fileHook) await fileHook();
      return new Response(downloaded);
    });
    assert.equal((await importFile("doc", null)).status, 401);
    assert.equal((await importFile("doc", other.access_token)).status, 404);
    assert.equal((await importFile("../secret")).status, 400);
    assert.equal(calls, 0);
    for (const patch of [{ sub: "other-sub" }, { aud: "other-client" }, { expires_in: 0 }, { scope: scopedToken.scope + " https://www.googleapis.com/auth/drive.readonly" }]) {
      token = { ...scopedToken, ...patch };
      assert.equal((await importFile("doc")).status, 403);
    }
    assert.equal(calls, 4);
    token = scopedToken;
    await db.meetingBriefing.create({ data: { meetingId, id: randomUUID(), status: "ready", payload: {} } });
    const [first, retry] = await Promise.all([importFile("doc"), importFile("doc")]);
    assert.equal(first.status, 200);
    assert.deepEqual(retry, first);
    const saved = await db.meetingMaterial.findUniqueOrThrow({ where: { id: first.data.material_id } });
    assert.equal(saved.content, "Договорились о встрече 15 января.");
    assert.equal(saved.filename, "План.txt");
    assert.equal(saved.originKey, "drive:" + subject + ":doc");
    assert.equal(saved.status, "ready");
    assert.ok(!JSON.stringify(saved).includes(access) && !JSON.stringify(saved).includes(key));
    assert.equal(await db.meetingMaterial.count({ where: { meetingId } }), 1);
    assert.equal(await db.meetingBriefing.count({ where: { meetingId } }), 0);
    const { GoogleDriveService, readCalendarDriveFiles } = require("../dist/google/google-drive.service");
    const pickerFile = file_id => ({ file_id, access_token: access, resource_key: key });
    const { RateLimitService } = require("../dist/common/rate-limit.service");
    const driveBatch = new GoogleDriveService(db,new RateLimitService());
    const batch = (...ids) => driveBatch.importSelectedFiles(owner.user.id,meetingId,
      readCalendarDriveFiles(ids.map(pickerFile)));
    assert.throws(() => readCalendarDriveFiles([pickerFile("doc"),pickerFile("doc")]), error => error.getStatus() === 400);
    await assert.rejects(batch("first","revoked"), error => error.getStatus() === 403);
    await batch("first","second");
    const extraFiles = ["first","second"].map(id => "drive:" + subject + ":" + id);
    assert.equal(await db.meetingMaterial.count({where:{meetingId,originKey:{in:extraFiles}}}),2);
    await db.meetingMaterial.deleteMany({where:{meetingId,originKey:{in:extraFiles}}});
    const reread = () => app.get(GoogleDriveService).import(owner.user.id, meetingId, { file_id: "doc", access_token: access, resource_key: key });
    await db.meetingBriefing.create({ data: { meetingId, id: randomUUID(), status: "ready", payload: {} } });
    await db.$executeRaw`INSERT INTO material_chunks (material_id,ordinal,content,start_offset,end_offset,embedding_model,dimensions,embedding)
      VALUES (${saved.id}::uuid,0,'old',0,3,'fixture',2,'[1,0]'::vector)`;
    // Pause the first download and commit a newer explicit selection in the meantime.
    let arrived, release;
    const atDownload = new Promise(resolve => { arrived = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    fileHook = async () => { fileHook = undefined; arrived(); await held; };
    const writer = reread();
    await atDownload;
    docText = "Встреча перенесена на 17 января";
    assert.deepEqual(await reread(), first.data);
    release();
    await assert.rejects(writer, error => error.getStatus() === 409);
    const refreshed = await db.meetingMaterial.findUniqueOrThrow({ where: { id: saved.id } });
    assert.equal(refreshed.content, docText);
    assert.equal(await db.meetingBriefing.count({ where: { meetingId } }), 0);
    assert.equal(await db.materialChunk.count({ where: { materialId: saved.id } }), 0);
    fileHook = async () => { fileHook = undefined; await db.meetingMaterial.delete({ where: { id: saved.id } }); };
    await assert.rejects(reread(), error => error.getStatus() === 409);
    assert.equal(await db.meetingMaterial.count({ where: { meetingId } }), 0);
    const restored = await reread();
    assert.notEqual(restored.material_id, saved.id);
    for (const [id, status] of [["oversize", 413], ["unsupported", 415], ["unselected", 404], ["trashed", 404], ["revoked", 403]]) {
      const reply = await importFile(id);
      assert.equal(reply.status, status, id);
      assert.ok(!JSON.stringify(reply).includes(access));
    }
    const filler = Array.from({ length: 49 }, () => ({ id: randomUUID(), meetingId, type: "note", status: "ready", title: "Fixture", content: "Text" }));
    await db.meetingMaterial.createMany({ data: filler });
    assert.equal((await importFile("full")).status, 409);
    assert.deepEqual((await importFile("doc")).data, restored);
    await db.meetingMaterial.deleteMany({ where: { id: { in: filler.map(m => m.id) } } });
    assert.equal((await importFile("unlink")).status, 409);
    assert.equal(await db.meetingMaterial.count({ where: { meetingId } }), 1);
  } finally {
    try { await db.appUser.deleteMany({ where: { id: { in: users.map(u => u.user.id) } } }); }
    finally { await app.close(); }
  }
});
