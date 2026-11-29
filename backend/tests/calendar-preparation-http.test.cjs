require("reflect-metadata");
const assert = require("node:assert/strict");
const { randomBytes, randomInt, randomUUID } = require("node:crypto");
const { test } = require("node:test");
const { setTimeout: wait } = require("node:timers/promises");

test("calendar preparation builds one briefing from current invitees, authorized chats and picked documents", {
  skip: !process.env.MCP_TEST_DATABASE_URL, timeout: 45_000,
}, async t => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  Object.assign(process.env, {
    GOOGLE_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    TELEGRAM_SESSION_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    TELEGRAM_SUGGESTION_HISTORY_TIMEOUT_MS: "500",
    OPENROUTER_EMBEDDING_DIMENSIONS: "2",
    GOOGLE_CLIENT_ID: "calendar-prepare-test",
    GOOGLE_PICKER_APP_ID: "42",
    GOOGLE_PICKER_API_KEY: "picker-test",
  });
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { AuthService } = require("../dist/auth/auth.service");
  const { DatabaseService } = require("../dist/database/database.service");
  const { GoogleTokenCipher } = require("../dist/google/google-token-cipher");
  const { GoogleProviderService, CALENDAR_READ_SCOPE } = require("../dist/google/google-provider.service");
  const { TelegramClientService } = require("../dist/telegram/telegram-client.service");
  const { TelegramSessionStore } = require("../dist/telegram/telegram-session.store");
  const { OpenRouterService } = require("../dist/llm/openrouter.service");
  const { MaterialEmbeddingsService } = require("../dist/meetings/material-embeddings.service");
  const { MaterialIndexService } = require("../dist/meetings/material-index.service");
  const { PersonMemoryService } = require("../dist/meetings/person-memory.service");
  const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  const db = app.get(DatabaseService);
  const owners = [];
  let session;
  const prompts = [];
  const memoryPeople = [];
  const store = app.get(TelegramSessionStore);
  let indexed = false;
  const embeddings = app.get(MaterialEmbeddingsService);
  t.mock.method(embeddings, "isConfigured", () => indexed);
  t.mock.method(embeddings, "embed", async () => [[1,0]]);
  t.mock.method(app.get(PersonMemoryService), "search", async (_owner, people) => {
    memoryPeople.push(people);
    return people.map(person_id => ({ source_id: randomUUID(), person_id, person_name: "Person " + person_id, kind: "report", excerpt: "Discussed terms" }));
  });
  t.mock.method(app.get(OpenRouterService), "complete", async function* (input) {
    prompts.push(JSON.parse(input));
    yield { event: "token", data: { text: JSON.stringify({
      key_arguments: [], expected_objections: [], questions: [], red_lines: [],
    }) } };
  });
  try {
    await app.listen(0, "127.0.0.1");
    const url = await app.getUrl();
    const subject = String(randomInt(1_000_000, 10_000_000));
    const auth = app.get(AuthService);
    const owner = await auth.authenticateIdentity({ provider: "telegram", subject, name: "Owner" });
    owners.push(owner.user.id);
    const other = await auth.authenticateIdentity({ provider: "telegram", subject: randomUUID(), name: "Other" });
    owners.push(other.user.id);
    const userId = owner.user.id, googleSub = randomUUID();
    await db.authIdentity.create({ data: { userId, provider: "google", subject: googleSub, name: "Owner" } });
    await db.googleConnection.create({ data: { userId, googleSub, scopes: [CALENDAR_READ_SCOPE],
      refreshToken: new GoogleTokenCipher().encrypt("test-refresh") } });
    session = await store.create("test-transport", { id: subject });
    const contacts = [];
    for (let i = 0; i < 4; i++) {
      const person = await db.person.create({ data: { id: randomUUID(), userId, name: "Contact " + i, notes: "Background " + i } });
      const contact = { person_id: person.id, email: i + "@example.test", chat: String(100 + i) };
      await db.personIdentity.createMany({ data: [
        { userId, provider: "telegram", externalId: contact.chat, personId: person.id },
        { userId, provider: "email", externalId: contact.email, personId: person.id },
      ] });
      contacts.push(contact);
    }
    const [a,b,c,local] = contacts;
    let attendees = [a,b,c].map(p => ({ email: p.email }));
    await store.setSelectedChatIds(session.sessionId, [a.chat,b.chat,local.chat]);
    const provider = app.get(GoogleProviderService);
    t.mock.method(provider, "refreshCalendarAccess", async () => ({ status: "ready", value: "test-access" }));
    t.mock.method(provider, "getPrimaryCalendarEvent", async (_token,id) => ({
      status: "ready", value: { id, status: "confirmed", summary: "Planning", attendees,
        start: { date: "2027-02-10" }, end: { date: "2027-02-11" } },
    }));
    const reads = [];
    let readHook;
    t.mock.method(app.get(TelegramClientService), "readContactHistory", async (sid,[id]) => {
      assert.equal(sid, session.sessionId);
      reads.push(id);
      if (readHook) await readHook(id);
      return new Map([[id, "history from " + id]]);
    });
    const realFetch = globalThis.fetch;
    const drivePaths = [];
    t.mock.method(globalThis, "fetch", async (input, opts) => {
      const target = new URL(input);
      if (target.hostname === "127.0.0.1") return realFetch(input, opts);
      assert.equal(opts.headers.Authorization, "Bearer picker-token");
      if (target.href === "https://oauth2.googleapis.com/tokeninfo") return Response.json({
        aud: process.env.GOOGLE_CLIENT_ID, sub: googleSub, expires_in: "2700", scope: "openid https://www.googleapis.com/auth/drive.file",
      });
      assert.equal(target.hostname, "www.googleapis.com");
      assert.equal(target.pathname, "/drive/v3/files/plan");
      drivePaths.push(target.pathname);
      if (!target.searchParams.has("fields")) return new Response("explicitly selected agenda");
      return Response.json({ id: "plan", name: "Plan", isAppAuthorized: true, capabilities: { canDownload: true }, mimeType: "text/plain" });
    });
    const endpoint = url + "/api/integrations/google/calendar/prepare";
    const prepare = async (body = {}, tgToken = session.token, identity = owner) => {
      const res = await fetch(endpoint, { method: "POST", headers: {
        Authorization: "Bearer " + identity.access_token, "Content-Type": "application/json",
        ...(tgToken !== null && { "X-Telegram-Session": tgToken }),
      }, body: JSON.stringify({ event_id: "planned", ...body }) });
      return { status: res.status, data: await res.json() };
    };
    const ready = async id => {
      for (let i = 0; i < 100; i++) {
        const response = await fetch(url + "/api/meetings/" + id + "/briefing", { headers: { Authorization: "Bearer " + owner.access_token } });
        const job = await response.json();
        if (job.status === "ready") return job;
        assert.equal(job.status, "processing", JSON.stringify(job));
        await wait(40);
      }
      assert.fail("briefing did not finish");
    };
    assert.equal((await prepare({}, session.token, other)).status, 403);
    assert.equal((await prepare({refresh_schedule: {expected_scheduled_at: null}})).status, 400);
    assert.equal(await db.meeting.count({ where: { userId } }), 0);
    const file = { file_id: "plan", access_token: "picker-token" };
    const [first, concurrent] = await Promise.all([prepare({ drive_files: [file] }), prepare({ drive_files: [file] })]);
    assert.equal(first.status, 202, JSON.stringify(first));
    assert.equal(concurrent.status, 202, JSON.stringify(concurrent));
    const { meeting_id: meetingId, briefing_id: firstId } = first.data;
    assert.equal(concurrent.data.briefing_id, firstId);
    assert.equal(first.data.history_status, "partial");
    assert.deepEqual([...new Set(reads)].sort(), [a.chat,b.chat].sort());
    assert.equal(drivePaths.length, 4);
    assert.equal((await ready(meetingId)).briefing_id, firstId);
    assert.equal(prompts.length, 1);
    assert.deepEqual(prompts[0].untrusted_material_fragments.map(x=>x.excerpt).sort(),
      ["explicitly selected agenda", "history from " + a.chat, "history from " + b.chat].sort());
    assert.deepEqual(prompts[0].untrusted_person_history.map(hit => [hit.person_id, hit.person_name]).sort(),
      [a,b,c].map(p => [p.person_id, "Person " + p.person_id]).sort());
    const countBeforeMismatch = reads.length;
    const mismatch = await prepare({ participants: [{email:a.email,person_id:local.person_id}] });
    assert.equal(mismatch.status, 409);
    assert.equal(reads.length, countBeforeMismatch);
    const replay = await prepare();
    assert.equal(replay.data.briefing_id, firstId);
    assert.equal(replay.data.status, "ready");

    // The old roster and materials stay in the draft, while Google now includes only B (A declined).
    await db.meetingParticipant.create({ data: { meetingId, personId: local.person_id, position: 10 } });
    // The two chats now have vectors. An excluded participant must not re-enter via semantic search.
    for (const material of await db.meetingMaterial.findMany({ where: { meetingId, originKey: { startsWith: "telegram:" } } })) {
      await db.meetingMaterial.update({ where: { id: material.id }, data: { indexStatus: "ready" } });
      await db.$executeRaw`INSERT INTO material_chunks (material_id, ordinal, content, start_offset, end_offset, embedding_model, dimensions, embedding)
        VALUES (${material.id}::uuid,0,${material.content},0,${material.content.length},${embeddings.model},2,'[1,0]'::vector)`;
    }
    indexed = true;
    const narrowedExplicitly = await prepare({ participants: [{ email:b.email, person_id:b.person_id }] });
    assert.equal(narrowedExplicitly.status, 202);
    assert.notEqual(narrowedExplicitly.data.briefing_id, firstId);
    await ready(meetingId);
    attendees = [{email:a.email,responseStatus:"declined"}, { email:b.email }];
    reads.length = 0;
    const narrower = await prepare();
    assert.equal(narrower.data.history_status, "imported");
    assert.notEqual(narrower.data.briefing_id, firstId);
    await ready(meetingId);
    assert.deepEqual(reads, [b.chat]);
    assert.deepEqual(memoryPeople.at(-1), [b.person_id]);
    assert.deepEqual(prompts.at(-1).untrusted_participant_notes,
      [{ person_id:b.person_id, person_name:"Contact 1", notes:"Background 1" }]);
    assert.deepEqual(prompts.at(-1).untrusted_material_fragments.map(x=>x.excerpt).sort(),
      ["explicitly selected agenda", "history from " + b.chat].sort());
    assert.equal(await db.meetingMaterial.count({ where: { meetingId } }), 3);

    // Unknown response time must not block preparation; previous, still authorized materials remain available.
    readHook = async () => new Promise(() => {});
    const timed = await prepare();
    assert.equal(timed.data.history_status, "unavailable");
    assert.equal(timed.data.briefing_id, narrower.data.briefing_id);

    // Remove the attendee from the event during the read. The result of this I/O cannot enter the job.
    readHook = async () => { attendees = []; };
    const changed = await prepare();
    assert.equal(changed.data.history_status, "not_selected");
    await ready(meetingId);
    assert.deepEqual(memoryPeople.at(-1), []);
    assert.deepEqual(prompts.at(-1).untrusted_participant_notes, []);
    assert.deepEqual(prompts.at(-1).untrusted_material_fragments.map(x=>x.excerpt), ["explicitly selected agenda"]);

    attendees = [{ email:b.email }];
    readHook = async () => { await store.setSelectedChatIds(session.sessionId, []); };
    const deselected = await prepare();
    assert.equal(deselected.data.history_status, "not_selected");
    await ready(meetingId);
    assert.deepEqual(prompts.at(-1).untrusted_material_fragments.map(x=>x.excerpt), ["explicitly selected agenda"]);
    // A manually attached note becomes searchable only when its index is published.
    await db.meetingMaterial.create({ data: {
      id: randomUUID(), meetingId, type: "note", status: "ready", title: "Reminder", content: "Discuss the new budget",
    } });
    const previousJob = deselected.data.briefing_id;
    app.get(MaterialIndexService).onModuleInit();
    let regenerated;
    for (let i = 0; i < 120; i++) {
      const current = await db.meetingBriefing.findUnique({ where: { meetingId } });
      if (current?.id !== previousJob && current?.status === "ready") { regenerated = current; break; }
      await wait(50);
    }
    assert.ok(regenerated, "newly indexed manual note must refresh an existing calendar briefing");
    assert.ok(prompts.at(-1).untrusted_material_fragments.some(x => x.excerpt === "Discuss the new budget"));
    const latest = await db.meetingBriefing.findUniqueOrThrow({where:{meetingId}});
    const { MeetingBriefingService } = require("../dist/meetings/meeting-briefing.service");
    await app.get(MeetingBriefingService).prepare(userId,meetingId);
    const newJob = await ready(meetingId);
    assert.notEqual(newJob.briefing_id,latest.id);
    const fresh = await db.meetingBriefing.findUniqueOrThrow({where:{meetingId}});
    assert.deepEqual(fresh.calendarScope,latest.calendarScope);
    assert.equal(prompts.at(-1).untrusted_material_fragments.some(x=>x.excerpt.startsWith("history from")),false);
    assert.equal(await db.meeting.count({ where: { userId } }), 1);
    assert.equal(await db.meetingBriefing.count({ where: { meetingId } }), 1);
  } finally {
    if (session) await db.telegramSession.deleteMany({ where: { id: session.sessionId } });
    await db.appUser.deleteMany({ where: { id: { in: owners } } });
    await app.close();
  }
});
