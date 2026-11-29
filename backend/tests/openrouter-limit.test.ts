import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { runWithOperation } from "../src/common/operation-context";
import { AppConfigService } from "../src/config/app-config.service";
import { DatabaseService } from "../src/database/database.service";
import { OpenRouterTransport } from "../src/llm/openrouter-transport";

test("OpenRouter does not dispatch when the quota store is unavailable or waiting past cancellation", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  const config = new AppConfigService();
  const broken = new OpenRouterTransport({ query: async () => { throw new Error("unreachable"); } } as unknown as DatabaseService, config);
  await assert.rejects(broken.fetch("http://test.invalid", { signal: new AbortController().signal }), /unreachable/);

  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const stalled = new OpenRouterTransport({ query: async () => { await blocked; return { rowCount: 1 }; } } as unknown as DatabaseService, config);
  const controller = new AbortController();
  const one = stalled.fetch("http://test.invalid", { signal: controller.signal });
  const two = stalled.fetch("http://test.invalid", { signal: controller.signal });
  await Promise.resolve();
  controller.abort();
  await Promise.all([assert.rejects(one, { name: "AbortError" }), assert.rejects(two, { name: "AbortError" })]);
  release();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(fetch.mock.callCount(), 0);
});

test("two independent OpenRouter transports space admissions and share the provider cooldown in PostgreSQL", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async t => {
  const url = new URL(process.env.MCP_TEST_DATABASE_URL!);
  const schema = "rps_" + randomUUID().replaceAll("-", "");
  const admin = new DatabaseService({ datasourceUrl: url.href });
  url.searchParams.set("schema", schema);
  const db1 = new DatabaseService({ datasourceUrl: url.href });
  const db2 = new DatabaseService({ datasourceUrl: url.href });
  await admin.query(`CREATE SCHEMA ${schema}`);
  t.after(async () => {
    await Promise.all([db1.$disconnect(), db2.$disconnect()]);
    try { await admin.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await admin.$disconnect(); }
  });
  const migration = await readFile("prisma/migrations/20261126050100_openrouter_limit/migration.sql", "utf8");
  for (const statement of migration.split(";").filter(part => part.trim())) await db1.query(statement);
  const priorityMigration = await readFile("prisma/migrations/20261126215100_openrouter_admission/migration.sql", "utf8");
  for (const statement of priorityMigration.split(";").filter(part => part.trim())) await db1.query(statement);
  const config = { openRouterRps: 10, openRouter429BackoffMs: 300 } as AppConfigService;
  const first = new OpenRouterTransport(db1, config);
  const second = new OpenRouterTransport(db2, config);
  let failureHeaders: HeadersInit | undefined;
  const fetch = t.mock.method(globalThis, "fetch", async () => failureHeaders
    ? new Response(null, { status: 429, headers: failureHeaders }) : Response.json({}));
  const request = (transport: OpenRouterTransport, signal = AbortSignal.timeout(8000)) => transport.fetch("http://test.invalid", { signal });
  const start = performance.now();
  await Promise.all([first, second, first, second].map(client => request(client)));
  assert.ok(performance.now() - start >= 290, "four admission slots at 10 RPS span at least 300 ms");

  const abandonedId = randomUUID();
  await db1.query(`INSERT INTO openrouter_waiters (id, live, expires_at)
    VALUES ($1::uuid, true, clock_timestamp() - interval '1 second')`, [abandonedId]);
  // Hold the next slot until both lanes on each replica have joined the queue.
  await db1.query("UPDATE openrouter_limit SET next_at = clock_timestamp() + interval '400 milliseconds'");
  const order: string[] = [];
  function burst(client: OpenRouterTransport, live: boolean, name: string, count: number) {
    return Array.from({ length: count }, (_, i) => runWithOperation({ operationId: name, live },
      () => request(client).then(() => order.push(name + i))));
  }
  const pending = [...burst(first, false, "bgA", 3), ...burst(second, false, "bgB", 3)];
  pending.push(...burst(first, true, "liveA", 4), ...burst(second, true, "liveB", 4));
  await Promise.all(pending);
  assert.deepEqual(order.slice(0, 3).map(label => label.slice(0, 4)), ["live", "live", "live"]);
  assert.ok(order[3].startsWith("bg"), "background gets a slot during continuous live traffic");
  assert.ok(order[0].slice(0, 5) !== order[1].slice(0, 5), "oldest waiting replica gets the next live slot");

  assert.equal((await db1.query("SELECT id FROM openrouter_waiters")).rowCount, 0,
    "abandoned and admitted tickets were reclaimed");

  // Simulate another sweeper retaining a lock on an expired ticket.
  await db1.query(`INSERT INTO openrouter_waiters (id, live, expires_at)
    VALUES ($1::uuid, false, clock_timestamp() - interval '1 second')`, [abandonedId]);
  await db1.transaction(async tx => {
    await tx.query("SELECT id FROM openrouter_waiters WHERE id = $1::uuid FOR UPDATE", [abandonedId]);
    await request(second, AbortSignal.timeout(1500));
  });

  // Two paused replicas resume after the lease elapsed. Both must lose their old
  // positions even if nobody has swept their expired rows yet.
  await db1.query("UPDATE openrouter_limit SET next_at = clock_timestamp() + interval '30 seconds'");
  const cancellation = new AbortController();
  const resuming = Promise.all([first, second].map(client =>
    assert.rejects(request(client, cancellation.signal), { name: "AbortError" })));
  const waitForCount = async (sql: string) => {
    const deadline = performance.now() + 6000;
    while ((await db1.query(sql)).rowCount !== 2) {
      assert.ok(performance.now() < deadline, "both replicas should refresh their waiting tickets");
      await sleep(20);
    }
  };
  try {
    await waitForCount("SELECT id FROM openrouter_waiters WHERE expires_at > clock_timestamp()");
    await db1.query(`UPDATE openrouter_waiters SET expires_at = clock_timestamp() - interval '1 second',
      joined_at = clock_timestamp() - interval '1 day'`);
    await waitForCount(`SELECT id FROM openrouter_waiters WHERE expires_at > clock_timestamp()
      AND joined_at > clock_timestamp() - interval '1 hour'`);
  } finally {
    cancellation.abort();
    await resuming;
    await db1.query("UPDATE openrouter_limit SET next_at = clock_timestamp()");
  }

  for (const headers of [{ "retry-after": "1" }, { "retry-after": "malformed" },
    { "retry-after": "Thu, 26 Nov 2026 08:00:01 GMT", date: "Thu, 26 Nov 2026 08:00:00 GMT" }]) {
    failureHeaders = headers as HeadersInit;
    const startedAt = performance.now();
    assert.equal((await request(first)).status, 429);
    const { rows } = await db2.query<{ remaining_ms: number }>(`SELECT
      EXTRACT(EPOCH FROM next_at - clock_timestamp())::float8 * 1000 AS remaining_ms FROM openrouter_limit`);
    const expected = headers["retry-after"] === "malformed" ? 300 : 1000;
    assert.ok(rows[0].remaining_ms <= expected && rows[0].remaining_ms >= expected - (performance.now() - startedAt) - 1,
      `provider cooldown should last ${expected} ms`);
    failureHeaders = undefined;
    const before = fetch.mock.callCount();
    await assert.rejects(request(second, AbortSignal.timeout(150)), /abort|timeout/i);
    assert.equal(fetch.mock.callCount(), before);
    await request(second);
  }
});
