import "reflect-metadata";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AppConfigService } from "../src/config/app-config.service";
import { OpenRouterService } from "../src/llm/openrouter.service";
import { TelegramInvitationClassifier, type InvitationMessage, MAX_INVITATION_MESSAGE_CHARS } from "../src/telegram/telegram-invitation-classifier";

function env(t: TestContext, name: string, value: string) {
  const previous = process.env[name];
  process.env[name] = value;
  t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
}

function classifier() {
  const config = new AppConfigService();
  return new TelegramInvitationClassifier(config, new OpenRouterService(config, { fetch: (...args) => fetch(...args) }));
}

const dialogue: InvitationMessage[] = [
  { id: 11, speaker: "contact", text: "Созвонимся?" },
  { id: 12, speaker: "owner", text: "Завтра в три?" },
  { id: 13, speaker: "contact", text: "Да" },
];

test("invitation classifier sends a bounded chat window as data and enforces the configured structured model", async t => {
  env(t, "TELEGRAM_INVITATION_MODE", "llm");
  env(t, "TELEGRAM_INVITATION_CONTEXT_MESSAGES", "3");
  env(t, "OPENROUTER_API_KEY", "classifier-test");
  env(t, "TELEGRAM_INVITATION_MODEL", "fixture/cheap");
  const long = [{ ...dialogue[0], text: "A".repeat(2000) }, ...dialogue.slice(1)];
  const base = { action: "suggest", anchorId: 11, title: "Созвон", localDate: "2026-11-26", localTime: "16:00", relativeStart: null, evidenceIds: [11, 12, 13] };
  let result: unknown = base;
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    assert.equal(body.model, "fixture/cheap");
    assert.equal(body.response_format.type, "json_schema");
    assert.equal(body.response_format.json_schema.strict, true);
    assert.ok(body.max_tokens > 0 && body.max_tokens < 300);
    assert.deepEqual(body.messages.map((m: { role: string }) => m.role), ["system", "user"]);
    const sent = JSON.parse(body.messages[1].content);
    assert.equal(sent.triggerId, 13);
    assert.equal(sent.timeZone, "Europe/Moscow");
    assert.equal(sent.messages[2].localSentAt, "2026-11-26T13:26");
    assert.deepEqual(sent.messages.map((m: InvitationMessage) => m.id), [11, 12, 13]);
    assert.equal(sent.messages[0].text.length, MAX_INVITATION_MESSAGE_CHARS);
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(result) } }] });
  });
  const service = classifier();
  const context: InvitationMessage[] = [{ id: 10, speaker: "owner", text: "outside window" }, ...long];
  const ts = Date.parse("2026-11-26T13:26:00+03:00") / 1000;
  const run = () => service.classify(context.map(m => ({...m, sentAt: ts})), 13, "Europe/Moscow");
  assert.deepEqual(await run(), {action: "suggest", anchorId: 11, title: "Созвон", evidenceIds: [11,12,13], scheduledAt: new Date("2026-11-26T13:00:00Z")});
  for (const invalid of [{localDate:"2026-02-30"}, {localTime:"25:00"}, {localDate:null}, {localTime:"12:00"}]) {
    result = {...base,...invalid};
    assert.equal((await run())?.scheduledAt, null);
  }
  for (const invalid of [{anchorId: 10}, {action:"accept"}, {title:" "}, {extra:true}, {evidenceIds:[10]}]) {
    result = {...base,...invalid};
    assert.equal(await run(),null);
  }
  const empty = {title:"",localDate:null,localTime:null,relativeStart:null,evidenceIds:[]};
  result = {...empty,action:"none",anchorId:null};
  assert.equal((await run())?.action,"none");
  result = {...empty,action:"withdraw",anchorId:11,evidenceIds:[11,13]};
  assert.equal((await run())?.action,"withdraw");
});

test("disabled and unconfigured modes skip inference; invalid configuration fails fast", async t => {
  env(t, "TELEGRAM_INVITATION_MODE", "rules");
  env(t, "OPENROUTER_API_KEY", "classifier-test");
  const fetch = t.mock.method(globalThis, "fetch");
  assert.equal(await classifier().classify(dialogue, 13), null);
  process.env.TELEGRAM_INVITATION_MODE = "llm";
  process.env.OPENROUTER_API_KEY = "";
  assert.equal(await classifier().classify(dialogue, 13), null);
  assert.equal(fetch.mock.callCount(), 0);
  env(t, "TELEGRAM_INVITATION_CONTEXT_MESSAGES", "2000");
  assert.throws(classifier, /TELEGRAM_INVITATION_CONTEXT_MESSAGES/);
});

test("an expired, truncated or invalid completion reports a retryable technical failure", async t => {
  env(t, "TELEGRAM_INVITATION_MODE", "llm");
  env(t, "OPENROUTER_API_KEY", "classifier-test");
  env(t, "TELEGRAM_INVITATION_TIMEOUT_MS", "25");
  const service = classifier();
  const upstream = t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    await delay(5000, undefined, { signal: options.signal! });
    return new Response();
  });
  assert.equal(await service.classify(dialogue, 13), null);
  for (const response of [
    new Response(null, { status: 429 }),
    Response.json({ choices: [{ finish_reason: "length", message: { content: '{"action":"none","anchorId":null,"title":""}' } }] }),
    Response.json({ choices: [{ finish_reason: "stop", message: { content: "not JSON" } }] }),
  ]) {
    upstream.mock.mockImplementation(async () => response);
    assert.equal(await service.classify(dialogue, 13), null);
  }
});

test("voice acceptance keeps a relative appointment anchored to its proposal even without a profile time zone", async t => {
  env(t, "TELEGRAM_INVITATION_MODE", "llm");
  env(t, "OPENROUTER_API_KEY", "classifier-test");
  const proposed = Date.parse("2026-11-26T23:55:10Z") / 1000;
  const messages: InvitationMessage[] = [
    { id: 41, speaker: "owner", text: "Созвонимся через 15 минут?", sentAt: proposed },
    { id: 42, speaker: "contact", text: "Готов", sentAt: proposed + 180 },
  ];
  let sourceId = 41;
  t.mock.method(globalThis, "fetch", async () => Response.json({
    choices: [{ finish_reason: "stop", message: {content: JSON.stringify({
      action: "suggest", title: "Созвон", anchorId: 41, localDate: null, localTime: null,
      relativeStart: { messageId: sourceId, minutes: 15 }, evidenceIds: [41, 42],
    })} }],
  }));
  const run = () => classifier().classify(messages, 42);
  assert.equal((await run())?.scheduledAt?.toISOString(), "2026-11-27T00:10:10.000Z");
  sourceId = 99;
  assert.equal((await run())?.scheduledAt, null);
  sourceId = 41;
  messages[1].sentAt = proposed + 16 * 60;
  assert.equal((await run())?.scheduledAt, null);
});
