import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { BadRequestException, ConflictException, ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { AuthService } from "../src/auth/auth.service";
import { DatabaseService } from "../src/database/database.service";
import { GoogleCalendarService } from "../src/google/google-calendar.service";
import { GoogleCalendarPublishService } from "../src/google/google-calendar-publish.service";
import { GoogleOAuthService } from "../src/google/google-oauth.service";
import { CALENDAR_READ_SCOPE, CALENDAR_WRITE_SCOPE, GoogleProviderService } from "../src/google/google-provider.service";

test("separate Google write consent, recovery after an uncertain insert, reverse selection and reconnect", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async t => {
  const env = { GOOGLE_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 12).toString("base64"), GOOGLE_CLIENT_ID: "test",
    GOOGLE_CLIENT_SECRET: "test", GOOGLE_REDIRECT_URI: "https://app.example.test/api/auth/google/callback" };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const db = new DatabaseService({ datasourceUrl: process.env.MCP_TEST_DATABASE_URL });
  const auth = new AuthService(db), provider = new GoogleProviderService(), oauth = new GoogleOAuthService(db, auth, provider);
  const service = new GoogleCalendarPublishService(db, provider), reader = new GoogleCalendarService(db, provider);
  const subject = randomUUID(), meetingId = randomUUID();
  const linked = await auth.authenticateIdentity({ provider: "telegram", subject: randomUUID(), name: "Calendar owner" });
  const user = linked.user.id, bearer = "Bearer " + linked.access_token, principal = await auth.resolve(bearer);
  t.after(async () => { await db.appUser.deleteMany({ where: { id: user } }); await db.$disconnect(); });
  let grant = CALENDAR_READ_SCOPE;
  provider.exchange = async () => ({ identity: { subject, provider: "google", name: "Calendar" }, scopes: [grant], refreshToken: "refresh" });
  async function consent(purpose: "calendar" | "calendar_write") {
    const flow = await oauth.start(purpose, principal);
    const url = new URL(flow.authorization_url);
    const requested = url.searchParams.get("scope")!.split(" ");
    assert.deepEqual(requested.filter(scope => scope.includes("calendar")), [purpose === "calendar" ? CALENDAR_READ_SCOPE : CALENDAR_WRITE_SCOPE]);
    await oauth.callback(url.searchParams.get("state")!, "fixture", undefined, flow.browserSecret);
    return (await oauth.result(flow.poll_token, bearer, flow.browserSecret)).status;
  }
  const when = new Date("2026-12-17T09:30:00Z");
  await db.meeting.create({ data: { id: meetingId, userId: user, title: "Переговоры", type: "negotiation", scheduledAt: when, goals: ["Цель"] } });
  const body = { confirmed: true, duration_minutes: 45 };
  const publish = () => service.publish(user, meetingId, body);
  const remote = new Map<string, Record<string, unknown>>();
  let inserts = 0, mode: "normal" | "lost" | "revoked" | "change-account" = "normal", invisible = false;
  const calls: string[] = [];
  const previousFetch = global.fetch;
  // All network, including token requests and redirects, is replaced for the whole scenario.
  global.fetch = async (input, options) => {
    const url = new URL(String(input));
    calls.push(url.pathname);
    assert.equal(options?.redirect, "error");
    if (url.hostname === "oauth2.googleapis.com") {
      if (mode === "revoked") return Response.json({ error: "invalid_grant" }, { status: 400 });
      if (mode === "change-account") {
        await db.googleConnection.update({ where: { userId: user }, data: { googleSub: "other-connected-account" } });
      }
      return Response.json({ access_token: "fake-access", scope: grant });
    }
    assert.equal(url.origin, "https://www.googleapis.com");
    assert.equal(new Headers(options?.headers).get("Authorization"), "Bearer fake-access");
    if (options?.method === "POST") {
      assert.equal(url.pathname, "/calendar/v3/calendars/primary/events");
      assert.equal(url.searchParams.get("sendUpdates"), "none");
      assert.deepEqual(new Set(url.searchParams.get("fields")!.split(",")), new Set(["id","status","summary","start","end","extendedProperties/private"]));
      const event = JSON.parse(String(options.body));
      assert.deepEqual(Object.keys(event).sort(), ["id", "summary", "start", "end", "extendedProperties"].sort());
      assert.match(event.id, /^[a-v0-9]{5,1024}$/);
      assert.equal(event.summary, "Переговоры");
      assert.equal(event.start.dateTime, when.toISOString());
      assert.equal(event.end.dateTime, "2026-12-17T10:15:00.000Z");
      assert.deepEqual(event.extendedProperties.private, { voiceMeetingId: meetingId });
      inserts++;
      if (remote.has(event.id)) return Response.json({}, { status: 409 });
      remote.set(event.id, { ...event, status: "confirmed" });
      if (mode === "lost") { invisible = true; throw new Error("Response was lost"); }
      return Response.json(remote.get(event.id));
    }
    assert.ok(url.pathname.startsWith("/calendar/v3/calendars/primary/events/"));
    const id = url.pathname.split("/").at(-1)!;
    return remote.has(id) && !invisible ? Response.json(remote.get(id)) : Response.json({}, { status: 404 });
  };
  t.after(() => { global.fetch = previousFetch; });
  assert.equal(await consent("calendar"), "connected");
  assert.equal(await consent("calendar_write"), "error");
  await assert.rejects(publish(), ForbiddenException);
  await assert.rejects(service.publish(user, meetingId, { ...body, confirmed: false }), BadRequestException);
  assert.deepEqual(calls, []);
  grant = CALENDAR_WRITE_SCOPE;
  assert.equal(await consent("calendar_write"), "connected");
  await assert.rejects(service.publish(user, meetingId, { ...body, expected_title: "Старое название",
    expected_scheduled_at: when.toISOString() }), ConflictException);
  assert.deepEqual(calls, []);

  mode = "revoked";
  await assert.rejects(publish(), ForbiddenException);
  assert.equal(await db.calendarPublication.count({ where: { meetingId } }), 0);
  mode = "lost";
  await assert.rejects(publish(), ServiceUnavailableException);
  const reserved = await db.calendarPublication.findUniqueOrThrow({ where: { meetingId } });
  assert.equal(reserved.publishedAt, null);
  assert.equal(inserts, 1);
  mode = "normal"; invisible = false;
  const result = { event_id: reserved.eventId };
  assert.deepEqual(await Promise.all([publish(), publish()]), [result, result]);
  assert.equal(inserts, 1);
  assert.ok((await db.calendarPublication.findUniqueOrThrow({ where: { meetingId } })).publishedAt);
  assert.deepEqual(await reader.select(user, result), { meeting_id: meetingId });
  await assert.rejects(service.publish(user, meetingId, { ...body, duration_minutes: 90,
    expected_title: "Переговоры", expected_scheduled_at: when.toISOString() }), ConflictException);
  assert.equal(inserts, 1);

  const valid = remote.get(reserved.eventId)!;
  remote.set(reserved.eventId, { ...valid, extendedProperties: { private: { voiceMeetingId: randomUUID() } } });
  await assert.rejects(publish(), ConflictException);
  await assert.rejects(reader.select(user, result), ConflictException);
  remote.delete(reserved.eventId);
  await assert.rejects(publish(), ConflictException);
  assert.equal(inserts, 1);

  remote.set("nativeEvent", { ...valid, id: "nativeEvent", extendedProperties: {} });
  const selected = await reader.select(user, { event_id: "nativeEvent" });
  assert.deepEqual(await service.publish(user, selected.meeting_id, body), { event_id: "nativeEvent" });
  await assert.rejects(service.publish(user, selected.meeting_id, { ...body, duration_minutes: 55 }), ConflictException);
  await db.meeting.update({ where: { id: selected.meeting_id }, data: { title: "Исправленный заголовок" } });
  await assert.rejects(service.publish(user, selected.meeting_id, body), ConflictException);
  assert.equal(inserts, 1);
  mode = "change-account";
  await assert.rejects(publish(), ConflictException);
  mode = "normal";
  await assert.rejects(publish(), ConflictException);
  await assert.rejects(service.publish(user, selected.meeting_id, body), ConflictException);
  assert.equal(inserts, 1);
});
