import "reflect-metadata";
import assert from "node:assert/strict";
import { test } from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseService, type SqlExecutor } from "../src/database/database.service";
import { readLivePortraits, readMeetingPortraits, readPersonPortrait } from "../src/people/telegram-portrait";
import { PeopleService } from "../src/people/people.service";

test("portrait separates observations from hypotheses and exposes the original dated quotes", async () => {
  const chat_id = "123";
  const sent_at = new Date("2026-11-26T09:00:00Z");
  const evidence = [
    { message_id: 5, sent_at: "2026-11-05T11:00:00.000Z", quote: "Когда нужно закончить?" },
    { message_id: 12, sent_at: sent_at.toISOString(), quote: "Какой срок у этой задачи?" },
  ];
  const rows = [
    { kind: "behavior", text: "Уточняет срок перед началом работы." },
    { kind: "hypothesis", text: "Возможно, предпочитает заранее знать ограничения." },
  ].map(fact => ({ ...fact, topic_key: "срок", person_id: "p", person_name: "Contact",
    message_id: 12, sent_at, chat_id, evidence }));
  const db = { query: async () => ({ rows, rowCount: rows.length }) } as SqlExecutor;
  const portrait = await readPersonPortrait(db, "u", "p");
  assert.match(portrait.summary, /Наблюдения о поведении\nУточняет срок/);
  assert.match(portrait.summary, /Гипотезы\nВозможно/);
  assert.deepEqual(portrait.facts[1].evidence, evidence.map(ref => ({
    ...ref, sent_at: new Date(ref.sent_at), chat_id,
  })));
});

test("person and meeting portraits respect owner, source, participant, scopes and original grant", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async () => {
  const db = new DatabaseService({ datasourceUrl: process.env.MCP_TEST_DATABASE_URL });
  const user = randomUUID(), peer = "783531", session = randomUUID(), person = randomUUID(), other = randomUUID();
  const meeting = randomUUID(), material = randomUUID(), briefing = randomUUID(), subject = randomUUID();
  const origin = `telegram:${person}:${peer}`;
  const people = new PeopleService(db);
  const read = (brief: string | null = briefing) => readMeetingPortraits(db, user, meeting, brief);
  try {
    await db.appUser.create({ data: { id: user, name: "Fixture" } });
    await db.person.createMany({ data: [person, other].map(id => ({ id, userId: user, name: "Contact" })) });
    await db.authIdentity.create({ data: { userId: user, provider: "telegram", subject, name: "Fixture" } });
    await db.telegramSession.create({ data: { id: session, telegramUser: { id: subject }, tokenHash: randomBytes(32),
      sessionCiphertext: Buffer.alloc(1), sessionIv: Buffer.alloc(12), sessionAuthTag: Buffer.alloc(16) } });
    await db.personIdentity.create({ data: { userId: user, personId: person, provider: "telegram", externalId: peer } });
    await db.telegramSelectedChat.create({ data: { sessionId: session, chatId: peer } });
    const { grantId } = await db.telegramContextCursor.findFirstOrThrow({ where: { userId: user, chatId: peer } });
    const older = new Date(Date.now() - 7 * 86_400_000), newer = new Date(Date.now() - 86_400_000);
    const evidence = [
      { message_id: 45, quote: "Когда нужно закончить?", sent_at: older.toISOString() },
      { message_id: 46, quote: "Какой срок у этой задачи?", sent_at: newer.toISOString() },
    ];
    const snapshot = [
      { kind: "behavior", text: "Перед началом работы уточняет срок." },
      { kind: "hypothesis", text: "Возможно, предпочитает заранее знать ограничения." },
    ].map(fact => ({ ...fact, topic_key: "срок", message_id: 46, sent_at: newer.toISOString(), evidence }));
    const populate = async () => {
      await db.telegramContextMessage.createMany({ data: evidence.map(ref => ({
        userId: user, sessionId: session, chatId: peer, messageId: ref.message_id, body: ref.quote,
        sentAt: new Date(ref.sent_at), outgoing: false, invitationEligible: true, portraitSourceVerified: true,
      })) });
      await db.$executeRaw`UPDATE telegram_context_cursors SET portrait_snapshot=${JSON.stringify(snapshot)}::jsonb,
        portrait_snapshot_person_id=${person}::uuid, portrait_valid_until=now()+interval '1 day'
        WHERE user_id=${user}::uuid AND session_id=${session}::uuid AND chat_id=${peer}`;
    };
    await populate();
    const detail = await people.telegramPortrait(user, person);
    assert.match(detail.summary, /Перед началом работы/);
    assert.deepEqual(detail.facts.map(fact => fact.kind), ["behavior", "hypothesis"]);
    assert.deepEqual(detail.facts[1].evidence, evidence.map(ref => ({ ...ref, chat_id: peer, sent_at: new Date(ref.sent_at) })));
    assert.deepEqual((await people.telegramPortrait(randomUUID(), person)).facts, []);
    assert.deepEqual((await people.telegramPortrait(user, other)).facts, []);
    const scope = { people: [person], telegram: [origin] };
    await db.meeting.create({ data: { id: meeting, title: "Review", type: "negotiation", userId: user,
      personId: other, goals: [{ id: randomUUID(), text: "Discussion", status: "pending" }], preparationScope: scope } });
    await db.meetingParticipant.create({ data: { meetingId: meeting, personId: person, position: 1 } });
    await db.meetingBriefing.create({ data: { id: briefing, meetingId: meeting, status: "ready", calendarScope: scope } });
    await db.meetingMaterial.create({ data: { id: material, meetingId: meeting, originKey: origin,
      type: "note", title: "Telegram", status: "ready" } });
    assert.deepEqual(await read(), []);
    await db.meetingMaterial.update({ where: { id: material }, data: { telegramGrantId: grantId } });
    const expected = [{ person_id: person, person_name: "Contact", ...detail }];
    assert.deepEqual(await read(), expected);
    assert.deepEqual(await readLivePortraits(db, user, meeting, briefing, new AbortController().signal), expected);
    assert.deepEqual(await read(randomUUID()), []);
    for (const field of ["people", "telegram"]) {
      await db.meeting.update({ where: { id: meeting }, data: { preparationScope: { ...scope, [field]: [] } } });
      assert.deepEqual(await read(), []);
      await db.meeting.update({ where: { id: meeting }, data: { preparationScope: scope } });
      await db.meetingBriefing.update({ where: { id: briefing }, data: { calendarScope: { ...scope, [field]: [] } } });
      assert.deepEqual(await read(), []);
      await db.meetingBriefing.update({ where: { id: briefing }, data: { calendarScope: scope } });
    }
    await db.telegramContextMessage.updateMany({ where: { userId:user, sessionId:session, chatId:peer }, data: { body:"I no longer work there" } });
    assert.deepEqual(await read(), []);
    assert.deepEqual((await people.telegramPortrait(user, person)).facts, []);
    await db.telegramSelectedChat.deleteMany({ where: { sessionId: session, chatId: peer } });
    await db.telegramSelectedChat.create({ data: { sessionId: session, chatId: peer } });
    await populate();
    assert.deepEqual(await read(), []);
    assert.equal((await people.telegramPortrait(user, person)).facts.length, 2);
  } finally {
    await db.telegramSession.deleteMany({ where: { id: session } });
    await db.appUser.deleteMany({ where: { id: user } });
    await db.$disconnect();
  }
});


test("a cancelled or unavailable portrait lookup leaves Live hints usable", async () => {
  const abort = new AbortController();
  let calls = 0;
  let release: () => void;
  const busy = new Promise<void>(resolve => { release = resolve; });
  const slow = { $transaction: () => { calls++; return busy; } } as unknown as DatabaseService;
  const pending = readLivePortraits(slow, "user", "meeting", null, abort.signal);
  abort.abort();
  assert.deepEqual(await pending, []);
  assert.deepEqual(await readLivePortraits(slow, "user", "meeting", null, abort.signal), []);
  assert.equal(calls, 1);
  release!();
  const unavailable = { $transaction: async () => { throw new Error("statement timeout"); } } as unknown as DatabaseService;
  assert.deepEqual(await readLivePortraits(unavailable, "user", "meeting", null, new AbortController().signal), []);
});
