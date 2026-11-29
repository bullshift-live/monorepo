import { expect, test, type Page } from "@playwright/test"
import type { ApiMeeting } from "../../src/features/meetings/mapping"

test.use({ locale: "en-US", timezoneId: "America/New_York" })

const workspaceToken = "mock-workspace-session"
const calendarToken = "mock-calendar-token"
const readScope = "https://www.googleapis.com/auth/calendar.events.readonly"
const meetLink = "https://meet.google.com/abc-defg-hij"
const title = "Quarterly design review"
const event = {
  id: "calendar-event",
  summary: title,
  start: { dateTime: "2099-01-12T02:30:00Z" },
  end: { dateTime: "2099-01-12T03:00:00Z" },
  hangoutLink: meetLink,
  attendeesOmitted: true,
  attendees: [
    { email: "owner@example.com", self: true },
    { email: "room@example.com", resource: true },
    { email: "alex@example.com", displayName: "Alex" },
    { email: "guest@example.com" },
    { email: "remove@example.com", displayName: "Remove Me" },
  ],
}

async function mockWorkspace(page: Page, failFirstSave = false) {
  const people = [{ id: "known-alex", name: "Alex", notes: "" }]
  const meetings: ApiMeeting[] = []
  const writes: string[] = []
  type Draft = Pick<ApiMeeting, "title" | "type" | "instructions" | "person_ids" | "scheduled_at"> & { goals: string[] }
  const submissions: Draft[] = []
  await page.addInitScript(value => sessionStorage.setItem("workspace.account.session", value), workspaceToken)
  await page.route("**/api/**", async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const method = request.method()
    if (method !== "GET") writes.push(method + " " + path)
    expect(request.headers().authorization).toBe("Bearer " + workspaceToken)
    if (path === "/api/me") return route.fulfill({ json: {
      id: "owner", email: "owner@example.com", name: "Owner",
      preferences: { language: "en", hint_frequency: "normal", hint_types: [], retain_transcript: false },
    } })
    if (path === "/api/integrations/telegram") return route.fulfill({ json: { status: "disconnected" } })
    if (path === "/api/knowledge") return route.fulfill({ json: { items: [] } })
    if (path === "/api/people") {
      if (method === "GET") return route.fulfill({ json: people })
      const contact = { id: "created-" + people.length, name: request.postDataJSON().name as string, notes: "" }
      people.push(contact)
      return route.fulfill({ json: contact })
    }
    if (path === "/api/meetings") {
      if (method === "GET") return route.fulfill({ json: meetings })
      const draft = request.postDataJSON() as Draft
      submissions.push(draft)
      if (failFirstSave && submissions.length === 1) return route.fulfill({ status: 503, json: { detail: "Try again" } })
      const meeting: ApiMeeting = { ...draft, id: "saved-meeting", status: "draft",
        goals: draft.goals.map((text, index) => ({ id: String(index), text, status: "open" })) }
      meetings.push(meeting)
      return route.fulfill({ json: meeting })
    }
    if (path === "/api/integrations/mcp/connections") return route.fulfill({ json: { connections: [] } })
    if (path === "/api/meetings/saved-meeting" && method === "GET") return route.fulfill({ json: meetings[0] })
    if (path.endsWith("/briefing")) return route.fulfill({ json: { status: "idle" } })
    if (path.endsWith("/materials")) return route.fulfill({ json: [] })
    return route.fulfill({ status: 404, json: { detail: "Unknown test endpoint" } })
  })
  return { writes, people, submissions }
}

async function openPicker(page: Page) {
  await page.route("https://accounts.google.com/gsi/client*", route => route.fulfill({
    contentType: "application/javascript",
    body: `window.google = { accounts: { oauth2: {
      initTokenClient(config) {
        return { requestAccessToken() {
          window.addEventListener("test-google-consent", event => {
            config.callback({ scope: config.scope, ...event.detail });
          }, { once: true });
          document.documentElement.dataset.calendarScope = config.scope;
        }};
      },
      hasGrantedAllScopes(token, ...scopes) { return scopes.every(scope => token.scope.split(" ").includes(scope)); }
    }}};`,
  }))
  await page.goto("/#/meetings")
  await page.getByRole("link", { name: "Import from Google" }).click()
  await expect(page.getByRole("heading", { name: "Import from Google" })).toBeVisible()
  if (await page.getByText("Google Calendar import is not configured.").isVisible()) {
    test.skip(!process.env.E2E_REQUIRE_CALENDAR, "Use make e2e-local or configure the public Calendar client ID")
    throw new Error("The isolated client is missing its test Calendar client ID")
  }
}

async function consent(page: Page, granted = true) {
  await page.getByRole("button", { name: "Connect Google Calendar" }).click()
  await expect(page.locator("html")).toHaveAttribute("data-calendar-scope", readScope)
  await expect(page.getByRole("button", { name: "Connect Google Calendar" })).toBeDisabled()
  await page.evaluate(detail => {
    delete document.documentElement.dataset.calendarScope
    window.dispatchEvent(new CustomEvent("test-google-consent", { detail }))
  }, granted ? { access_token: calendarToken, expires_in: 3600, token_type: "Bearer" } : { error: "access_denied" })
}

const calendarEndpoint = "https://www.googleapis.com/calendar/v3/calendars/primary/events*"

test("denied consent can be retried and an expired calendar token does not end the workspace session", async ({ page }) => {
  const { writes } = await mockWorkspace(page)
  let requests = 0
  await page.route(calendarEndpoint, route => {
    expect(route.request().headers().authorization).toBe("Bearer " + calendarToken)
    requests++
    return requests === 1 ? route.fulfill({ status: 401, json: { error: { code: 401 } } }) : route.fulfill({ json: { items: [] } })
  })
  await openPicker(page)
  await consent(page, false)
  await expect(page.getByRole("alert")).toContainText(/denied|declined|permission/i)
  expect(requests).toBe(0)
  await consent(page)
  await expect(page.getByRole("alert")).toContainText(/expir|reconnect/i)
  await consent(page)
  await expect(page.getByText(/no upcoming.*meet/i)).toBeVisible()
  expect(requests).toBe(2)
  expect(writes).toEqual([])
})

test("retrying a transient Calendar error reuses consent", async ({ page }) => {
  const { writes } = await mockWorkspace(page)
  let attempts = 0
  await page.route(calendarEndpoint, route => {
    attempts++
    return attempts === 1 ? route.fulfill({ status: 503, json: { error: { code: 503 } } }) : route.fulfill({ json: { items: [event] } })
  })
  await openPicker(page)
  await consent(page)
  await expect(page.getByRole("alert")).toContainText(/could not load/i)
  await page.getByRole("button", { name: "Retry", exact: true }).click()
  await expect(page.getByRole("button", { name: new RegExp(title) })).toBeVisible()
  expect(attempts).toBe(2)
  expect(writes).toEqual([])
})

test("cancelled import preview leaves contacts and meetings untouched", async ({ page }) => {
  const { writes } = await mockWorkspace(page)
  await page.route(calendarEndpoint, route => route.fulfill({ json: { items: [event] } }))
  await openPicker(page)
  await consent(page)
  await page.getByRole("button", { name: new RegExp(title) }).click()
  await expect(page.getByLabel("Title", { exact: true })).toHaveValue(title)
  await page.getByRole("link", { name: "Cancel", exact: true }).click()
  await expect(page).toHaveURL(/#\/meetings$/)
  expect(writes).toEqual([])
})

test("page through events, review invitees and retry a save without duplicating contacts", async ({ page }) => {
  const { writes, submissions, people } = await mockWorkspace(page, true)
  const cursors: (string | null)[] = []
  await page.route(calendarEndpoint, route => {
    const params = new URL(route.request().url()).searchParams
    const cursor = params.get("pageToken")
    cursors.push(cursor)
    expect(params.get("singleEvents")).toBe("true")
    return route.fulfill({ json: cursor === "next" ? { items: [event] } : {
      items: [{ ...event, id: "first", summary: "First event" }], nextPageToken: "next",
    } })
  })
  await openPicker(page)
  await consent(page)
  await expect(page.getByRole("button", { name: /First event/ })).toBeVisible()
  await page.getByRole("button", { name: "Load more" }).click()
  await page.getByRole("button", { name: new RegExp(title) }).click()
  expect(cursors).toEqual([null, "next"])
  await expect(page.getByLabel("Date", { exact: true })).toHaveValue("2099-01-11")
  await expect(page.getByLabel("Time", { exact: true })).toHaveValue("21:30")
  await expect(page.getByLabel("Context")).toHaveValue(new RegExp(meetLink))
  await expect(page.getByText(/Google omitted some attendee details/)).toBeVisible()
  await expect(page.getByLabel("Participant 1", { exact: true })).toHaveValue("Alex")
  await expect(page.getByLabel("Participant 2", { exact: true })).toHaveValue("guest@example.com")
  await expect(page.getByLabel("Participant 3", { exact: true })).toHaveValue("Remove Me")
  await expect(page.getByLabel("Participant 4", { exact: true })).toHaveCount(0)
  await page.getByRole("button", { name: "Remove participant 3" }).click()
  const choice = page.getByLabel("Choose contact for participant 1")
  await expect(choice).toHaveValue("")
  await choice.selectOption("known-alex")
  await page.getByLabel("Title", { exact: true }).fill(title + " edited")
  await page.getByLabel(/Goals, one to three/).fill("Confirm launch date")
  expect(writes).toEqual([])
  const save = page.getByRole("button", { name: "Save draft" })
  await save.click()
  await expect(page.getByRole("alert")).toBeVisible()
  await save.click()
  await expect(page.getByRole("heading", { name: title + " edited" })).toBeVisible()
  await expect(page).toHaveURL(/#\/meetings\/saved-meeting$/)
  expect(writes).toEqual(["POST /api/people", "POST /api/meetings", "POST /api/meetings"])
  expect(people.map(contact => contact.name)).toEqual(["Alex", "guest@example.com"])
  expect(submissions[1]).toEqual(submissions[0])
  expect(submissions[1]).toMatchObject({
    person_ids: ["known-alex", "created-1"], goals: ["Confirm launch date"],
    scheduled_at: "2099-01-12T02:30:00.000Z", instructions: expect.stringContaining(meetLink),
  })
})

test("oversized imported fields can be reviewed on mobile before any writes", async ({ page }) => {
  const { writes } = await mockWorkspace(page)
  const longText = "X".repeat(201)
  await page.setViewportSize({ width: 320, height: 720 })
  await page.route(calendarEndpoint, route => route.fulfill({ json: { items: [{
    ...event, summary: longText, attendees: [{ displayName: longText, email: "alice@example.com" }],
  }] } }))
  await openPicker(page)
  await consent(page)
  const select = page.getByRole("button", { name: new RegExp(longText) })
  await expect(select).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
  await select.click()
  await page.getByLabel(/Goals, one to three/).fill("Review")
  await page.getByRole("button", { name: "Save draft" }).click()
  await expect(page.getByRole("alert")).toContainText("200")
  await page.getByLabel("Title", { exact: true }).fill("Review")
  await page.getByRole("button", { name: "Save draft" }).click()
  await expect(page.getByRole("alert")).toContainText("200")
  expect(writes).toEqual([])
})

test("refresh discards the private Calendar preview without writing it to the workspace", async ({ page }) => {
  const { writes } = await mockWorkspace(page)
  await page.route(calendarEndpoint, route => route.fulfill({ json: { items: [event] } }))
  await openPicker(page)
  await consent(page)
  await page.getByRole("button", { name: new RegExp(title) }).click()
  await expect(page.getByLabel("Title", { exact: true })).toHaveValue(title)
  await page.reload()
  await expect(page.getByRole("link", { name: "Choose an event" })).toBeVisible()
  await expect(page.getByText("alex@example.com")).toHaveCount(0)
  expect(writes).toEqual([])
})

test("companion offers the browser import workflow without requesting Google authorization", async ({ page }) => {
  const { writes } = await mockWorkspace(page)
  let requests = 0
  await page.route("https://accounts.google.com/**", route => { requests++; return route.abort() })
  await page.goto("/?simulator=1#/meetings/import")
  await expect(page.getByText(/Open this workspace in your system browser/)).toBeVisible()
  await expect(page.getByRole("button", { name: "Connect Google Calendar" })).toHaveCount(0)
  expect(requests).toBe(0)
  expect(writes).toEqual([])
})
