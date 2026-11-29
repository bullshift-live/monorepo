require("reflect-metadata");
const assert = require("node:assert/strict");
const { createHash, randomBytes, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { test } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const WebSocket = require("ws");

async function waitFor(read, accept, label, timeout = 8000) {
  const deadline = performance.now() + timeout;
  do {
    const value = await read();
    if (accept(value)) return value;
    await delay(25);
  } while (performance.now() < deadline);
  assert.fail(`Timed out waiting for ${label}`);
}

test("release scenarios against PostgreSQL and the live HTTP/WS API", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
  timeout: 45_000,
}, async (t) => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  process.env.OPENROUTER_API_KEY = "release-qa-proxy-stub";
  process.env.OPENROUTER_BASE_URL = "http://127.0.0.1:1/v1";
  process.env.AUDIO_BACKEND = "openrouter";
  process.env.OPENROUTER_EMBEDDING_DIMENSIONS = "3";
  process.env.GOOGLE_TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");

  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { AuthService } = require("../dist/auth/auth.service");
  const { DatabaseService } = require("../dist/database/database.service");
  const { CALENDAR_READ_SCOPE } = require("../dist/google/google-provider.service");
  const { GoogleTokenCipher } = require("../dist/google/google-token-cipher");
  const { OpenRouterService } = require("../dist/llm/openrouter.service");
  const { MaterialEmbeddingsService } = require("../dist/meetings/material-embeddings.service");
  const { PersonMemoryService } = require("../dist/meetings/person-memory.service");
  const { reportPrompt } = require("../dist/meetings/meeting-report-content");
  const { RealtimeGateway } = require("../dist/realtime/realtime.gateway");
  const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  const db = app.get(DatabaseService);
  const auth = app.get(AuthService);
  const model = app.get(OpenRouterService);
  const sockets = new Set();
  const accounts = [];
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    try { await db.appUser.deleteMany({ where: { id: { in: accounts } } }); }
    finally { await app.close(); }
  });

  model.complete = async function* (input, options) {
    const data = options.systemPrompt === reportPrompt
      ? {
          summary: "Согласовали черновик договора.",
          commitments: [{ who: "Юрист", what: "Проверить условия договора", due_date: null, event_ids: [JSON.parse(input).transcript[0].event_id] }],
          disputed_points: [], goal_statuses: [], follow_up_draft: "",
        }
      : { hint: { type: "question", text: "Кто проверит условия?", goal_id: null, source_ids: [] } };
    yield { event: "token", data: { text: JSON.stringify(data) } };
  };
  app.get(MaterialEmbeddingsService).embed = async (input) => input.map(() => [1, 0, 0]);

  await app.listen(0, "127.0.0.1");
  app.get(RealtimeGateway).attach(app.getHttpServer());
  const base = await app.getUrl();

  async function account() {
    const result = await auth.authenticateIdentity({ provider: "telegram", subject: randomUUID(), name: "Release QA" });
    accounts.push(result.user.id);
    return result;
  }

  async function api(method, path, expected, token, body) {
    const response = await fetch(base + path, {
      method,
      headers: {
        ...(token && { Authorization: `Bearer ${token}` }),
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, expected, `${method} ${path}`);
    if (expected === 204) return;
    return response.json();
  }

  async function live(path, token, sessionId) {
    const socket = new WebSocket(base.replace(/^http/, "ws") + path);
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    const events = [];
    socket.on("message", (message) => events.push(JSON.parse(message)));
    await once(socket, "open", { signal: AbortSignal.timeout(4000) });
    const send = (payload) => socket.send(JSON.stringify(payload));
    const event = (type, timeout) => waitFor(
      () => events.find((item) => item.type === type), Boolean, type, timeout,
    );
    send({ type: "session.start", access_token: token, session_id: sessionId, after_event_id: 0 });
    const ready = await event("session.ready");
    const resumed = await event("session.resumed");
    assert.equal(resumed.session_id, sessionId);
    return { socket, events, send, event, ready };
  }

  function createMeeting(token, extra = {}) {
    return api("POST", "/api/meetings", 201, token, {
      title: "Согласование договора", goals: ["Подтвердить условия"], ...extra,
    });
  }

  await t.test("a revoked idle device disconnects and the owner replays the same meeting", async () => {
    const owner = await account();
    const other = await account();
    const token = owner.access_token;
    const pairing = await api("POST", "/api/devices/pairing-codes", 201, undefined, { name: "QA device" });
    const joined = await api("POST", "/api/devices/pair", 201, token, { code: pairing.code });
    const device = await api("POST", "/api/devices/pairing-status", 201, undefined, { poll_token: pairing.poll_token });
    const meeting = await createMeeting(token);
    const path = `/api/meetings/${meeting.id}`;
    const session = await api("POST", `${path}/live-sessions`, 201, token);
    const connection = await live(`${path}/live`, device.device_token, session.session_id);
    connection.send({ type: "input.text", request_id: "before_revoke", text: "Кто проверит договор?" });
    const response = await connection.event("response");
    assert.equal(response.request_id, "before_revoke");
    assert.ok(response.event_id > 0);

    await api("DELETE", `/api/devices/${joined.device_id}`, 404, other.access_token);
    const disconnected = once(connection.socket, "close", { signal: AbortSignal.timeout(15_500) });
    await api("DELETE", `/api/devices/${joined.device_id}`, 200, token);
    const [code] = await disconnected;
    assert.equal(code, 1008);
    assert.equal((await connection.event("error")).code, "session_revoked");
    await api("GET", path, 401, device.device_token);

    const resumed = await live(`${path}/live`, token, session.session_id);
    assert.notEqual(resumed.ready.connection_id, connection.ready.connection_id);
    assert.equal((await resumed.event("response")).event_id, response.event_id);
    resumed.send({ type: "session.close" });
    await resumed.event("session.closed");
    resumed.socket.close();
  });

  await t.test("a draft uses only the selected person's confirmed history and is saved explicitly", async () => {
    const owner = await account();
    const other = await account();
    const token = owner.access_token;
    const person = await api("POST", "/api/people", 201, token, { name: "Юрист" });
    const different = await api("POST", "/api/people", 201, token, { name: "Бухгалтер" });
    const meeting = await createMeeting(token, { person_ids: [person.id], retain_transcript: false });
    const path = `/api/meetings/${meeting.id}`;
    const session = await api("POST", `${path}/live-sessions`, 201, token);
    const connection = await live(`${path}/live`, token, session.session_id);
    connection.send({ type: "input.text", request_id: "commitment", text: "Юрист проверит условия договора." });
    const response = await connection.event("response");
    assert.equal(response.transcript, "Юрист проверит условия договора.");
    await api("POST", `${path}/end`, 202, token);
    const report = await waitFor(() => api("GET", `${path}/report`, 200, token),
      (value) => value.report_status === "ready", "report");
    const replay = await api("GET", `${path}/live-sessions/${session.session_id}/events`, 200, token);
    const redacted = replay.find(({ event_id }) => event_id === response.event_id);
    assert.ok(redacted.redacted);
    assert.ok(!Object.hasOwn(redacted, "transcript"));
    connection.socket.close();

    const draftPath = `${path}/next-meeting-draft`;
    const before = await api("POST", draftPath, 200, token, { calendar: {} });
    assert.equal(before.calendar.status, "not_connected");
    assert.deepEqual(before.history, { reports: [], open_commitments: [] });
    await api("PATCH", `${path}/report`, 200, token, { confirm: true });
    const current = await api("POST", draftPath, 200, token, {});
    assert.deepEqual(current.draft.person_ids, [person.id]);
    assert.match(current.draft.goals[0], /Проверить условия договора/);
    assert.equal(current.history.reports[0].report_id, report.report_id);
    const [commitment] = current.history.open_commitments;
    assert.equal(commitment.what, "Проверить условия договора");
    assert.equal((await api("GET", "/api/meetings", 200, token)).length, 1);
    await api("POST", draftPath, 404, other.access_token, {});
    const created = await api("POST", "/api/meetings", 201, token, current.draft);
    assert.notEqual(created.id, meeting.id);
    assert.equal((await api("GET", "/api/meetings", 200, token)).length, 2);

    const memory = app.get(PersonMemoryService);
    const search = (uid, pid) => memory.search(uid, pid, "Условия договора", AbortSignal.timeout(3000));
    const ownerId = owner.user.id;
    const hits = await waitFor(() => search(ownerId, person.id), (value) => value.length === 2, "confirmed history");
    assert.deepEqual(hits.map(({ kind }) => kind).sort(), ["commitment", "report"]);
    assert.deepEqual((await search(ownerId, [person.id, different.id])).map(hit => hit.person_name), [person.name, person.name]);
    assert.deepEqual(await search(ownerId, different.id), []);
    assert.deepEqual(await search(other.user.id, person.id), []);
    await api("PATCH", `/api/commitments/${commitment.id}`, 200, token, { status: "done" });
    assert.deepEqual((await search(ownerId, person.id)).map(({ kind }) => kind), ["report"]);

    const failureName = `qa_delete_${randomUUID().replaceAll("-", "")}`;
    await db.$executeRawUnsafe(`CREATE FUNCTION ${failureName}() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'fixture cascade failure'; END; $$`);
    try {
      await db.$executeRawUnsafe(`CREATE TRIGGER ${failureName} AFTER DELETE ON meetings FOR EACH ROW
        WHEN (OLD.id = '${meeting.id}'::uuid) EXECUTE FUNCTION ${failureName}()`);
      await api("DELETE", "/api/me", 500, token);
      await api("GET", "/api/me", 200, token);
      assert.equal(await db.meeting.count({ where: { userId: ownerId } }), 2);
      assert.equal(await db.meetingReport.count({ where: { id: report.report_id } }), 1);
      assert.equal(await db.assistantSession.count({ where: { id: session.session_id } }), 1);
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${failureName} ON meetings`);
      await db.$executeRawUnsafe(`DROP FUNCTION ${failureName}()`);
    }
    await api("DELETE", "/api/me", 204, token);
    await api("DELETE", "/api/me", 401, token);
    assert.equal(await db.meeting.count({ where: { userId: ownerId } }), 0);
    assert.equal(await db.meetingReport.count({ where: { id: report.report_id } }), 0);
    assert.equal(await db.assistantSession.count({ where: { id: session.session_id } }), 0);
    assert.equal(await db.personMemoryVector.count({ where: { personId: person.id } }), 0);
    await api("GET", "/api/me", 200, other.access_token);
  });

  await t.test("logout and expiration apply to individual bearer sessions", async () => {
    const owner = await account();
    const expired = await auth.issueSessionForUser(owner.user.id);
    const active = await auth.issueSessionForUser(owner.user.id);
    await db.appSession.update({
      where: { tokenHash: createHash("sha256").update(expired.access_token).digest("hex") },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await api("GET", "/api/me", 401, expired.access_token);
    await api("POST", "/api/auth/logout", 200, owner.access_token);
    await api("GET", "/api/me", 401, owner.access_token);
    await api("GET", "/api/me", 200, active.access_token);
  });

  await t.test("Calendar refresh and pagination preserve account scope and report provider failures", async (t) => {
    const owner = await account();
    const other = await account();
    const token = owner.access_token;
    const path = "/api/integrations/google-calendar/events";
    const apiFetch = globalThis.fetch;
    const refreshToken = "calendar-fixture-refresh";
    const accessToken = "calendar-fixture-access";
    process.env.GOOGLE_CLIENT_ID = "calendar-fixture-client";
    process.env.GOOGLE_CLIENT_SECRET = "calendar-fixture-secret";
    process.env.GOOGLE_REDIRECT_URI = `${base}/api/auth/google/callback`;

    let expired = false;
    let failCalendar = false;
    let refreshes = 0;
    t.mock.method(globalThis, "fetch", async (input, options) => {
      const url = new URL(input);
      if (url.hostname === "oauth2.googleapis.com") {
        assert.equal(url.pathname, "/token");
        assert.equal(options.body.get("grant_type"), "refresh_token");
        assert.equal(options.body.get("refresh_token"), refreshToken);
        refreshes++;
        if (expired) return Response.json({ error: "invalid_grant" }, { status: 400 });
        return Response.json({ access_token: accessToken, scope: CALENDAR_READ_SCOPE });
      }
      if (url.hostname === "www.googleapis.com") {
        assert.equal(url.pathname, "/calendar/v3/calendars/primary/events");
        assert.equal(options.headers.Authorization, `Bearer ${accessToken}`);
        assert.equal(url.searchParams.get("singleEvents"), "true");
        assert.equal(url.searchParams.get("showDeleted"), "false");
        if (failCalendar) return new Response(null, { status: 503 });
        if (url.searchParams.has("pageToken")) {
          assert.equal(url.searchParams.get("pageToken"), "page-2");
          assert.equal(url.searchParams.get("timeMin"), "2026-01-01T00:00:00.000Z");
          assert.equal(url.searchParams.get("timeMax"), "2026-01-08T00:00:00.000Z");
          return Response.json({ items: [{
            id: "all-day", status: "tentative", start: { date: "2026-01-02" }, end: { date: "2026-01-03" },
          }] });
        }
        return Response.json({ timeZone: "Europe/Moscow", nextPageToken: "page-2", items: [
          { id: "call", status: "confirmed", start: { dateTime: "2026-01-01T15:00:00+03:00" }, end: { dateTime: "2026-01-01T16:00:00+03:00" } },
          { id: "canceled-call", status: "cancelled" },
        ] });
      }
      return apiFetch(input, options);
    });
    await db.googleConnection.create({ data: {
      userId: owner.user.id, googleSub: "calendar-fixture-subject", scopes: [CALENDAR_READ_SCOPE],
      refreshToken: new GoogleTokenCipher().encrypt(refreshToken),
    } });
    assert.equal((await api("GET", path, 200, other.access_token)).status, "not_connected");
    assert.equal(refreshes, 0);
    const params = new URLSearchParams({ time_min: "2026-01-01T00:00:00Z", time_max: "2026-01-08T00:00:00Z" });
    const first = await api("GET", `${path}?${params}`, 200, token);
    assert.equal(first.status, "ready");
    assert.deepEqual(first.events.map(({ id, start }) => [id, start]), [["call", "2026-01-01T12:00:00.000Z"]]);
    assert.equal(first.next_page_token, "page-2");
    params.set("page_token", first.next_page_token);
    const second = await api("GET", `${path}?${params}`, 200, token);
    assert.deepEqual(second.events.map(({ id, start, end, all_day }) => [id, start, end, all_day]), [
      ["all-day", "2026-01-02", "2026-01-03", true],
    ]);
    assert.equal(second.next_page_token, null);
    failCalendar = true;
    assert.equal((await api("GET", path, 200, token)).status, "unavailable");
    expired = true;
    assert.equal((await api("GET", path, 200, token)).status, "reauthorization_required");
    assert.equal(refreshes, 4);
    await api("DELETE", "/api/integrations/google-calendar", 200, token);
    assert.equal((await api("GET", path, 200, token)).status, "not_connected");
  });
});
