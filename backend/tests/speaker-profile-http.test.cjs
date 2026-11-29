require("reflect-metadata");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { test } = require("node:test");

test("speaker profile uploads use owner scope, preserve neighboring model versions and expose only presence", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async (t) => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { AuthService } = require("../dist/auth/auth.service");
  const { DatabaseService } = require("../dist/database/database.service");
  const { SpeakerEmbeddingService } = require("../dist/assistant/speaker-embedding.service");
  const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  const encoder = app.get(SpeakerEmbeddingService);
  t.mock.method(encoder, "extract", async (pcm, sampleRate) => {
    assert.equal(sampleRate, 16000);
    assert.ok(pcm.length >= 16000 * 2);
    return Float32Array.of(1, 0);
  });
  const db = app.get(DatabaseService);
  const users = [];
  try {
    await app.listen(0, "127.0.0.1");
    const base = await app.getUrl();
    const auth = app.get(AuthService);
    async function login() {
      const session = await auth.authenticateIdentity({ provider: "telegram", subject: randomUUID(), name: "Speaker upload" });
      users.push(session.user.id);
      return session;
    }
    const alice = await login();
    const outsider = await login();
    const person = await db.person.create({ data: {
      id: randomUUID(), userId: alice.user.id, name: "Guest", speakerProfiles: { earlier: { model: "earlier", embedding: [0, 1] } },
    } });
    const contact = `/api/people/${person.id}/speaker-profile`;
    const self = "/api/me/speaker-profile";
    async function request(path, method, token, audio) {
      const data = new FormData();
      if (audio) data.set("file", new Blob([audio], { type: "application/octet-stream" }), "sample.bin");
      const response = await fetch(base + path, {
        method, headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: method === "POST" ? data : undefined,
      });
      return { status: response.status, body: await response.json() };
    }
    const prompt = await request(self + "/reading-prompt", "GET", alice.access_token);
    assert.equal(prompt.status, 200);
    assert.equal(prompt.body.language, "ru");
    assert.match(prompt.body.text, /^Прочитайте вслух/);
    const english = await request(self + "/reading-prompt?language=en", "GET", alice.access_token);
    assert.equal(english.status, 200);
    assert.equal(english.body.language, "en");
    assert.match(english.body.text, /^Read aloud at your usual pace\./);
    assert.ok(english.body.text.length > 100);
    assert.deepEqual(
      { ...english.body, language: prompt.body.language, text: prompt.body.text },
      prompt.body,
    );
    assert.deepEqual(await request(self + "/reading-prompt?language=ru", "GET", alice.access_token), prompt);
    assert.equal(prompt.body.max_seconds, 60);
    assert.ok(prompt.body.text.length > 100);
    assert.equal(prompt.body.has_profile, false);
    assert.equal(prompt.body.can_save_profile, true);
    const wav = execFileSync("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=16000:duration=60", "-f", "wav", "pipe:1",
    ], {maxBuffer: 3_000_000});
    for (const method of ["GET", "POST", "DELETE"]) {
      assert.equal((await request(contact, method, null, wav)).status, 401);
      assert.equal((await request(contact, method, outsider.access_token, wav)).status, 404);
    }
    for (const path of [contact, self]) {
      assert.deepEqual(await request(path, "GET", alice.access_token), { status: 200, body: { has_profile: false } });
      assert.equal((await request(path, "POST", alice.access_token)).status, 400);
      assert.deepEqual(await request(path, "POST", alice.access_token, wav), { status: 200, body: { has_profile: true } });
      assert.equal((await request(path, "POST", alice.access_token, Buffer.from("invalid media"))).status, 400);
      assert.deepEqual(await request(path, "GET", alice.access_token), { status: 200, body: { has_profile: true } });
    }
    assert.deepEqual(await request(self, "GET", outsider.access_token), { status: 200, body: { has_profile: false } });
    assert.doesNotMatch(JSON.stringify(await request("/api/me", "GET", alice.access_token)), /speakerProfiles|embedding/);
    assert.doesNotMatch(JSON.stringify(await request(`/api/people/${person.id}`, "GET", alice.access_token)), /speakerProfiles|embedding/);
    for (const path of [contact, self]) {
      assert.deepEqual(await request(path, "DELETE", alice.access_token), { status: 200, body: { has_profile: false } });
      assert.deepEqual(await request(path, "GET", alice.access_token), { status: 200, body: { has_profile: false } });
    }
    async function postJson(path, body) {
      const response = await fetch(base + path, { method: "POST", headers: {Authorization: "Bearer " + alice.access_token,
        "Content-Type": "application/json"}, body: JSON.stringify(body) });
      assert.ok(response.ok, await response.clone().text());
      return response.json();
    }
    const meeting = await postJson("/api/meetings", {title:"Voice enrollment", goals:["Test enrollment"]});
    const route = "/api/meetings/" + meeting.id + "/live-sessions";
    const session = await postJson(route, {});
    const calibrate = route + "/" + session.session_id + "/speaker-calibration";
    const raw = wav.subarray(wav.indexOf(Buffer.from("data")) + 8);
    const packet = {audio:raw.subarray(0, 64000).toString("base64"), sample_rate:16000, request_id:"cal_test"};
    await postJson(calibrate, packet);
    assert.equal((await request(self, "GET", alice.access_token)).body.has_profile, false);
    assert.equal((await postJson(calibrate, {...packet, save_to_account:true})).saved_to_account, true);
    assert.equal((await request(self, "GET", alice.access_token)).body.has_profile, true);
    assert.equal((await request(self, "GET", outsider.access_token)).body.has_profile, false);
    const stored = await db.person.findUniqueOrThrow({ where: { id: person.id }, select: { speakerProfiles: true } });
    assert.deepEqual(stored.speakerProfiles, person.speakerProfiles);
  } finally {
    try { await db.appUser.deleteMany({ where: { id: { in: users } } }); } finally { await app.close(); }
  }
});
