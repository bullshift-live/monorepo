import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { AssistantService } from "../src/assistant/assistant.service";
import { AppConfigService } from "../src/config/app-config.service";
import { DatabaseService } from "../src/database/database.service";
import type { OpenRouterService } from "../src/llm/openrouter.service";
import type { WhisperService } from "../src/transcription/whisper.service";
import { isolateTelegramWorkerDatabase as isolateWorkerDatabase } from "./telegram-worker-database";

const databaseUrl = isolateWorkerDatabase();

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

function workerDatabase(t: TestContext, stop: () => Promise<void>) {
  const db = new DatabaseService({ datasourceUrl: databaseUrl! });
  t.after(async () => {
    try { await stop(); }
    finally { await db.$disconnect(); }
  });
  return db;
}

test("a late response from an expired request claim cannot overwrite the replacement owner's result", {
  skip: !databaseUrl, timeout: 20_000,
}, async t => {
  let stopWorkers: (() => Promise<void>) | undefined;
  const db = workerDatabase(t, async () => { await stopWorkers?.(); });
  const config = new AppConfigService();
  const userId = randomUUID();
  await db.query("INSERT INTO app_users(id,name) VALUES ($1::uuid,'Owner')", [userId]);
  const firstStarted = deferred(), secondStarted = deferred(), firstRelease = deferred(), secondRelease = deferred();
  function worker(started: ReturnType<typeof deferred>, release: ReturnType<typeof deferred>, text: string) {
    const llm = { isConfigured: () => true, complete: async function*() {
      started.resolve();
      await release.promise;
      yield { event: "token", data: { text } };
    }};
    return new AssistantService(db, {} as WhisperService, llm as unknown as OpenRouterService, config);
  }
  const first = worker(firstStarted, firstRelease, "outdated");
  const second = worker(secondStarted, secondRelease, "current");
  stopWorkers = async () => {
    firstRelease.resolve();
    secondRelease.resolve();
    await Promise.all([first.onModuleDestroy(), second.onModuleDestroy()]);
  };
  const session = await first.create(userId);
  await first.submit(userId, session.id, { request_id: "turn", text: "Hello" });
  await firstStarted.promise;
  await db.query("UPDATE assistant_requests SET lease_until=clock_timestamp() WHERE session_id=$1::uuid", [session.id]);
  await second.onModuleInit();
  await secondStarted.promise;
  // Both upstream calls are still in flight. Resume the stale one before the valid one completes.
  // A second queued request is picked only after the replacement has finished the first one.
  await first.submit(userId, session.id, { request_id: "later", text: "Next" });
  firstRelease.resolve();
  await Promise.all((first as unknown as { activeJobs: Set<Promise<void>> }).activeJobs);
  await first.onModuleDestroy();
  assert.deepEqual(await first.events(userId, session.id), []);
  const ready = deferred();
  second.subscribe(session.id, e => { if (e.request_id === "later") ready.resolve(); });
  secondRelease.resolve();
  await ready.promise;
  const events = await first.events(userId, session.id);
  assert.deepEqual(events.map(event => [event.request_id, event.text]), [["turn", "current"], ["later", "current"]]);
});

test("live workers overlap independent sessions, cap concurrency and keep a session in order", {
  skip: !databaseUrl, timeout: 20_000,
}, async t => {
  const release = deferred();
  let service: AssistantService | undefined;
  const db = workerDatabase(t, async () => {
    release.resolve();
    await service?.onModuleDestroy();
  });
  const config = Object.assign(new AppConfigService(), { assistantWorkerConcurrency: 2 });
  const userId = randomUUID();
  await db.query("INSERT INTO app_users(id,name) VALUES ($1::uuid,'Owner')", [userId]);
  let active = 0, peak = 0;
  const first = deferred(), pair = deferred(), complete = deferred();
  const llm = { isConfigured: () => true, complete: async function*() {
    active++;
    peak = Math.max(peak, active);
    first.resolve();
    if (active === 2) pair.resolve();
    try { await release.promise; yield { event: "token", data: { text: "OK" } }; }
    finally { active--; }
  }};
  service = new AssistantService(db, {} as WhisperService, llm as unknown as OpenRouterService, config);
  const sessions = await Promise.all([service.create(userId), service.create(userId), service.create(userId)]);
  const events: string[] = [];
  for (const session of sessions) service.subscribe(session.id, e => {
    events.push(String(e.request_id));
    if (events.length === 4) complete.resolve();
  });
  const submit = (i: number, id: string) => service!.submit(userId, sessions[i].id, { request_id: id, text: id });
  await submit(0, "a1");
  await first.promise;
  await submit(0, "a2");
  await submit(1, "b");
  await submit(2, "c");
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([pair.promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("another session could not start while a1 was active")), 2500);
    })]);
    const processing = await db.query<{ request_id: string }>("SELECT request_id FROM assistant_requests WHERE status='processing' ORDER BY request_id");
    assert.deepEqual(processing.rows.map(row => row.request_id), ["a1", "b"]);
  } finally { clearTimeout(timer); release.resolve(); }
  await complete.promise;
  assert.equal(peak, 2);
  assert.deepEqual(events.filter(id => id.startsWith("a")), ["a1", "a2"]);
});
