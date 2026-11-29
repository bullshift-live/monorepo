require("reflect-metadata");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { test } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");

test("meeting output follows the account language while speech and evidence stay in their original language", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
  timeout: 35_000,
}, async () => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  process.env.AUDIO_BACKEND = "openrouter";
  process.env.OPENROUTER_API_KEY = "test-key";
  process.env.OPENROUTER_BASE_URL = "http://127.0.0.1:1/v1";
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { AssistantService } = require("../dist/assistant/assistant.service");
  const { AppConfigService } = require("../dist/config/app-config.service");
  const { backendRegistry } = require("../dist/common/metrics");
  const { DatabaseService } = require("../dist/database/database.service");
  const { OpenRouterService } = require("../dist/llm/openrouter.service");
  const { MeetingBriefingService } = require("../dist/meetings/meeting-briefing.service");
  const { MeetingReportService } = require("../dist/meetings/meeting-report.service");
  const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  const db = app.get(DatabaseService);
  const model = app.get(OpenRouterService);
  const briefs = app.get(MeetingBriefingService);
  const reports = app.get(MeetingReportService);
  const assistant = app.get(AssistantService);
  const userId = randomUUID();
  const meetingId = randomUUID();
  const speech = "Поставка будет в четверг";
  const calls = [];
  const speechLanguages = [];

  model.transcribeAudio = async (audio) => {
    speechLanguages.push(audio.language);
    return speech;
  };
  model.complete = async function* (input, { systemPrompt }) {
    calls.push({ input, systemPrompt });
    if (systemPrompt.includes("Draft a short follow-up")) {
      yield { event: "token", data: { text: "Please confirm the delivery date." } };
      return;
    }
    let output;
    if (systemPrompt.includes("Prepare a practical meeting briefing")) {
      output = { key_arguments: [], expected_objections: [], questions: [], red_lines: [] };
    } else if (systemPrompt.includes("Draft a factual post-meeting report")) {
      output = { summary: "Delivery was discussed.", commitments: [], disputed_points: [], goal_statuses: [], follow_up_draft: "" };
    } else {
      output = { hint: { type: "fact_check", text: "Уточните источник", goal_id: null, source_ids: [] } };
    }
    yield { event: "token", data: { text: JSON.stringify(output) } };
  };

  async function waitFor(read, predicate) {
    for (let attempt = 0; attempt < 200; attempt++) {
      const result = await read();
      if (predicate(result)) return result;
      await delay(30);
    }
    assert.fail("Timed out waiting for the meeting worker");
  }

  const setLanguage = (assistant_language) => db.appUser.update({
    where: { id: userId }, data: { preferences: { language: "ru", assistant_language } },
  });
  const prepare = () => briefs.prepare(userId, meetingId, { forSuggestion: true });
  const ready = () => waitFor(() => briefs.get(userId, meetingId), result => result.status === "ready");

  try {
    await app.listen(0, "127.0.0.1");
    await db.appUser.create({ data: { id: userId, name: "Owner", preferences: { language: "ru", assistant_language: "ru" } } });
    await db.meeting.create({ data: {
      id: meetingId, userId, title: "Согласование", type: "negotiation", language: "ru",
      goals: [{ id: randomUUID(), text: "Согласовать срок", status: "open" }],
    } });

    const original = await prepare();
    await ready();
    assert.equal(JSON.parse(calls[0].input).output_language, "ru");
    await db.$executeRaw`UPDATE meeting_briefings SET payload=payload-'output_language' WHERE meeting_id=${meetingId}::uuid`;
    assert.equal((await prepare()).briefing_id, original.briefing_id, "legacy brief stays reusable in the original language");
    await setLanguage("en");
    assert.equal((await briefs.get(userId, meetingId)).briefing_id, original.briefing_id);
    const regenerated = await prepare();
    assert.notEqual(regenerated.briefing_id, original.briefing_id);
    await ready();
    assert.equal((await prepare()).briefing_id, regenerated.briefing_id);
    assert.equal(JSON.parse(calls[1].input).output_language, "en");
    assert.equal(JSON.parse(calls[1].input).meeting.title, "Согласование");
    assert.match(calls[1].systemPrompt, /output_language/);

    const { id: sessionId } = await assistant.createForMeeting(userId, meetingId);
    const response = async (packet) => {
      await assistant.submit(userId, sessionId, packet);
      const matches = event => event.type === "response" && event.request_id === packet.request_id;
      return (await waitFor(() => assistant.events(userId, sessionId), result => result.some(matches))).find(matches);
    };
    const hint = await response({ request_id: "audio", sample_rate: 16000, audio: Buffer.alloc(1600).toString("base64") });
    assert.deepEqual(speechLanguages, ["ru"]);
    assert.equal(hint.transcript, speech);
    assert.equal(hint.text, "The meeting materials do not confirm this claim. Ask for the source.");
    assert.match(calls[2].systemPrompt, /"output_language":"en"/);

    await setLanguage("ru");
    const manual = await response({ request_id: "manual", text: "Где подтверждение?" });
    assert.equal(manual.text, "Материалы встречи не подтверждают это утверждение. Уточните источник.");
    assert.match(calls[3].systemPrompt, /"output_language":"ru"/);

    const config = app.get(AppConfigService);
    const requestTimeoutMs = config.requestTimeoutMs;
    const complete = model.complete;
    config.requestTimeoutMs = 40;
    model.complete = async function* (_input, _options, signal) {
      await delay(80, undefined, { signal });
      throw new Error("Provider did not receive its deadline");
    };
    try {
      await assistant.submit(userId, sessionId, { request_id: "timeout", text: "Уточните срок" });
      await waitFor(() => assistant.events(userId, sessionId),
        events => events.some(event => event.type === "request.error" && event.request_id === "timeout"));
    } finally {
      config.requestTimeoutMs = requestTimeoutMs;
      model.complete = complete;
    }

    await setLanguage("en");
    await reports.end(userId, meetingId);
    const report = await waitFor(() => reports.get(userId, meetingId), result => result.report_status === "ready");
    assert.equal(report.report.summary, "Delivery was discussed.");
    const reportContext = JSON.parse(calls[4].input);
    assert.equal(reportContext.output_language, "en");
    assert.ok(reportContext.transcript.some(turn => turn.transcript === speech));
    assert.match(calls[4].systemPrompt, /output_language/);
    const followUp = await reports.followUp(userId, meetingId);
    assert.equal(followUp.follow_up_draft, "Please confirm the delivery date.");
    assert.equal(JSON.parse(calls[5].input).output_language, "en");

    const metrics = await backendRegistry.metrics();
    assert.match(metrics, /voice_backend_stage_attempts_total\{stage="briefing_generation",outcome="ok"\} 2\n/);
    assert.match(metrics, /voice_backend_stage_attempts_total\{stage="meeting_hint_generation",outcome="ok"\} 2\n/);
    assert.match(metrics, /voice_backend_stage_attempts_total\{stage="meeting_hint_generation",outcome="timeout"\} 1\n/);
    assert.match(metrics, /voice_backend_stage_attempts_total\{stage="meeting_report_generation",outcome="ok"\} 1\n/);
    assert.match(metrics, /voice_backend_stage_attempts_total\{stage="meeting_follow_up_generation",outcome="ok"\} 1\n/);
  } finally {
    try { await db.appUser.deleteMany({ where: { id: userId } }); }
    finally { await app.close(); }
  }
});
