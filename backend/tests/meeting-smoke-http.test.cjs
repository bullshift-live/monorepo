require("reflect-metadata");
const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const { mkdtemp, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { promisify } = require("node:util");

test("CLI exercises the HTTP and WebSocket meeting workflow without a frontend", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async () => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  process.env.AUDIO_BACKEND = "openrouter";
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { RealtimeGateway } = require("../dist/realtime/realtime.gateway");
  const { OpenRouterService } = require("../dist/llm/openrouter.service");
  const { DatabaseService } = require("../dist/database/database.service");
  const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  const db = app.get(DatabaseService);
  const model = app.get(OpenRouterService);
  model.isConfigured = () => true;
  model.transcribeAudio = async () => "Поставка в пятницу";
  model.complete = async function* (input, options) {
    const data = options.systemPrompt === require("../dist/meetings/meeting-report-content").reportPrompt
      ? { summary: "Поставка обсуждена", commitments: [], disputed_points: [], goal_statuses: [], follow_up_draft: "" }
      : options.systemPrompt.includes("Prepare a practical")
      ? { key_arguments: [], expected_objections: [], questions: [], red_lines: [] }
      : { hint: {
        type: "question", text: input.includes("следующую") ? "Кто отвечает за отгрузку?" : "Какие сроки поставки?",
        goal_id: null, source_ids: [],
      } };
    yield { event: "token", data: { text: JSON.stringify(data) } };
  };
  const dir = await mkdtemp(join(tmpdir(), "meeting-cli-"));
  try {
    await app.listen(0, "127.0.0.1");
    app.get(RealtimeGateway).attach(app.getHttpServer());
    const pcm = join(dir, "speech.pcm");
    await writeFile(pcm, Buffer.alloc(1600));
    const { stdout } = await promisify(execFile)(process.execPath, [
      "scripts/meeting-smoke.cjs", "--local", "--pcm", pcm, "--prepare", "--next-hint", "--mark-progress", "--check-commitments", "--timeout-ms", "5000",
    ], {
      env: { ...process.env, BACKEND_URL: await app.getUrl(), NODE_ENV: "test" },
      timeout: 30_000,
    });
    const events = stdout.trim().split("\n").map(JSON.parse);
    assert.ok(events.some((event) => event.step === "briefing" && event.status === "ready"));
    assert.ok(events.some((event) => event.type === "transcript.final" && event.transcript === "Поставка в пятницу"));
    assert.deepEqual(events.filter((event) => event.type === "response").map((event) => event.hint.mode), ["automatic", "manual"]);
    assert.ok(events.some((event) => event.step === "progress" && event.replay_verified));
    assert.ok(events.some((event) => event.type === "session.closed"));
    const report = events.find((event) => event.step === "report");
    assert.equal(report.report_status, "ready");
    assert.equal(report.report.important_moments.length, 1);
    assert.equal(report.report.manual_goal_updates.length, 1);
    assert.ok(events.find((event) => event.step === "report_confirmed")?.confirmed_at);
    assert.equal(events.at(-1).step, "commitments_verified");
    assert.equal(events.at(-1).status, "done");
    assert.doesNotMatch(stdout, /usr_[A-Za-z0-9_-]{43}/);
    const meeting = events.find((event) => event.step === "meeting");
    assert.equal(await db.meeting.count({ where: { id: meeting.id } }), 0);
  } finally {
    try { await app.close(); }
    finally { await rm(dir, { recursive: true, force: true }); }
  }
});
