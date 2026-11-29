require("reflect-metadata");
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");

test("briefing preparation uses the current conversation language and preserves source excerpts", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async t => {
  const {DatabaseService} = require("../dist/database/database.service");
  const {MeetingBriefingService} = require("../dist/meetings/meeting-briefing.service");
  const db = new DatabaseService({datasourceUrl: process.env.MCP_TEST_DATABASE_URL});
  const userId = randomUUID();
  const meetingId = randomUUID();
  t.after(async () => {
    try { await db.appUser.deleteMany({where: {id: userId}}); }
    finally { await db.$disconnect(); }
  });
  await db.appUser.create({data: {id: userId, name: "Owner", preferences: {language: "en"}}});
  await db.meeting.create({data: {
    id: meetingId, userId, title: "Обсуждение поставки", type: "negotiation", language: "ru",
    goals: [{text: "Уточнить сроки"}],
  }});

  const excerpt = "Срок поставки — 30 дней.";
  const requests = [];
  const model = {async *complete(input, {systemPrompt}) {
    requests.push({context: JSON.parse(input), systemPrompt});
    const argument = systemPrompt.includes("English (en)") ? "Delivery takes 30 days." : "Поставка займёт 30 дней.";
    yield {event: "token", data: {text: JSON.stringify({
      key_arguments: [{text: argument, source_ids: ["material_1"]}],
      expected_objections: [], questions: [], red_lines: [],
    })}};
  }};
  const materials = {search: async () => ({
    status: "ready",
    hits: [{
      material_id: randomUUID(), title: "Условия поставки", filename: "delivery.txt", url: null,
      ordinal: 0, start_offset: 0, end_offset: excerpt.length, excerpt, score: 1,
    }],
  })};
  const briefings = new MeetingBriefingService(db, model, {collect: async () => []}, materials, {search: async () => []});
  t.mock.method(briefings, "wake", () => {});

  const prepare = async () => {
    await briefings.prepare(userId, meetingId);
    await briefings.runOne();
    const row = await db.meetingBriefing.findUniqueOrThrow({where: {meetingId}});
    assert.equal(row.status, "ready");
    assert.equal(row.payload.sources[0].excerpt, excerpt);
    return row;
  };
  const english = await prepare();
  assert.equal(requests[0].context.output_language, "en");
  assert.equal(requests[0].context.meeting.language, "ru");
  assert.equal(requests[0].context.meeting.title, "Обсуждение поставки");
  assert.match(requests[0].systemPrompt, /all generated item text in English \(en\)/);
  assert.equal(english.payload.key_arguments[0].text, "Delivery takes 30 days.");

  await db.appUser.update({where: {id: userId}, data: {preferences: {language: "ru"}}});
  const russian = await prepare();
  assert.equal(requests[1].context.output_language, "ru");
  assert.equal(requests[1].context.meeting.language, "ru");
  assert.match(requests[1].systemPrompt, /all generated item text in Russian \(ru\)/);
  assert.equal(russian.payload.key_arguments[0].text, "Поставка займёт 30 дней.");
  assert.notEqual(russian.id, english.id);
  assert.equal((await db.meeting.findUniqueOrThrow({where: {id: meetingId}})).language, "ru");
});
