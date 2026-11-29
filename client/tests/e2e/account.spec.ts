import { expect, test, type Page } from "@playwright/test"

const token = "test-workspace-session"
const user = { id: "test", name: "Account fixture", email: null, preferences: {
  language: "en", hint_frequency: "normal", hint_types: [], retain_transcript: false,
} }

async function mockAccount(page: Page, meetingStatus = 200) {
  await page.route("**/api/**", route => {
    const path = new URL(route.request().url()).pathname
    if (path === "/api/me") return route.fulfill({ json: user })
    if (path === "/api/meetings") return route.fulfill({ status: meetingStatus, json: meetingStatus === 200 ? [] : { message: "Meetings unavailable" } })
    if (path === "/api/people") return route.fulfill({ json: [] })
    if (path.endsWith("/connections")) return route.fulfill({ json: { connections: [] } })
    return route.fulfill({ status: 404, json: {} })
  })
}

async function signedIn(page: Page) {
  await page.goto("/auth")
  await page.evaluate(value => sessionStorage.setItem("workspace.account.session", value), token)
  await page.reload()
}

test("sign out clears local access when the logout request cannot reach the server", async ({ page }) => {
  await mockAccount(page)
  await page.route("**/api/auth/logout", route => route.abort("internetdisconnected"))
  await signedIn(page)
  await page.getByRole("link", { name: "Settings" }).click()
  await page.getByRole("button", { name: "Sign out" }).click()
  await expect(page.getByRole("heading", { name: "Sign in", exact: true })).toBeVisible()
  await expect(page.getByText("Bullshift", { exact: true })).toBeVisible()
  expect(await page.evaluate(() => localStorage.getItem("workspace.account.session"))).toBeNull()
  await page.reload()
  await expect(page.getByRole("heading", { name: "Sign in", exact: true })).toBeVisible()
})

test("account settings and sign-out stay available when meetings cannot load", async ({ page }) => {
  await mockAccount(page, 503)
  await signedIn(page)
  await expect(page.getByRole("alert")).toHaveText("Meetings unavailable")
  await expect(page.getByRole("link", { name: "Settings" })).toBeVisible()
  await page.getByRole("link", { name: "Settings" }).click()
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible()
  await page.reload()
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible()
  await page.getByRole("button", { name: "Sign out" }).click()
  await expect(page.getByRole("heading", { name: "Sign in", exact: true })).toBeVisible()
})

test("web sign-in shows Google without the code or access token form", async ({ page }) => {
  await page.goto("/auth")
  await expect(page.getByRole("button", { name: "Continue with Google" })).toBeVisible()
  await expect(page.getByText("Use a sign-in code or access token")).toHaveCount(0)
  await expect(page.getByLabel("One-time sign-in code")).toHaveCount(0)
})

test("an explicit system-browser handoff returns to the requested destination", async ({ page }) => {
  await mockAccount(page)
  await page.route("**/api/auth/browser-handoff/claim", route => {
    expect(route.request().postDataJSON()).toEqual({ code: "test-code" })
    return route.fulfill({ json: { access_token: token, user } })
  })
  await page.goto("/?handoff=1#/settings")
  await page.getByLabel("One-time sign-in code").fill("test-code")
  await page.getByRole("button", { name: "Sign in", exact: true }).click()
  await expect(page).toHaveURL(url => url.pathname === "/" && !url.search && url.hash === "#/settings")
  await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible()
})

test("Telegram workspace sign-in still uses the Telegram Mini App session", async ({ page }) => {
  await mockAccount(page)
  await page.addInitScript(() => Object.assign(window, { Telegram: { WebApp: { initData: "test-init" } } }))
  await page.route("**/api/auth/telegram", route => {
    expect(route.request().postDataJSON()).toEqual({ init_data: "test-init" })
    return route.fulfill({ json: { access_token: token, user } })
  })
  await page.goto("/auth")
  await page.getByRole("button", { name: "Continue with Telegram" }).click()
  await expect(page.getByRole("heading", { name: "Meetings", exact: true })).toBeVisible()
})

test("a saved workspace link under /auth keeps its destination on reload", async ({ page }) => {
  await mockAccount(page)
  await page.addInitScript(value => localStorage.setItem("workspace.account.session", value), token)
  await page.goto("/auth#/settings")
  await expect(page).toHaveURL(url => url.pathname === "/" && url.hash === "#/settings")
  await page.reload()
  await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible()
})

for (const outcome of ["authorized", "expired", "cancelled"]) {
  test(`Google workspace sign-in when ${outcome}`, async ({ page }) => {
    await mockAccount(page)
    await page.clock.install()
    await page.context().route("https://accounts.google.com/test-consent", route => route.fulfill({ body: "Google fixture" }))
    let polls = 0
    await page.route("**/api/auth/google/start", route => route.fulfill({ json: {
      authorization_url: "https://accounts.google.com/test-consent", poll_token: "test-poll", poll_interval_ms: 10_000,
      expires_at: outcome === "expired" ? "2000-01-01T00:00:00Z" : "2099-01-01T00:00:00Z",
    } }))
    await page.route("**/api/auth/google/result", route => {
      expect(route.request().postDataJSON()).toEqual({ poll_token: "test-poll" })
      polls++
      return route.fulfill({ json: polls === 1 ? { status: "pending" } : { status: "authorized", access_token: token, user } })
    })
    await page.goto("/auth")
    const opened = page.waitForEvent("popup")
    await page.getByRole("button", { name: "Continue with Google" }).click()
    const popup = await opened
    await expect(popup).toHaveURL("https://accounts.google.com/test-consent")
    await expect(page.getByRole("link", { name: "Open Google sign-in" })).toHaveAttribute("href", "https://accounts.google.com/test-consent")
    if (outcome === "cancelled") await page.getByRole("button", { name: "Cancel" }).click()
    await page.clock.fastForward(10_001)
    if (outcome === "authorized") {
      await expect.poll(() => polls).toBe(1)
      await expect(async () => {
        await page.clock.fastForward(10_001)
        expect(polls).toBe(2)
      }).toPass({ timeout: 5000 })
      await expect(page.getByRole("heading", { name: "Meetings", exact: true })).toBeVisible()
      await expect(page).toHaveURL(url => url.pathname === "/" && url.hash === "#/meetings")
    } else {
      await expect(page.getByRole("heading", { name: "Sign-in was not finished" })).toBeVisible()
      await expect(page.getByRole("button", { name: "Try again with Google" })).toBeVisible()
      if (outcome === "expired") await expect(page.getByRole("alert")).toHaveText(/expired/i)
      expect(polls).toBe(0)
      expect(await page.evaluate(() => localStorage.getItem("workspace.account.session"))).toBeNull()
    }
    await expect.poll(() => popup.isClosed()).toBe(true)
  })
}

for (const mode of ["touch", "blocked popup"]) {
  test.describe(mode, () => {
    test.use({ hasTouch: mode === "touch" })
    test("returns from Google to the original tab and consumes the pending login once", async ({ page, context }) => {
      const state = "s".repeat(43)
      const consent = "https://accounts.google.com/test-consent?state=" + state
      let destination = ""
      let polls = 0
      await mockAccount(page)
      if (mode === "blocked popup") await page.addInitScript(() => { window.open = () => null })
      await page.route("**/api/auth/google/start", route => route.fulfill({ json: {
        authorization_url: consent, poll_token: "test-return", poll_interval_ms: 100, expires_at: "2099-01-01",
      } }))
      await page.route("**/api/auth/oauth/return", route => {
        const body = route.request().postDataJSON()
        expect(body.state).toBe(state)
        expect(body.provider).toBe("google")
        destination = body.url
        return route.fulfill({ status: 204 })
      })
      await context.route("https://accounts.google.com/**", route => route.fulfill({ body: "Google consent" }))
      await page.route("**/api/auth/google/result", route => {
        expect(route.request().postDataJSON()).toEqual({ poll_token: "test-return" })
        polls++
        return route.fulfill({ json: { status: "authorized", access_token: token, user } })
      })
      await page.goto("/#/settings")
      const settings = page.url()
      await page.getByRole("button", { name: "Continue with Google" }).click()
      await expect(page).toHaveURL(consent)
      expect(context.pages()).toHaveLength(1)
      expect(destination).toBe(settings)
      await page.goto(destination)
      await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible()
      expect(polls).toBe(1)
      expect(await page.evaluate(() => sessionStorage.getItem("workspace.google.login"))).toBeNull()
    })
  })
}


test("ordinary browser opens the existing web login when visiting companion auth", async ({ page }) => {
  await page.goto("/app/auth")
  await expect(page).toHaveURL(url => url.pathname === "/auth" && !url.hash)
  await expect(page.getByRole("button", { name: "Continue with Google" })).toBeVisible()
  await expect(page.getByText(/QR/i)).toHaveCount(0)
})

for (const entry of ["/app/auth?simulator=1", "/?simulator=1"]) {
  test(`code sign-in from ${entry} handles an expired code and persists the session`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await mockAccount(page)
    let calls = 0
    await page.route("**/api/auth/browser-handoff/claim", route => {
      calls++
      expect(route.request().postDataJSON()).toEqual({ code: calls === 1 ? "ABCD-EFGH-JKLM" : "K7FM-29QX-H4TN" })
      return calls === 1 ? route.fulfill({ status: 401, json: {} }) : route.fulfill({ json: { user, access_token: token } })
    })
    await page.goto(entry)
    await expect(page).toHaveURL(/#\/app\/auth$/)
    const input = page.getByLabel("Sign-in code", { exact: true })
    const submit = page.getByRole("button", { name: "Sign in", exact: true })
    await expect(submit).toBeDisabled()
    await expect(page.getByText(/QR/i)).toHaveCount(0)
    await input.fill("abcdefghjklm")
    await expect(input).toHaveValue("ABCD-EFGH-JKLM")
    await submit.click()
    await expect(input).toHaveAttribute("aria-invalid", "true")
    await expect(page.getByRole("alert")).toContainText("Get a new one")
    await expect(submit).toBeDisabled()
    await input.fill("K7FM-29QX-H4TN")
    await submit.click()
    await expect(page).toHaveURL(/#\/meetings$/)
    await page.reload()
    await expect(page.getByRole("heading", { name: "Meetings", exact: true })).toBeVisible()
    expect(calls).toBe(2)
  })
}

test("unreachable sign-in API shows an actionable error and allows a retry", async ({ page }) => {
  await mockAccount(page)
  await page.route("**/api/auth/browser-handoff/claim", route => route.abort("failed"))
  await page.goto("/?simulator=1")
  await page.getByLabel("Sign-in code", { exact: true }).fill("ABCD-EFGH-JKLM")
  await page.getByRole("button", { name: "Sign in", exact: true }).click()
  await expect(page.getByRole("alert")).toHaveText("Could not reach Bullshift. Check your connection and try again.")
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeEnabled()

  await page.route("**/api/auth/google/start", route => route.abort("failed"))
  await page.goto("/auth")
  await page.getByRole("button", { name: "Continue with Google" }).click()
  await expect(page.getByRole("alert")).toHaveText("Could not reach Bullshift. Check your connection and try again.")
  await expect(page.getByRole("button", { name: "Try again with Google" })).toBeEnabled()
})
