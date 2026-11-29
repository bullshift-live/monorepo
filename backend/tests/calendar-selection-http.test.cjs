require("reflect-metadata");
const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const { test } = require("node:test");

test("selecting an event rechecks Google, links only confirmed CRM contacts and opens one local draft", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async (t) => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  process.env.GOOGLE_TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  process.env.GOOGLE_CLIENT_ID = "selection-test";
  process.env.GOOGLE_CLIENT_SECRET = "selection-test-secret";
  process.env.GOOGLE_REDIRECT_URI = "http://localhost/api/auth/google/callback";
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { AuthService } = require("../dist/auth/auth.service");
  const { DatabaseService } = require("../dist/database/database.service");
  const { GoogleTokenCipher } = require("../dist/google/google-token-cipher");
  const { CALENDAR_READ_SCOPE } = require("../dist/google/google-provider.service");
  const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  const db = app.get(DatabaseService);
  const users = [];
  try {
    await app.listen(0, "127.0.0.1");
    const url = await app.getUrl();
    async function login() {
      const user = await app.get(AuthService).authenticateIdentity({ provider: "telegram", subject: randomUUID(), name: "Calendar test" });
      users.push(user.user.id);
      return user;
    }
    const owner = await login();
    const other = await login();
    async function api(path, body, token = owner.access_token) {
      const response = await fetch(url + path, {
        method: body === undefined ? "GET" : "POST",
        headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(body !== undefined && { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    }
    const select = (event_id, participants, token) => api("/api/integrations/google/calendar/select", { event_id, participants }, token);
    const refresh = (event_id, expected_scheduled_at, token) => api("/api/integrations/google/calendar/select",
      { event_id, refresh_schedule: { expected_scheduled_at } }, token);
    const prefs = { time_zone: "Europe/Moscow", language: "en", hint_frequency: "on_demand", hint_types: ["question"], retain_transcript: false };
    await db.appUser.update({ where: { id: owner.user.id }, data: { preferences: prefs } });
    const connectCalendar = id => db.googleConnection.create({ data: {
      userId: id, googleSub: "sub-" + id, email: id + "@example.test", scopes: [CALENDAR_READ_SCOPE],
      refreshToken: new GoogleTokenCipher().encrypt(id),
    } });
    for (const id of users) await connectCalendar(id);
    const host = await db.person.create({ data: { id: randomUUID(), userId: owner.user.id, name: "Alex" } });
    const known = await db.person.create({ data: { id: randomUUID(), userId: owner.user.id, name: "Alex" } });
    const declined = await db.person.create({ data: { id: randomUUID(), userId: owner.user.id, name: "Declined" } });
    const foreign = await db.person.create({ data: { id: randomUUID(), userId: other.user.id, name: "Alex" } });
    const knownEmail = "known@example.test";
    const hostEmail = "host@example.test";
    const declinedEmail = "declined@example.test";
    await db.personIdentity.create({ data: { userId: owner.user.id, provider: "email", externalId: knownEmail, personId: known.id } });

    await db.personIdentity.create({ data: { userId: owner.user.id, provider: "email", externalId: declinedEmail, personId: declined.id } });
    const reads = [];
    let publishedMeetingId;
    let rescheduledEvent = {};
    const realFetch = globalThis.fetch;
    t.mock.method(globalThis, "fetch", async (input, opts) => {
      const target = new URL(input);
      if (target.hostname === "oauth2.googleapis.com") {
        return Response.json({ access_token: opts.body.get("refresh_token"), scope: CALENDAR_READ_SCOPE });
      }
      if (target.hostname !== "www.googleapis.com") return realFetch(input, opts);
      assert.match(target.searchParams.get("fields"), /attendees\(email,self,resource,responseStatus\)/);
      const account = opts.headers.Authorization.slice("Bearer ".length);
      assert.ok(users.includes(account));
      const base = "/calendar/v3/calendars/primary/events";
      assert.ok(target.pathname === base || target.pathname.startsWith(base + "/"));
      const id = target.pathname === base ? "recurring_20270109T103000Z" : target.pathname.slice(base.length + 1);
      const item = {
        id, summary: target.pathname === base ? "Title at list time" : "Current title",
        status: "confirmed", start: { dateTime: "2027-01-09T13:30:00+03:00" }, end: { dateTime: "2027-01-09T14:30:00+03:00" },
        organizer: { email: hostEmail.toUpperCase() },
        attendees: [
          { email: knownEmail }, { email: hostEmail }, { email: "unknown@example.test", displayName: "Alex" },
          { email: account + "@example.test" }, { email: "self-alias@example.test", self: true },
          { email: "room@example.test", resource: true }, { email: declinedEmail, responseStatus: "declined" },
        ],
      };
      if (target.pathname === base) return Response.json({ items: [item] });
      reads.push({ id, account });
      if (id === "published") return Response.json({ ...item, extendedProperties: { private: { voiceMeetingId: publishedMeetingId } } });
      if (id === "deleted") return new Response(null, { status: 410 });
      if (id === "rescheduled") return Response.json({ ...item, ...rescheduledEvent });
      if (id === "cancelled") return Response.json({ id, status: "cancelled" });
      if (id === "all-day") return Response.json({ ...item, summary: null, start: { date: "2027-01-09" }, end: { date: "2027-01-10" } });
      if (id === "revoked") await db.googleConnection.delete({ where: { userId: account } });
      return Response.json(item);
    });
    const result = await api("/api/integrations/google-calendar/events");
    assert.equal(result.status, 200);
    const event = result.body.events[0];
    assert.deepEqual(event.participants, [
      { email: hostEmail, person_id: null }, { email: knownEmail, person_id: known.id }, { email: "unknown@example.test", person_id: null },
    ]);
    assert.equal((await select(event.id, undefined, null)).status, 401);
    assert.equal((await select("other", [{ email: hostEmail, person_id: foreign.id }])).status, 404);
    for (const email of [declinedEmail, "outsider@example.test", "self-alias@example.test", "room@example.test", owner.user.id + "@example.test"]) {
      assert.equal((await select("other", [{ email, person_id: host.id }])).status, 400);
    }
    const mapping = [{ email: hostEmail.toUpperCase(), person_id: host.id }, { email: knownEmail, person_id: known.id }];
    const selected = await Promise.all([select(event.id, mapping), select(event.id, mapping)]);
    assert.deepEqual(selected[0], selected[1]);
    assert.equal(selected[0].status, 200);
    const meetingId = selected[0].body.meeting_id;
    const { body: meeting } = await api("/api/meetings/" + meetingId);
    assert.equal(meeting.title, "Current title");
    assert.equal(meeting.status, "draft");
    assert.equal(Date.parse(meeting.scheduled_at), Date.parse("2027-01-09T10:30:00Z"));
    assert.equal(meeting.language, "en");
    assert.equal(meeting.hint_frequency, "on_demand");
    assert.equal(meeting.retain_transcript, false);
    assert.deepEqual(meeting.person_ids, [host.id, known.id]);
    assert.deepEqual(meeting.hint_types, ["question"]);
    assert.ok(meeting.goals.length);
    assert.equal(await db.meeting.count({ where: { userId: owner.user.id } }), 1);
    assert.equal(await db.person.count({ where: { userId: owner.user.id } }), 3);
    await db.calendarPublication.create({ data: { userId: owner.user.id, googleSub: "sub-" + owner.user.id, meetingId, eventId: "published" } });
    assert.equal((await select("published")).status, 409);
    publishedMeetingId = meetingId;
    assert.deepEqual((await select("published")).body, { meeting_id: meetingId });
    assert.equal((await refresh("published", meeting.scheduled_at)).status, 409);
    const repeat = await api("/api/integrations/google-calendar/events");
    assert.equal(repeat.body.events[0].participants[0].person_id, host.id);
    const allDay = await select("all-day");
    const { body: day } = await api("/api/meetings/" + allDay.body.meeting_id);
    assert.equal(day.scheduled_at, null);
    assert.equal(day.title, "Meeting");
    assert.deepEqual(day.person_ids, [host.id, known.id]);
    const unassigned = await select("unassigned", []);
    assert.deepEqual((await api("/api/meetings/" + unassigned.body.meeting_id)).body.person_ids, []);
    assert.equal(await db.personIdentity.count({ where: { userId: owner.user.id } }), 3);
    for (const id of ["cancelled", "deleted"]) assert.equal((await select(id)).status, 404);
    const separate = await select(event.id, [], other.access_token);
    assert.equal(separate.status, 200);
    assert.notEqual(separate.body.meeting_id, meetingId);
    assert.deepEqual((await api("/api/meetings/" + separate.body.meeting_id, undefined, other.access_token)).body.person_ids, []);
    await t.test("refreshing the schedule uses the current Google time and preserves the owner's draft", async () => {
      const account = await login();
      const token = account.access_token;
      await connectCalendar(account.user.id);
      const contact = await db.person.create({ data: { id: randomUUID(), userId: account.user.id, name: "Participant" } });
      const eventId = "rescheduled";
      const refreshTime = expected => refresh(eventId, expected, token);
      assert.equal((await refreshTime(null)).status, 409);
      const selected = await select(eventId, [{ email: hostEmail, person_id: contact.id }], token);
      assert.equal(selected.status, 200);
      const id = selected.body.meeting_id;
      const getDraft = async () => (await api("/api/meetings/" + id, undefined, token)).body;
      await db.meeting.update({ where: { id }, data: {
        title: "Local agenda", instructions: "Review terms", updatedAt: new Date("2020-01-01T00:00:00Z"),
      } });
      const material = await db.meetingMaterial.create({ data: {
        id: randomUUID(), meetingId: id, title: "Terms", type: "note", status: "ready", content: "Payment in 14 days",
      } });
      const before = await getDraft();
      assert.deepEqual(before.person_ids, [contact.id]);
      const newTime = "2027-01-11T12:00:00.000Z";
      for (const invalid of [
        { start: { date: "2027-01-12" }, end: { date: "2027-01-11" } },
        { start: { date: "2027-01-11", dateTime: newTime }, end: { date: "2027-01-12" } },
        { start: { dateTime: newTime }, end: { date: "2027-01-12" } },
      ]) {
        rescheduledEvent = invalid;
        assert.equal((await refreshTime(before.scheduled_at)).status, 503);
        assert.equal((await getDraft()).scheduled_at, before.scheduled_at);
      }
      rescheduledEvent = { summary: "Remote agenda", attendees: [], organizer: {}, start: { dateTime: newTime },
        end: { dateTime: "2027-01-11T13:00:00Z" } };

      assert.deepEqual(await select(eventId, undefined, token), selected);
      assert.equal((await getDraft()).scheduled_at, before.scheduled_at);
      assert.equal((await refresh(eventId, before.scheduled_at, other.access_token)).status, 409);
      for (const body of [
        { refresh_schedule: { expected_scheduled_at: before.scheduled_at }, participants: [] },
        { refresh_schedule: {} }, { refresh_schedule: { expected_scheduled_at: "2027-01-09T10:30:00" } },
      ]) assert.equal((await api("/api/integrations/google/calendar/select", { event_id: eventId, ...body }, token)).status, 400);
      assert.equal((await refreshTime(null)).status, 409);
      assert.equal((await getDraft()).scheduled_at, before.scheduled_at);
      const results = await Promise.all([refreshTime("2027-01-09T13:30:00+03:00"), refreshTime(before.scheduled_at)]);
      assert.deepEqual(results, [selected, selected]);
      const after = await getDraft();
      assert.ok(Date.parse(after.updated_at) > Date.parse(before.updated_at));
      assert.deepEqual(after, { ...before, calendar_scheduled_at: newTime, scheduled_at: newTime, updated_at: after.updated_at });
      assert.deepEqual(await refreshTime(before.scheduled_at), selected);
      assert.deepEqual(await getDraft(), after);
      assert.equal((await db.meetingMaterial.findUniqueOrThrow({ where: { id: material.id } })).content, material.content);

      rescheduledEvent = { start: { date: "2027-01-12" }, end: { date: "2027-01-13" } };
      assert.deepEqual(await refreshTime(newTime), selected);
      assert.equal((await getDraft()).scheduled_at, null);
      rescheduledEvent = { status: "cancelled" };
      assert.equal((await refreshTime(null)).status, 404);
      rescheduledEvent = {};
      assert.deepEqual(await refreshTime(null), selected);
      assert.equal((await getDraft()).scheduled_at, before.scheduled_at);
      rescheduledEvent = { start: { dateTime: newTime }, end: { dateTime: "2027-01-11T13:00:00Z" } };
      const session = await db.assistantSession.create({ data: { id: randomUUID(), userId: account.user.id, meetingId: id } });
      assert.equal((await refreshTime(before.scheduled_at)).status, 409);
      await db.assistantSession.update({ where: { id: session.id }, data: { status: "closed" } });
      await db.meeting.update({ where: { id }, data: { status: "ended" } });
      assert.equal((await refreshTime(before.scheduled_at)).status, 409);
      assert.equal((await getDraft()).scheduled_at, before.scheduled_at);
      assert.equal(await db.meeting.count({ where: { userId: account.user.id } }), 1);
    });
    await t.test("changing a participant invalidates a Calendar briefing even without Telegram materials", async () => {
      const account = await login();
      const token = account.access_token;
      await connectCalendar(account.user.id);
      const person = async name => db.person.create({data:{id:randomUUID(),userId:account.user.id,name}});
      const first = await person("First"), second = await person("Second");
      const assign = (eventId, p) => select(eventId,[{email:hostEmail,person_id:p.id}],token);
      const { body: { meeting_id: id } } = await assign("scope-one",first);
      const putBriefing = p => db.meetingBriefing.create({data:{id:randomUUID(),meetingId:id,status:"ready",
        payload:{},calendarScope:{people:[p.id],telegram:[]}}});
      const status = async () => (await api("/api/meetings/" + id + "/briefing",undefined,token)).body.status;
      const updatePeople = ids => fetch(url + "/api/meetings/" + id, {method:"PATCH",
        headers:{Authorization:"Bearer " + token,"Content-Type":"application/json"},body:JSON.stringify({person_ids:ids})});
      await putBriefing(first);
      assert.equal((await assign("scope-two",second)).status,200);
      assert.equal(await status(),"not_started");
      await putBriefing(first);
      assert.equal((await updatePeople([second.id])).status,200);
      assert.equal(await status(),"not_started");
      await putBriefing(second);
      assert.equal((await fetch(url + "/api/people/" + second.id, {method:"DELETE",headers:{Authorization:"Bearer " + token}})).status,200);
      assert.equal(await status(),"not_started");
    });
    assert.equal((await select("revoked")).status, 409);
    assert.equal((await select(event.id)).status, 409);
    assert.equal(await db.meeting.count({ where: { userId: owner.user.id } }), 3);
    assert.equal(reads.filter(({ id, account }) => id === event.id && account === owner.user.id).length, 2);
  } finally {
    try { await db.appUser.deleteMany({ where: { id: { in: users } } }); }
    finally { await app.close(); }
  }
});
