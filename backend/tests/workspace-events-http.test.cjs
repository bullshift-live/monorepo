require("reflect-metadata");
const { randomUUID } = require("node:crypto");
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Client } = require("pg");

test("workspace streams deliver committed changes only to the owning account", {
  skip: !process.env.MCP_TEST_DATABASE_URL, timeout: 35_000,
}, async t => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { AuthService } = require("../dist/auth/auth.service");
  const { DatabaseService } = require("../dist/database/database.service");
  const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  const db = app.get(DatabaseService);
  const owners = [];
  const feeds = new AbortController();
  t.after(async () => {
    feeds.abort();
    await db.appUser.deleteMany({ where: { id: { in: owners } } });
    await app.close();
  });
  await app.listen(0, "127.0.0.1");
  const url = await app.getUrl();
  const auth = app.get(AuthService);
  const openAccount = async () => {
    const session = await auth.authenticateIdentity({ provider: "telegram", subject: randomUUID(), name: "Workspace tester" });
    owners.push(session.user.id);
    return session;
  };
  const owner = await openAccount();
  const other = await openAccount();
  const headers = session => ({ Authorization: "Bearer " + session.access_token, "Content-Type": "application/json" });
  const endpoint = url + "/api/workspace/events";
  assert.equal((await fetch(endpoint)).status, 401);

  async function openFeed(session) {
    const response = await fetch(endpoint, { headers: headers(session), signal: feeds.signal });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /^text\/event-stream/);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    return async expected => {
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end === -1) {
          const chunk = await reader.read();
          assert.ok(!chunk.done, "Workspace stream ended");
          buffer += decoder.decode(chunk.value, { stream: true });
          continue;
        }
        const event = buffer.slice(0, end).split("\n");
        buffer = buffer.slice(end + 2);
        if (!event.includes("event: workspace")) continue;
        const scopes = JSON.parse(event.find(line => line.startsWith("data: ")).slice(6)).scopes;
        assert.ok(scopes.includes(expected), `Expected ${expected} but received ${scopes}`);
        return scopes;
      }
    };
  }
  // Wait for the shared listener to finish LISTEN before the first write.
  const probe = new Client({ connectionString: process.env.DATABASE_URL });
  await probe.connect();
  try {
    for (;;) {
      const result = await probe.query("SELECT 1 FROM pg_stat_activity WHERE application_name = 'assistant-event-listener' AND state = 'idle' AND query LIKE 'LISTEN %'");
      if (result.rowCount) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  } finally { await probe.end(); }

  const first = await openFeed(owner);
  const second = await openFeed(await auth.issueSessionForUser(owner.user.id));
  const unrelated = await openFeed(other);
  await Promise.all([first("all"), second("all"), unrelated("all")]);

  const meeting = await fetch(url + "/api/meetings", {
    method: "POST", headers: headers(owner), body: JSON.stringify({ title: "Synced meeting", type: "negotiation", goals: ["Agree on next steps"] }),
  });
  assert.equal(meeting.status, 201, await meeting.clone().text());
  const { id: meetingId } = await meeting.json();
  await Promise.all([first("meetings"), second("meetings")]);

  const contact = await fetch(url + "/api/people", {
    method: "POST", headers: headers(other), body: JSON.stringify({ name: "Unrelated contact" }),
  });
  assert.equal(contact.status, 201);
  assert.deepEqual(await unrelated("people"), ["people"]);
  const userId = owner.user.id;
  await assert.rejects(db.$transaction(async tx => {
    await tx.person.create({ data: { id: randomUUID(), userId, name: "Rolled back" } });
    throw new Error("rollback");
  }), /rollback/);
  const preferences = await fetch(url + "/api/me/preferences", {
    method: "PATCH", headers: headers(owner), body: JSON.stringify({ language: "en" }),
  });
  assert.equal(preferences.status, 200);
  assert.deepEqual(await first("account"), ["account"]);
  assert.deepEqual(await second("account"), ["account"]);

  await db.$transaction([
    db.meetingBriefing.create({ data: { meetingId, id: randomUUID(), status: "ready" } }),
    db.knowledgeItem.create({ data: { userId, kind: "rule", title: "Account rule" } }),
    db.memoryThread.create({ data: { userId, id: randomUUID(), title: "Synced conversation" } }),
    db.mcpConnection.create({ data: { userId, id: randomUUID(), name: "Workspace source", serverUrl: "https://example.test" } }),
    db.appUser.update({ where: { id: userId }, data: { glassesNotificationPreferences: { enabled: false } } }),
  ]);
  const batch = ["integrations", "knowledge", "meeting-data", "memory", "notifications"];
  assert.deepEqual((await first("memory")).sort(), batch);
  assert.deepEqual((await second("memory")).sort(), batch);
});
