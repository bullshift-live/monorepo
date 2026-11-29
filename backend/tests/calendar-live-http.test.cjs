require("reflect-metadata");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");

test("primary Calendar live sync checkpoints pages, reconciles drafts and fences disconnects", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async t => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  process.env.GOOGLE_TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { AuthService } = require("../dist/auth/auth.service");
  const { DatabaseService } = require("../dist/database/database.service");
  const { GoogleProviderService, CALENDAR_READ_SCOPE } = require("../dist/google/google-provider.service");
  const { GoogleTokenCipher } = require("../dist/google/google-token-cipher");
  const { CalendarLiveWorker } = require("../dist/google/calendar-live.worker");
  const app = await NestFactory.create(AppModule, { logger: false });
  const db = app.get(DatabaseService);
  const worker = app.get(CalendarLiveWorker);
  const { AutomaticPreparationWorker } = require("../dist/meetings/automatic-preparation.worker");
  const preparation = app.get(AutomaticPreparationWorker);
  t.mock.method(preparation, "onModuleInit", () => {});
  // Step the real worker deterministically even when the assertions take longer than its timer.
  t.mock.method(worker, "onModuleInit", () => {});
  let userId;
  try {
    await app.listen(0, "127.0.0.1");
    const auth = await app.get(AuthService).authenticateIdentity({ provider: "telegram", subject: randomUUID(), name: "Calendar" });
    userId = auth.user.id;
    const base = await app.getUrl();
    async function api(path, method = "GET", body) {
      const res = await fetch(base + "/api/" + path, { method,
        headers: { Authorization: "Bearer " + auth.access_token, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body) });
      assert.ok(res.ok, await res.clone().text());
      return res.json();
    }
    const toggle = enabled => api("integrations/google-calendar/live", "PUT", { enabled });
    const status = () => api("integrations/google-calendar/status");
    const googleSub = randomUUID();
    await db.googleConnection.create({ data: { userId, googleSub, email: "owner@example.com",
      scopes: [CALENDAR_READ_SCOPE], refreshToken: new GoogleTokenCipher().encrypt("refresh") } });
    const provider = app.get(GoogleProviderService);
    const { GoogleCalendarService } = require("../dist/google/google-calendar.service");
    const calendar = app.get(GoogleCalendarService);
    t.mock.method(provider, "refreshCalendarAccess", async () => ({ status: "ready", value: "token" }));
    const now = Date.now();
    const time = days => new Date(now + days * 86400000).toISOString();
    const event = (id, days = 7, extra = {}) => ({ id, status: "confirmed", summary: id,
      start: { dateTime: time(days) }, end: { dateTime: time(days + 0.05) }, attendees: [{ email: "guest@example.com" }], ...extra });
    let missing = [];
    t.mock.method(provider, "getPrimaryCalendarEvent", async (_token, id) => {
      if (["manual", "near-start"].includes(id)) return { status: "ready", value: event(id) };
      missing.push(id);
      return { status: "not_found" };
    });
    let respond, requests = [];
    t.mock.method(provider, "syncPrimaryCalendar", async (_token, query) => {
      requests.push(Object.fromEntries(query));
      return typeof respond === "function" ? respond() : respond;
    });
    const ready = value => ({ status: "ready", value });
    async function run(response) {
      respond = response;
      await db.googleConnection.update({ where: { userId }, data: { liveDue: new Date(0) } });
      await worker.tick();
    }
    const manual = await api("integrations/google/calendar/select", "POST", { event_id: "manual" });
    assert.equal((await status()).live_enabled, false);
    await run(null);
    assert.deepEqual(requests, []);
    assert.equal((await toggle(true)).live_enabled, true);
    await run(ready({ items: [
      event("manual"), event("series_1"), event("series_2"), event("meet", 7, { attendees: [], hangoutLink: "https://meet.google.com/aaa-bbbb-ccc" }),
      event("self", 7, { attendees: [{ email: "owner@example.com" }, { email: "room@example.com", resource: true }] }),
      event("declined", 7, { attendees: [{ self: true, responseStatus: "declined" }, { email: "guest@example.com" }] }),
      event("block", 7, { attendees: [], organizer: { email: "source@example.com" } }),
      event("allday", 7, { start: { date: "2032-01-01" }, end: { date: "2032-01-02" } }),
      event("past", -2), { id: "never-imported", status: "cancelled" },
    ], nextPageToken: "next" }));
    const first = requests.at(-1);
    assert.ok(first.timeMin && first.timeMax);
    const cooldownStart = Date.now();
    await run({ status: "unavailable", retryAfterMs: 120_000 });
    assert.equal((await status()).sync_status, "unavailable");
    const throttled = await db.googleConnection.findUniqueOrThrow({ where: { userId } });
    assert.ok(throttled.liveDue.getTime() >= cooldownStart + 120_000);
    assert.equal(throttled.livePage, "next");
    const countWhileThrottled = requests.length;
    await worker.tick();
    assert.equal(requests.length, countWhileThrottled);
    let scans = 0;
    const realFetch = globalThis.fetch;
    t.mock.method(globalThis, "fetch", async (input,init) => {
      if (input instanceof URL && input.hostname === "www.googleapis.com") {
        scans++;
        return new Response(null,{status:429});
      }
      return realFetch(input,init);
    });
    await db.googleConnection.update({where:{userId},data:{nextPreparationScan:new Date(0)}});
    await preparation.discover();
    assert.equal(scans,0,"live Retry-After also pauses automatic calendar preparation");

    await db.$executeRaw`UPDATE google_connections SET calendar_not_before=NULL,next_preparation_scan=now() WHERE user_id=${userId}::uuid`;
    // A different instance already has a Google request in flight when discovery receives its 429.
    let startRequest, releaseRequest;
    const started = new Promise(resolve => {startRequest = resolve;});
    const stalled = new Promise(resolve => {releaseRequest = resolve;});
    const replica = new GoogleCalendarService(db,provider);
    const success = replica.calendarRequest(userId,googleSub,async () => {
      await stalled;
      return {status:"ready",value:{}};
    });
    const concurrent = replica.calendarRequest(userId,googleSub,async () => {
      startRequest();
      await stalled;
      return {status:"unavailable",retryAfterMs:1000};
    });
    await started;
    try {
      await preparation.discover();
      assert.equal(scans,1);
    } finally {releaseRequest(); await Promise.all([success,concurrent]);}
    const stored = await db.googleConnection.findUniqueOrThrow({where:{userId}});
    assert.ok(stored.calendarNotBefore.getTime()>Date.now()+20_000,"a shorter concurrent Retry-After cannot shorten the pause");
    await run(ready({ items: [], nextSyncToken: "must-not-run" }));
    assert.equal(requests.length,countWhileThrottled,"the discovery Retry-After also pauses live imports");
    await db.$executeRaw`UPDATE google_connections SET calendar_not_before=NULL WHERE user_id=${userId}::uuid`;
    await run(ready({ items: [event("meet")], nextSyncToken: "cursor" }));
    assert.deepEqual(requests.at(-1), { ...first, pageToken: "next" });
    await run(null);
    assert.equal((await status()).sync_status, "ready");
    const list = () => api("meetings");
    const meetings = await list();
    assert.deepEqual(meetings.map(m => m.title).sort(), ["manual", "meet", "series_1", "series_2"]);
    assert.equal(meetings.find(m => m.title === "manual").id, manual.meeting_id);
    await db.meeting.update({ where: { id: manual.meeting_id }, data: { scheduledAt: new Date(time(9)), instructions: "owner edits" } });
    await run(ready({ items: [event("manual", 8), event("series_1", 8), event("outside-window", 180), { id: "series_2", status: "cancelled" }], nextSyncToken: "cursor2" }));
    assert.deepEqual(requests.at(-1), { syncToken: "cursor" });
    const moved = await list();
    assert.ok(!moved.some(m => m.title === "outside-window"), "incremental changes must respect the 90-day discovery window");
    const conflict = moved.find(m => m.title === "manual");
    assert.equal(conflict.calendar_sync_issue, "schedule_conflict");
    assert.equal(conflict.calendar_scheduled_at, time(8));
    assert.equal(conflict.scheduled_at, time(9));
    assert.equal(conflict.instructions, "owner edits");
    assert.equal(moved.find(m => m.title === "series_1").scheduled_at, time(8));
    assert.equal(moved.find(m => m.title === "series_2").calendar_sync_issue, "cancelled");
    await run(ready({ items: [], nextPageToken: "expired-page" }));
    const resetStart = Date.now();
    await run({ status: "invalid_page_token" });
    const reset = await db.googleConnection.findUniqueOrThrow({ where: { userId } });
    assert.ok(reset.liveDue.getTime() >= resetStart + 30_000);
    await run(ready({ items: [event("manual", 8), event("series_1", 8)], nextSyncToken: "replace" }));
    assert.ok(requests.at(-1).timeMin);
    await run(null);
    assert.deepEqual(missing, ["meet"]);
    assert.equal((await list()).find(m => m.title === "meet").calendar_sync_issue, "cancelled");
    await run({ status: "reauthorization_required" });
    assert.equal((await status()).sync_status, "reauthorization_required");
    await run(async () => {
      await toggle(false);
      return ready({ items: [event("late")], nextSyncToken: "discard" });
    });
    const calls = requests.length;
    await run(null);
    assert.equal(requests.length, calls);
    assert.equal((await status()).live_enabled, false);
    assert.equal((await list()).length, 4);
    const window = { googleSub, from: new Date(now), to: new Date(now + 9 * 86400000) };
    await assert.rejects(() => calendar.selectForPreparation(userId, { event_id: "near-start" }, window), /has not imported/);
    const source = await calendar.selectForPreparation(userId, { event_id: "manual" }, window);
    assert.equal(source.meetingId, manual.meeting_id);
    assert.equal((await list()).length, 4);
    const disconnected = await calendar.calendarRequest(userId,googleSub,async () => {
      await api("integrations/google-calendar", "DELETE");
      return {status:"unavailable",retryAfterMs:60_000};
    });
    assert.equal(disconnected.status,"unavailable");
    assert.equal((await status()).connected, false);
    assert.equal(await db.googleConnection.count({where:{userId}}),0);
    assert.equal((await list()).length, 4);
  } finally {
    if (userId) await db.appUser.delete({ where: { id: userId } });
    await app.close();
  }
});
