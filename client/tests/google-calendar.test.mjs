import assert from "node:assert/strict"
import test from "node:test"
import { listCalendarEvents, CalendarAccessExpired } from "../src/features/google-calendar/calendar.ts"
import { prepareCalendarAuth, authorizeCalendar } from "../src/features/google-calendar/authorization.ts"

const scope = "https://www.googleapis.com/auth/calendar.events.readonly"
const signal = new AbortController().signal
const event = { id: "instance", summary: "Review", start: { dateTime: "2099-01-01T00:30:00+03:00" }, hangoutLink: "https://meet.google.com/abc-defg-hij" }

test("requests upcoming primary calendar occurrences and preserves query across empty pages", async t => {
  const urls = []
  t.mock.method(globalThis, "fetch", async (url, init) => {
    urls.push(new URL(url))
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer calendar-token")
    assert.equal(init.signal, signal)
    return Response.json(urls.length === 1 ? { items: [], nextPageToken: "google/cursor+" } : { items: [event] })
  })
  const first = await listCalendarEvents("calendar-token", undefined, signal)
  assert.deepEqual(first.events, [])
  assert.ok(first.nextPageToken)
  const second = await listCalendarEvents("calendar-token", first.nextPageToken, signal)
  assert.equal(second.events[0].id, event.id)
  assert.equal(second.nextPageToken, undefined)
  assert.equal(urls[0].origin + urls[0].pathname, "https://www.googleapis.com/calendar/v3/calendars/primary/events")
  assert.equal(urls[0].searchParams.get("singleEvents"), "true")
  assert.equal(urls[0].searchParams.get("orderBy"), "startTime")
  assert.ok(Date.parse(urls[0].searchParams.get("timeMin")))
  assert.equal(urls[1].searchParams.get("pageToken"), "google/cursor+")
  urls[1].searchParams.delete("pageToken")
  assert.equal(urls[0].href, urls[1].href)
})

test("maps Meet video entries, filters ineligible events and preserves distinct guests", async t => {
  const guests = [
    { displayName: "Sam", email: "sam@example.org" }, { displayName: "Sam", email: "second@example.org" },
    { email: "third@example.org" }, { email: "SAM@example.org" }, { email: "me@example.org", self: true },
    { email: "room@example.org", resource: true }, {},
  ]
  t.mock.method(globalThis, "fetch", async () => Response.json({ items: [
    { ...event, summary: undefined, attendeesOmitted: true, attendees: guests, hangoutLink: undefined,
      conferenceData: { entryPoints: [{ entryPointType: "video", uri: event.hangoutLink }] } },
    { ...event, status: "cancelled" }, { ...event, start: { date: "2099-01-01" } },
    { ...event, hangoutLink: "https://meet.google.com.example.org/abc" },
    { ...event, start: { dateTime: "bad" } }, { ...event, id: "" },
    { ...event, start: { dateTime: "2000-01-01T00:00:00Z" } },
  ] }))
  const { events } = await listCalendarEvents("token", undefined, signal)
  assert.deepEqual(events, [{ id: event.id, title: "", start: "2098-12-31T21:30:00.000Z", meetUrl: event.hangoutLink, attendeesOmitted: true,
    attendees: [{ name: "Sam", email: "sam@example.org" }, { name: "Sam", email: "second@example.org" }, { name: "third@example.org", email: "third@example.org" }] }])
})

test("identifies expiration separately from retryable provider failures", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 401 }))
  await assert.rejects(listCalendarEvents("old", undefined, signal), CalendarAccessExpired)
  fetch.mock.mockImplementation(async () => new Response(null, { status: 503 }))
  await assert.rejects(listCalendarEvents("token", undefined, signal), /Could not load Google Calendar/)
})

test("requests only Calendar events on the user gesture and reports popup and consent outcomes", async t => {
  let response
  let requested = false
  globalThis.window = { google: { accounts: { oauth2: { initTokenClient(options) {
    assert.equal(options.scope, scope)
    assert.equal(options.client_id, "public-id")
    assert.equal(options.include_granted_scopes, false)
    return { requestAccessToken() { requested = true; response(options) } }
  } } } } }
  t.after(() => { delete globalThis.window })
  await prepareCalendarAuth(signal)
  response = options => options.callback({ access_token: "calendar-token", scope })
  const authorized = authorizeCalendar("public-id")
  assert.equal(requested, true)
  assert.equal(await authorized, "calendar-token")
  for (const [reply, error] of [
    [options => options.callback({ error: "access_denied" }), /denied/],
    [options => options.callback({ access_token: "other", scope: "profile" }), /denied/],
    [options => options.error_callback({ type: "popup_failed_to_open" }), /pop-ups/],
    [options => options.error_callback({ type: "popup_closed" }), /closed/],
  ]) {
    response = reply
    await assert.rejects(authorizeCalendar("public-id"), error)
  }
})

test("script loading can be cancelled, retried after a network failure, and completed", async t => {
  const scripts = []
  globalThis.window = {}
  globalThis.document = { createElement: () => ({ remove() { this.removed = true } }), head: { append(script) { scripts.push(script) } } }
  t.after(() => { delete globalThis.window; delete globalThis.document })
  const controller = new AbortController()
  const cancelled = prepareCalendarAuth(controller.signal)
  assert.equal(scripts[0].src, "https://accounts.google.com/gsi/client")
  controller.abort()
  await assert.rejects(cancelled, { name: "AbortError" })
  assert.equal(scripts[0].removed, true)
  const failed = prepareCalendarAuth(signal)
  scripts[1].onerror()
  await assert.rejects(failed, /Could not connect/)
  const ready = prepareCalendarAuth(signal)
  globalThis.window.google = { accounts: { oauth2: { initTokenClient() {} } } }
  scripts[2].onload()
  await ready
})

test("a silent authorization popup eventually releases the picker", async t => {
  globalThis.window = { google: { accounts: { oauth2: { initTokenClient: () => ({ requestAccessToken() {} }) } } } }
  t.after(() => { delete globalThis.window })
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const request = authorizeCalendar("public-id")
  t.mock.timers.tick(120_000)
  await assert.rejects(request, /timed out/)
})
