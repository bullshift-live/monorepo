import "reflect-metadata";
import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { test } from "node:test";
import type { GoogleConnection } from "@prisma/client";
import type { DatabaseService } from "../src/database/database.service";
import { CalendarLiveWorker } from "../src/google/calendar-live.worker";
import type { GoogleCalendarService } from "../src/google/google-calendar.service";
import { GoogleProviderService } from "../src/google/google-provider.service";

test("calendar slots refill independently and shutdown drains only the pages already claimed", async t => {
  const pending = Array.from({ length: 8 }, (_, i) => ({ user_id: String(i) }));
  const db = {
    $queryRaw: async (_sql: TemplateStringsArray, _claim: string, limit = 4) => pending.splice(0, limit),
    googleConnection: { findFirst: async ({ where }: { where: { userId: string } }) => where },
  };
  const worker = new CalendarLiveWorker(db as unknown as DatabaseService, {} as GoogleCalendarService, new GoogleProviderService());
  const started: string[] = [];
  const inFlight = new Map<string, () => void>();
  t.mock.method(worker as unknown as { page(account: GoogleConnection): Promise<void> }, "page", async account => {
    started.push(account.userId);
    await new Promise<void>(resolve => inFlight.set(account.userId, resolve));
    inFlight.delete(account.userId);
  });
  t.mock.timers.enable({ apis: ["setInterval"] });
  worker.onModuleInit();
  t.mock.timers.tick(3000);
  try {
    await nextTurn();
    assert.equal(inFlight.size, 4);
    inFlight.get("0")!();
    await nextTurn();
    assert.deepEqual(started, ["0", "1", "2", "3", "4"]);
    assert.equal(inFlight.size, 4);
  } finally {
    const stopping = worker.onModuleDestroy();
    for (const release of inFlight.values()) release();
    await stopping;
  }
  assert.equal(pending.length, 3);
});

test("Google Calendar throttling preserves the provider's retry delay", async t => {
  const provider = new GoogleProviderService();
  const failure = { error: { errors: [{ reason: "userRateLimitExceeded" }] } };
  for (const status of [429, 403]) {
    const request = t.mock.method(globalThis, "fetch", async () =>
      new Response(JSON.stringify(failure), { status, headers: { "Retry-After": "120" } }));
    assert.deepEqual(await provider.syncPrimaryCalendar("token", new URLSearchParams()),
      { status: "unavailable", retryAfterMs: 120_000 });
    request.mock.restore();
  }
});

test("headerless calendar quotas have a shared delay while other Google errors keep their own status", async t => {
  const provider = new GoogleProviderService();
  const cases = [
    { status:429, reason:"", result:{ status:"unavailable", retryAfterMs:30_000 } },
    { status:403, reason:"userRateLimitExceeded", result:{ status:"unavailable", retryAfterMs:30_000 } },
    { status:403, reason:"rateLimitExceeded", result:{ status:"unavailable", retryAfterMs:30_000 } },
    { status:403, reason:"forbidden", result:{ status:"unavailable"} },
    { status:403, reason:"insufficientPermissions", result:{ status:"reauthorization_required"} },
    { status:503, reason:"backendError", result:{ status:"unavailable"} },
  ];
  for (const { status, reason, result } of cases) {
    const request = t.mock.method(globalThis, "fetch", async () =>
      new Response(JSON.stringify({error:{errors:[{reason}]}}), {status}));
    assert.deepEqual(await provider.syncPrimaryCalendar("token",new URLSearchParams()), result);
    request.mock.restore();
  }
});
