require("reflect-metadata");
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { randomBytes, randomUUID } = require("node:crypto");

test("decision provenance uses one retained call turn or granted Telegram message", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async t => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { AuthService } = require("../dist/auth/auth.service");
  const { DatabaseService } = require("../dist/database/database.service");
  const { KnowledgeService } = require("../dist/knowledge/knowledge.service");
  const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  const userIds = [], sessionId = randomUUID(), chatId = "7091";
  const db = app.get(DatabaseService);
  t.after(async () => {
    try {
      await db.telegramSession.deleteMany({ where: { id: sessionId } });
      await db.appUser.deleteMany({ where: { id: { in: userIds } } });
    } finally { await app.close(); }
  });
  await app.listen(0, "127.0.0.1");
  const base = await app.getUrl() + "/api/";
  async function account(subject) {
    const result = await app.get(AuthService).authenticateIdentity({ provider: "telegram", subject, name: "Owner" });
    userIds.push(result.user.id);
    return result;
  }
  const subject = String(randomBytes(6).readUIntBE(0, 6));
  const owner = await account(subject), other = await account(randomUUID()), userId = owner.user.id;
  const person = await db.person.create({ data: { id: randomUUID(), name: "Alex", userId } });
  const otherPerson = await db.person.create({ data: { id: randomUUID(), name: "Other", userId: other.user.id } });
  const meeting = status => db.meeting.create({ data: { id: randomUUID(), userId, personId: person.id, title: "Budget call",
    type: "negotiation", goals: [{text:"Budget"}], status } });
  const prior = await meeting("ended"), current = await meeting("draft");
  async function turn(call, transcript, attribution = {}) {
    const session = await db.assistantSession.create({ data: { id: randomUUID(), userId, meetingId: call.id } });
    return db.assistantEvent.create({ data: { sessionId: session.id, payload: { type: "transcript.final", transcript, ...attribution } } });
  }
  const event = await turn(prior, "Call budget is 50"), ignored = await turn(current, "Draft budget is private");
  await db.telegramSession.create({ data: { id: sessionId, ownerId: userId, telegramUser: { id: subject }, tokenHash: randomBytes(32),
    sessionCiphertext: Buffer.alloc(1), sessionIv: Buffer.alloc(12), sessionAuthTag: Buffer.alloc(16) } });
  await db.appUser.update({ where: { id: userId }, data: { personalTelegramEnabled: true } });
  await db.personIdentity.create({ data: { userId, personId: person.id, provider: "telegram", externalId: chatId } });
  await db.telegramSelectedChat.create({ data: { sessionId, chatId } });
  await db.telegramContextCursor.updateMany({ where: { userId, sessionId, chatId }, data: { checked: true, freshUntil: new Date(Date.now() + 600000) } });
  const message = { userId, sessionId, chatId, messageId: 1, sentAt: new Date(), outgoing: false, invitationEligible: true, portraitSourceVerified: true, body: "Telegram budget is 70" };
  await db.telegramContextMessage.create({ data: message });
  async function api(path, input, status = 200, account = owner) {
    const res = await fetch(base + path, { method: input ? "POST" : "GET",
      headers: { Authorization: "Bearer " + account.access_token, "Content-Type": "application/json" }, body: JSON.stringify(input) });
    const result = await res.json();
    assert.equal(res.status, status, JSON.stringify(result));
    return result;
  }
  const options = (kind, personId, account = owner) => api("knowledge/decision-sources?kind=" + kind + "&q=budget&person_id=" + personId, undefined, 200, account);
  const decision = (source_kind,source_ref,person_id) => ({ kind: "decision", title: "Approved proposal", person_id, date: "2026-11-25", source_kind, source_ref });
  const decisions = [];
  for (const kind of ["call","telegram"]) {
    const { sources } = await options(kind, person.id);
    assert.equal(sources.length, 1);
    assert.match(sources[0].excerpt, /budget/);
    assert.deepEqual((await options(kind, person.id, other)).sources, []);
    await api("knowledge", decision(kind,sources[0].id,otherPerson.id), 400, other);
    const created = await api("knowledge", decision(kind,sources[0].id,person.id), 201);
    assert.equal(created.source_title, sources[0].title);
    decisions.push(created);
  }
  await api("knowledge", decision("call",String(ignored.id),person.id), 400);
  const service = app.get(KnowledgeService);
  const retrieve = () => service.retrieve(userId,current.id,"budget","manual",true,AbortSignal.timeout(5000));
  const personal = await retrieve();
  assert.deepEqual(personal.map(hit => hit.excerpt), ["Telegram budget is 70"]);
  assert.equal(personal[0].item_id, "tg:" + decisions[1].source_ref);
  await service.replace(userId,current.id,{ids: decisions.map(d => d.id)});
  const hits = await retrieve();
  assert.deepEqual(hits.map(h => h.excerpt), ["Call budget is 50","Telegram budget is 70"]);
  assert.match(hits[1].source_title, /Автор: Alex/);
  assert.match(hits[0].source_title, /Говорящий не установлен/);
  const { briefingContext } = require("../dist/meetings/briefing-content");
  const fragments = JSON.parse(briefingContext(current, [], {hits:[]}, [], [], hits).input).untrusted_library_fragments;
  assert.equal(fragments[1].source_title, hits[1].source_title);

  // The conversation partner is not necessarily the author of a quotation.
  await db.telegramContextMessage.createMany({data:[
    {...message, messageId:2, outgoing:true, body:"Owner budget"},
    {...message, messageId:3, invitationEligible:false, body:"Forwarded budget"},
    {...message, messageId:4, portraitSourceVerified:false, body:"Unverified budget"},
  ]});
  const telegram = (await options("telegram",person.id)).sources;
  assert.match(telegram.find(s => s.excerpt === "Owner budget").title, /Автор: Вы$/);
  for (const excerpt of ["Forwarded budget","Unverified budget"]) {
    assert.match(telegram.find(s => s.excerpt === excerpt).title, /Автор не подтверждён/);
  }
  const guest = await db.person.create({data:{userId,id:randomUUID(),name:"Sam"}});
  await db.meetingParticipant.create({data:{meetingId:prior.id,personId:guest.id,position:1}});
  const group = await turn(prior, "My budget is 50 I would prefer 30", {segments:[
    {speaker:"user",transcript:"My budget is 50"}, {speaker:"other", person_id:guest.id,person_name:"Sam",transcript:"I would prefer 30"}
  ]});
  const callSources = (await options("call",person.id)).sources;
  const groupQuote = callSources.find(s => s.id === String(group.id));
  assert.match(groupQuote.title, /Несколько реплик/);
  assert.equal(groupQuote.excerpt, "Вы: My budget is 50\nSam: I would prefer 30");
  const longSegment = "Some background. ".repeat(100) + "\nВы: target-obligation";
  const longEvent = await turn(prior, "Multi-speaker packet", {segments:[
    {speaker:"user",transcript:"Introduction"},
    {speaker:"other",person_id:guest.id,person_name:"Sam",transcript:longSegment},
  ]});
  const longDecision = await api("knowledge", {...decision("call",String(longEvent.id),person.id), title:"target-obligation"}, 201);
  await service.replace(userId,current.id,{ids:[longDecision.id]});
  const [longHit] = await retrieve();
  assert.equal(longHit.source_id, "call:" + longEvent.id);
  assert.match(longHit.source_title, /Автор цитаты: Sam$/);
  assert.match(longHit.excerpt, /target-obligation/);
  assert.ok(longHit.excerpt.length <= 700);
  await service.replace(userId,current.id,{ids:decisions.map(d=>d.id)});
  const authorized = () => service.authorized(userId,current.id,hits);
  assert.equal((await authorized()).length, 2);
  const versions = hits.map(({item_id,revision}) => ({item_id,revision}));
  await db.meetingBriefing.create({ data: { id: randomUUID(), meetingId: current.id, status: "ready",
    payload: { summary: "Precomputed facts", decision_versions: versions } } });
  assert.equal((await api("meetings/" + current.id + "/briefing")).briefing.summary, "Precomputed facts");
  await db.telegramContextMessage.updateMany({ where: { userId,sessionId,chatId,messageId:1 }, data: { body: "Changed budget" } });
  assert.equal(await db.meetingBriefing.count({where:{meetingId:current.id}}),0,
    "automatic preparation must see a stale Telegram briefing before anybody reads it");
  assert.deepEqual((await authorized()).map(h => h.item_id), [decisions[0].id]);
  assert.equal((await api("meetings/" + current.id + "/briefing")).status, "not_started");
  await db.telegramSelectedChat.deleteMany({ where: { sessionId,chatId } });
  await db.meeting.update({ where: { id: prior.id }, data: { retainTranscript: false } });
  assert.deepEqual(await retrieve(), []);
  assert.deepEqual(await authorized(), []);
  assert.deepEqual((await options("telegram",person.id)).sources, []);
  assert.deepEqual((await options("call",person.id)).sources, []);
  const saved = await api("knowledge");
  assert.ok(saved.items.every(item => !item.source_title));
  const revoked = await api("knowledge/" + decisions[1].id);
  assert.equal(revoked.source_kind, "telegram");
  assert.equal(revoked.source_ref, null);
  await db.assistantEvent.delete({ where: { id:event.id } });
});
