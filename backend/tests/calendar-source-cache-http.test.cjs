require("reflect-metadata");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { test } = require("node:test");

test("calendar preparation reuses a draft until its materials or selected MCP connections change", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async t => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { AuthService } = require("../dist/auth/auth.service");
  const { DatabaseService } = require("../dist/database/database.service");
  const { GoogleCalendarService } = require("../dist/google/google-calendar.service");
  const { CALENDAR_READ_SCOPE } = require("../dist/google/google-provider.service");
  const { MeetingBriefingService } = require("../dist/meetings/meeting-briefing.service");
  const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  const db = app.get(DatabaseService);
  const auth = app.get(AuthService);
  const users = [];
  // Hold the queue so the test can put a job into each state without timing races.
  t.mock.method(app.get(MeetingBriefingService), "wake", () => {});
  try {
    await app.listen(0, "127.0.0.1");
    const base = await app.getUrl();
    const login = async () => {
      const user = await auth.authenticateIdentity({ provider: "telegram", subject: randomUUID(), name: "Cache tests" });
      users.push(user.user.id);
      return user;
    };
    const owner = await login(), other = await login();
    const userId = owner.user.id;
    const meetingId = randomUUID(), secondMeeting = randomUUID(), unscoped = randomUUID();
    await db.meeting.createMany({ data: [meetingId, secondMeeting, unscoped].map(id => ({
      id, userId, type: "negotiation", title: "Planning", goals: [{ text: "Agree on a budget" }],
    })) });
    const connection = await db.googleConnection.create({ data: {
      userId, googleSub: randomUUID(), scopes: [CALENDAR_READ_SCOPE], refreshToken: "fixture",
    } });
    t.mock.method(app.get(GoogleCalendarService), "selectForPreparation", async () => ({
      userId, meetingId, connection, participants: [],
    }));
    const api = async (method, path, input, token = owner.access_token) => {
      const response = await fetch(base + "/api/" + path, {
        method, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      const body = await response.json();
      return { status: response.status, body };
    };
    const prepare = async () => {
      const result = await api("POST", "integrations/google/calendar/prepare", { event_id: "event" });
      assert.equal(result.status, 202, JSON.stringify(result.body));
      return result.body.briefing_id;
    };
    const current = (id = meetingId) => db.meetingBriefing.findUnique({ where: { meetingId: id } });
    const mark = status => db.meetingBriefing.update({ where: { meetingId }, data: { status } });
    const prefix = "meetings/" + meetingId;
    const note = { type: "note", title: "Budget", content: "Budget approved" };
    const select = (connection_ids, token) => api("PUT", prefix + "/mcp-sources", { connection_ids }, token);
    const initial = await prepare();
    const created = await api("POST", prefix + "/materials", note);
    assert.equal(created.status, 202, JSON.stringify(created.body));
    assert.equal(await current(), null); // Queued work no longer references the old inputs.
    const afterCreate = await prepare();
    assert.notEqual(afterCreate, initial);
    await mark("ready");
    const path = prefix + "/materials/" + created.body.id;
    const edit = { title: note.title, content: note.content };
    assert.equal((await api("PATCH", path, edit)).status, 200);
    assert.equal(await prepare(), afterCreate);
    assert.equal((await api("PATCH", path, { ...edit, content: "Different" }, other.access_token)).status, 404);
    assert.equal((await current()).id, afterCreate);

    await mark("processing");
    assert.equal((await api("PATCH", path, { ...edit, content: "Budget doubled" })).status, 200);
    const afterEdit = await prepare();
    assert.notEqual(afterEdit, afterCreate);
    await mark("ready");
    assert.equal((await api("DELETE", path)).status, 200);
    const afterDelete = await prepare();
    assert.notEqual(afterDelete, afterEdit);

    const ids = [randomUUID(), randomUUID()];
    await db.mcpConnection.createMany({ data: ids.map(id => ({
      id, userId, name: id, serverUrl: "https://example.test/" + id, status: "connected",
    })) });
    const defaults = {default_meeting_source_ids:[ids[0]]};
    assert.equal((await api("PATCH","me/preferences",defaults,other.access_token)).status,400);
    assert.equal((await api("PATCH","me/preferences",defaults)).status,200);
    const local = await api("POST","meetings",{title:"With default source",goals:["Check sources"]});
    assert.ok(local.status < 300,JSON.stringify(local.body));
    assert.deepEqual(await db.meetingMcpSource.findMany({where:{meetingId:local.body.id},select:{connectionId:true}}),[{connectionId:ids[0]}]);
    const {createImportedMeeting} = require("../dist/meetings/create-imported-meeting");
    const imported = await db.$transaction(tx => createImportedMeeting(tx,userId,"google:test:defaults","Default source",[],null));
    assert.equal(await db.meetingMcpSource.count({where:{meetingId:imported,connectionId:ids[0]}}),1);
    await api("PATCH","me/preferences",{default_meeting_source_ids:[]});
    assert.equal((await select(ids, other.access_token)).status, 404);
    assert.equal((await select(ids)).status, 200);
    const afterSelection = await prepare();
    assert.notEqual(afterSelection, afterDelete);
    await mark("ready");
    assert.equal((await select([...ids].reverse())).status, 200);
    assert.equal(await prepare(), afterSelection);
    assert.equal((await select([ids[1]])).status, 200);
    const afterReplace = await prepare();
    assert.notEqual(afterReplace, afterSelection);

    await db.meetingMcpSource.createMany({ data: [secondMeeting, unscoped].map(id => ({ meetingId: id, connectionId: ids[1] })) });
    await db.meetingBriefing.createMany({ data: [
      { id: randomUUID(), meetingId: secondMeeting, status: "ready", calendarScope: { people: [], telegram: [] } },
      { id: randomUUID(), meetingId: unscoped, status: "ready" },
    ] });
    const disconnect = "integrations/mcp/connections/";
    assert.equal((await api("DELETE", disconnect + ids[0])).status, 200);
    assert.equal((await current()).id, afterReplace);
    assert.equal((await api("DELETE", disconnect + ids[1])).status, 200);
    assert.notEqual(await prepare(), afterReplace);
    assert.equal(await current(secondMeeting), null);
    assert.equal((await current(unscoped)).status, "ready");
  } finally {
    try { await db.appUser.deleteMany({ where: { id: { in: users } } }); }
    finally { await app.close(); }
  }
});
