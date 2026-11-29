import { expect, test } from "@playwright/test"
import { mockWorkspace } from "./workspace-mock"

test("manage calendar live import independently of Google sign-in", async ({ page }) => {
  let enabled = false
  let connected = true
  await mockWorkspace(page, (path, route) => {
    if (path.endsWith("/google-calendar/live")) enabled = route.request().postDataJSON().enabled
    if (path.endsWith("/google-calendar") && route.request().method() === "DELETE") connected = false
    if (path.includes("/google-calendar")) return route.fulfill({ json: {
      configured: true, connected, email: "owner@example.com", live_enabled: enabled, sync_status: "ready",
    } })
  })
  await page.goto("/#/settings")
  await page.getByRole("link", { name: "Manage integrations", exact: true }).click()
  const calendar = page.getByRole("region", { name: "Google Calendar" })
  const details = calendar.getByRole("button", { name: /^Google Calendar/ })
  await details.click()
  const toggle = page.getByRole("switch", { name: "Automatically import calendar meetings" })
  await toggle.click()
  await expect(toggle).toBeChecked()
  await page.reload()
  await details.click()
  await expect(toggle).toBeChecked()
  await expect(page.getByText("owner@example.com", { exact: true })).toBeVisible()
  page.once("dialog", dialog => dialog.accept())
  await page.getByRole("button", { name: "Disconnect Calendar" }).click()
  await expect(page.getByRole("button", { name: "Connect Google Calendar" })).toBeVisible()
})

test("a linked calendar opens the server's existing draft from the companion", async ({ page }) => {
  let selected = false
  await mockWorkspace(page, (path, route) => {
    if (path.endsWith("/google-calendar/status")) return route.fulfill({ json: { connected: true } })
    if (path.endsWith("/google-calendar/events")) return route.fulfill({ json: { status: "ready", events: [
      { id: "event", title: "Roadmap", start: "2027-01-19T10:00:00Z" },
    ] } })
    if (path.endsWith("/calendar/select")) {
      expect(route.request().postDataJSON()).toEqual({ event_id: "event" })
      selected = true
      return route.fulfill({ json: { meeting_id: "existing" } })
    }
    if (path === "/api/meetings") return route.fulfill({ json: [{ id: "existing", title: "My local title", type: "negotiation",
      person_ids: [], goals: [], scheduled_at: null, status: "draft", instructions: "" }] })
  })
  await page.goto("/?simulator=1#/meetings/import")
  await page.getByRole("button", { name: /Roadmap/ }).click()
  await expect(page.getByLabel("Title", { exact: true })).toHaveValue("My local title")
  expect(selected).toBe(true)
})

test("restores the workspace in a new tab and signs out both tabs together", async ({ browser }) => {
  const context = await browser.newContext()
  try {
    await context.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname
      return route.fulfill({ json: path === "/api/me" ? { id: "owner", name: "Owner", preferences: {
        language: "en", hint_frequency: "normal", hint_types: [], retain_transcript: false,
      } } : [] })
    })
    const first = await context.newPage()
    await first.goto("/auth")
    await first.evaluate(() => sessionStorage.setItem("workspace.account.session", "workspace-fixture"))
    await first.reload()
    await expect(first.getByRole("link", { name: "Settings" })).toBeVisible()
    const second = await context.newPage()
    await second.goto("/#/settings")
    await expect(second.getByText("Owner", { exact: true })).toBeVisible()
    await second.getByRole("button", { name: "Sign out" }).click()
    await expect(first.getByRole("heading", { name: "Sign in", exact: true })).toBeVisible()
  } finally { await context.close() }
})

test("returns from Google consent to a connected calendar without replacing the workspace", async ({ page }) => {
  let connected = false
  await mockWorkspace(page, (path, route) => {
    if (path.endsWith("/google-calendar/status")) return route.fulfill({ json: {
      connected, configured: true, email: "calendar@example.com", live_enabled: false, sync_status: "idle",
    } })
    if (path.endsWith("/google-calendar/connect")) return route.fulfill({ json: {
      authorization_url: "https://accounts.google.com/test", poll_token: "one-use", poll_interval_ms: 100, expires_at: "2099-01-01",
    } })
    if (path.endsWith("/auth/google/result")) {
      expect(route.request().postDataJSON()).toEqual({ poll_token: "one-use" })
      connected = true
      return route.fulfill({ json: { status: "connected" } })
    }
  })
  await page.goto("/#/settings/integrations")
  await page.getByRole("button", { name: "Connect Google Calendar" }).click()
  await expect(page.getByRole("button", { name: "Disconnect Calendar" })).toBeVisible()
  await expect(page.getByText("calendar@example.com", { exact: true })).toBeVisible()
})

test("completes pending Google authorization after the integration page reloads", async ({ page }) => {
  let authorized = false
  let ready = false
  let finishRefresh!: () => void
  const refresh = new Promise<void>(resolve => { finishRefresh = resolve })
  await mockWorkspace(page, (path, route) => {
    if (path.endsWith("/google-calendar/status")) return (authorized ? refresh : Promise.resolve()).then(() =>
      route.fulfill({ json: { connected: authorized, configured: true } }))
    if (path.endsWith("/google-calendar/connect")) return route.fulfill({ json: {
      authorization_url: "https://accounts.google.com/test", poll_token: "resume", poll_interval_ms: 100, expires_at: "2099-01-01",
    } })
    if (path.endsWith("/auth/google/result")) {
      authorized = ready
      return route.fulfill({ json: { status: ready ? "connected" : "pending" } })
    }
  })
  await page.goto("/#/settings/integrations")
  await page.getByRole("button", { name: "Connect Google Calendar" }).click()
  await expect(page.getByRole("region", { name: "Google Calendar" }).getByRole("link", { name: "Open Google sign-in" })).toBeVisible()
  await page.reload()
  await expect(page.getByRole("region", { name: "Google Calendar" }).getByRole("link", { name: "Open Google sign-in" })).toBeVisible()
  const calendar = page.getByRole("region", { name: "Google Calendar" })
  await expect(calendar.getByRole("button", { name: "Waiting for authorization…" })).toBeDisabled()
  ready = true
  await expect(calendar.getByRole("button", { name: "Checking connection…" })).toBeDisabled()
  finishRefresh()
  await expect(page.getByRole("button", { name: "Disconnect Calendar" })).toBeVisible()
  expect(await page.evaluate(() => sessionStorage.getItem("workspace.google.pending.test"))).toBeNull()
})

for (const language of ["en", "ru"]) {
  test(`upcoming integrations are marked as soon without dead actions at phone width (${language})`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 780 })
    await page.addInitScript(lang => localStorage.setItem("workspace.interface-language", lang), language)
    await mockWorkspace(page, () => undefined)
    await page.goto("/#/settings/integrations")
    const catalog = page.getByRole("region", { name: language === "ru" ? "Скоро" : "Coming soon" })
    await expect(catalog.getByRole("listitem")).toHaveCount(17)
    await expect(catalog.getByText("Google Meet", { exact: true })).toBeVisible()
    await expect(catalog.getByText("Supermemory", { exact: true })).toBeVisible()
    await expect(catalog.getByRole("button")).toHaveCount(0)
    await expect(catalog.getByRole("listitem").getByText(language === "ru" ? "Скоро" : "Soon", { exact: true })).toHaveCount(17)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
  })
}

for (const [service, start, endpoint] of [
  ["Google Calendar", "Connect Google Calendar", "/api/integrations/google-calendar/connect"],
  ["Google Drive", "Link Google sign-in", "/api/auth/google/link"],
]) {
  test(`${service} owns the popup, reopen link and cancel action`, async ({ page, context }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await mockWorkspace(page, (path, route) => {
      if (path.endsWith("/google-calendar/status")) return route.fulfill({ json: { configured: true, connected: false } })
      if (path === endpoint) return route.fulfill({ json: {
        authorization_url: "https://accounts.google.com/test", poll_token: "pending",
        poll_interval_ms: 3000, expires_at: "2099-01-01",
      } })
      if (path.endsWith("/auth/google/result")) return route.fulfill({ json: { status: "pending" } })
    })
    await context.route("https://accounts.google.com/test", route => route.fulfill({ body: "Account chooser fixture" }))
    await page.goto("/#/settings/integrations")
    const row = page.getByRole("region", { name: service, exact: true })
    const opened = page.waitForEvent("popup")
    await row.getByRole("button", { name: start }).click()
    const popup = await opened
    await expect(popup).toHaveURL("https://accounts.google.com/test")
    await row.getByRole("link", { name: "Open Google sign-in" }).click()
    expect(context.pages()).toHaveLength(2)
    await popup.close()
    const reopened = page.waitForEvent("popup")
    await row.getByRole("link", { name: "Open Google sign-in" }).click()
    const replacement = await reopened
    await expect(replacement).toHaveURL("https://accounts.google.com/test")
    await row.getByRole("button", { name: "Cancel" }).click()
    await expect.poll(() => replacement.isClosed()).toBe(true)
    await expect(row.getByRole("button", { name: start })).toBeVisible()
  })
}

test("companion shows the browser handoff in the selected Calendar row", async ({ page }) => {
  await mockWorkspace(page, (path, route) => {
    if (path.endsWith("/google-calendar/status")) return route.fulfill({ json: { configured: true, connected: false } })
    if (path.endsWith("/browser-handoff")) return route.fulfill({ json: { code: "sample-code" } })
  })
  await page.goto("/?simulator=1#/settings/integrations")
  const calendar = page.getByRole("region", { name: "Google Calendar" })
  await calendar.getByRole("button", { name: "Connect in system browser" }).click()
  await expect(calendar.getByText("sample-code")).toBeVisible()
  await expect(calendar.getByRole("link", { name: "Open integrations in browser" })).toBeVisible()
})

test("calendar switch keeps a confirmed choice while status reloads and rolls back on failure", async ({ page }) => {
  let saved = false
  let releaseRead!: () => void
  const waitForRead = new Promise<void>(resolve => { releaseRead = resolve })
  let releaseSave!: () => void
  const waitForSave = new Promise<void>(resolve => { releaseSave = resolve })
  const status = (enabled: boolean) => ({ configured: true, connected: true, live_enabled: enabled, sync_status: "ready" })
  await mockWorkspace(page, (path, route) => {
    if (path.endsWith("/google-calendar/status"))
      return saved ? waitForRead.then(() => route.fulfill({ json: status(true) })) : route.fulfill({ json: status(false) })
    if (path.endsWith("/google-calendar/live")) {
      if (saved) return route.fulfill({ status: 503, json: { message: "Save failed" } })
      return waitForSave.then(() => { saved = true; return route.fulfill({ json: status(true) }) })
    }
  })
  await page.goto("/#/settings/integrations")
  await page.getByRole("button", { name: /^Google Calendar/ }).click()
  const toggle = page.getByRole("switch", { name: "Automatically import calendar meetings" })
  await toggle.click()
  try {
    await expect(toggle).toBeChecked()
    await expect(toggle).toBeDisabled()
  } finally { releaseSave() }
  try {
    await expect(toggle).toBeEnabled()
    await expect(toggle).toBeChecked()
    await toggle.click()
    await expect(page.getByRole("alert")).toBeVisible()
    await expect(toggle).toBeChecked()
  } finally { releaseRead() }
})

test.describe("touch authorization", () => {
  test.use({ hasTouch: true })
  for (const [service, start, endpoint] of [
    ["Google Calendar", "Connect Google Calendar", "/api/integrations/google-calendar/connect"],
    ["Google Drive", "Link Google sign-in", "/api/auth/google/link"],
    ["GBrain", "Start authorization", "/api/integrations/mcp/connections"],
  ]) {
    test(service + " returns to its integration in the same tab", async ({ page }) => {
      const brain = service === "GBrain"
      const state = "a".repeat(43)
      const consent = (brain ? "https://gbrain.io" : "https://accounts.google.com") + "/authorize?state=" + state
      let destination = ""
      let connected = false
      await mockWorkspace(page, (path, route) => {
        if (path === endpoint && route.request().method() === "POST") return route.fulfill({ json: {
          connection_id: "brain", authorization_url: consent, poll_token: "resume", poll_interval_ms: 100, expires_at: "2099-01-01",
        } })
        if (path === "/api/auth/oauth/return") {
          const body = route.request().postDataJSON()
          expect(body.provider).toBe(brain ? "gbrain" : "google")
          destination = body.url
          return route.fulfill({ status: 204 })
        }
        if (path.endsWith("/auth/google/result")) {
          connected = true
          return route.fulfill({ json: { status: "connected" } })
        }
        if (path.endsWith("/google-calendar/status")) return route.fulfill({ json: { configured: true, connected } })
        if (path === "/api/me" && connected) return route.fulfill({ json: {
          id: "test", name: "Test", identities: [{ provider: "google" }], preferences: { language: "en" },
        } })
        if (path.endsWith("/drive/config")) return route.fulfill({ json: { client_id: "drive" } })
        if (brain && path === endpoint) return route.fulfill({ json: { connections: connected ? [{
          id: "brain", name: "Wiki", status: "connected", server_url: "https://gbrain.io/mcp",
        }] : [] } })
      })
      await page.route(consent, route => route.fulfill({ body: "Consent" }))
      await page.goto("/#/settings/integrations")
      const settings = page.url()
      if (brain) {
        await page.getByRole("button", { name: "Add GBrain connection" }).click()
        await page.getByLabel("MCP endpoint").fill("https://gbrain.io/mcp")
      }
      await page.getByRole("button", { name: start }).click()
      await expect(page).toHaveURL(consent)
      expect(destination).toBe(settings)
      if (brain) connected = true
      await page.goto(destination)
      await expect(page.getByRole("region", { name: service }).getByText(service === "Google Drive" ? "Available" : "Connected", { exact: true })).toBeVisible()
    })
  }
})

test("connected calendar in companion offers account switching without a connect prompt", async ({ page }) => {
  await mockWorkspace(page, (path, route) => {
    if (path.endsWith("/google-calendar/status")) return route.fulfill({ json: {
      connected: true, configured: true, email: "test@example.org", sync_status: "ready", live_enabled: true,
    } })
  })
  await page.goto("/?simulator=1#/settings/integrations")
  const calendar = page.getByRole("region", { name: "Google Calendar" })
  await expect(calendar.getByRole("button", { name: "Use another Google account" })).toBeVisible()
  await expect(calendar.getByRole("button", { name: "Connect in system browser" })).toHaveCount(0)
  await expect(calendar.getByRole("button", { name: "Disconnect Calendar" })).toBeVisible()
})
