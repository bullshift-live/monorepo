require("reflect-metadata");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { test } = require("node:test");

test("a contact lists only owned, linked notes and files across all roles and meetings", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async t => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { AuthService } = require("../dist/auth/auth.service");
  const { DatabaseService } = require("../dist/database/database.service");
  const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  const db = app.get(DatabaseService);
  const ids = [];
  t.after(async () => {
    try { await db.appUser.deleteMany({ where: { id: { in: ids } } }); }
    finally { await app.close(); }
  });
  await app.listen(0, "127.0.0.1");
  async function login() {
    const session = await app.get(AuthService).authenticateIdentity({ provider: "telegram", subject: randomUUID(), name: "Materials test" });
    ids.push(session.user.id);
    return session;
  }
  const owner = await login(), other = await login();
  const userId = owner.user.id;
  const person = name => db.person.create({ data: { id: randomUUID(), userId, name } });
  const a = await person("A"), b = await person("B");
  const meet = personId => db.meeting.create({ data: { id: randomUUID(), userId, title: "Project", type: "negotiation", personId, goals: [{ text: "Review the project" }] } });
  const first = await meet(a.id), shared = await meet(b.id), separate = await meet(b.id);
  await db.meetingParticipant.create({ data: { meetingId: shared.id, personId: a.id, position: 1 } });
  const material = (meetingId, title, originKey) => db.meetingMaterial.create({ data: { id: randomUUID(), meetingId, title, type: "note", status: "ready", originKey } });
  const fileA = await material(first.id, "Agenda"), sharedNote = await material(shared.id, "Team notes");
  await material(separate.id, "Other meeting");
  await material(shared.id, "Another participant’s chat", "telegram:" + b.id + ":42");
  const knowledge = (kind, title, data = {}) => db.knowledgeItem.create({ data: { userId, kind, title, ...data } });
  const source = await knowledge("document", "Terms");
  const secondSource = await knowledge("document", "Source only");
  const chosen = await knowledge("document", "Shared spec");
  const rule = await knowledge("rule", "Ask for timing", { personId: a.id, condition: "start" });
  const decision = await knowledge("decision", "Follow up", { personId: a.id, date: new Date(), sourceId: secondSource.id });
  const otherRule = await knowledge("rule", "Only for B", { personId: b.id, condition: "start" });
  await knowledge("document", "Never selected");
  for (const [meeting, items] of [[first, [source]], [shared, [source, chosen, otherRule]]]) {
    await db.meetingKnowledgeSource.createMany({ data: items.map((item, position) => ({ meetingId: meeting.id, itemId: item.id, position, userId })) });
  }
  const base = await app.getUrl() + "/api/people/" + a.id + "/materials";
  const read = (query = "", token = owner.access_token) => fetch(base + query, { headers: { Authorization: "Bearer " + token } });
  assert.equal((await read("", "invalid")).status, 401);
  assert.equal((await read("", other.access_token)).status, 404);
  assert.equal((await read("?offset=-1")).status, 400);
  const response = await read();
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.items.map(item => item.id).sort(), [fileA, sharedNote, chosen, source, secondSource, decision, rule].map(item => item.id).sort());
  assert.equal(result.items.find(item => item.id === sharedNote.id).meeting_id, shared.id);
  assert.equal(result.next_offset, null);
  const report = await db.meetingReport.create({data:{id:randomUUID(), meetingId:first.id, status:"ready", confirmedAt:new Date()}});
  await db.commitment.createMany({data:[
    {status:"open", what:"Send the estimate", who:"Owner"},
    {status:"done", what:"Share the draft", who:"A"},
    {status:"cancelled", what:"Book tickets", who:null},
  ].map(item => ({...item, sourceKey:item.what, eventIds:[1], reportId:report.id,personId:a.id}))});
  const personUrl = (await app.getUrl())+"/api/people/"+a.id;
  const headers = {Authorization:"Bearer "+owner.access_token};
  const detail = await (await fetch(personUrl,{headers})).json();
  assert.deepEqual(detail.agreements,[decision.title]);
  assert.deepEqual(detail.open_commitments.map(row => [row.what,row.who]), [["Send the estimate","Owner"]]);
  const closed = await fetch(personUrl+"/commitments?status=closed",{headers});
  assert.equal(closed.status,200);
  assert.deepEqual((await closed.json()).map(row => row.status).sort(),["cancelled","done"]);
  const firstPage = await (await read("?limit=3")).json();
  const nextPage = await (await read("?limit=3&offset=" + firstPage.next_offset)).json();
  assert.deepEqual([...firstPage.items, ...nextPage.items], result.items.slice(0, 6));
});
