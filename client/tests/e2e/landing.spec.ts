import { expect, test } from "@playwright/test"

test("visitors see the landing and reach sign-in from it", async ({ page }) => {
  await page.goto("/")
  await expect(page.getByRole("heading", { level: 1, name: "Know who you’re negotiating with." })).toBeVisible()
  await page.getByRole("link", { name: "Sign in", exact: true }).click()
  await expect(page).toHaveURL(url => url.pathname === "/auth")
  await expect(page.getByRole("heading", { name: "Sign in", exact: true })).toBeVisible()
})

test("a signed-in visitor skips the landing", async ({ page }) => {
  await page.route("**/api/**", route => {
    const path = new URL(route.request().url()).pathname
    if (path === "/api/me") return route.fulfill({ json: { id: "test", name: "Landing fixture", email: null, preferences: {
      language: "en", hint_frequency: "normal", hint_types: [], retain_transcript: false,
    } } })
    return route.fulfill({ json: path.endsWith("/connections") ? { connections: [] } : [] })
  })
  await page.addInitScript(() => sessionStorage.setItem("workspace.account.session", "test-token"))
  await page.goto("/")
  await expect(page).toHaveURL(/#\/meetings$/)
})

test("the simulator opens code sign-in instead of the landing", async ({ page }) => {
  await page.goto("/?simulator=1")
  await expect(page).toHaveURL(/#\/app\/auth$/)
  await expect(page.getByLabel("Sign-in code", { exact: true })).toBeVisible()
})

test("the landing fits a phone screen without sideways scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto("/")
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
})

test("the privacy policy opens from the landing footer and names the Google Limited Use terms", async ({ page }) => {
  await page.goto("/")
  await page.getByRole("contentinfo").getByRole("link", { name: "Privacy Policy" }).click()
  await expect(page).toHaveURL(url => url.pathname === "/privacy")
  await expect(page.getByRole("heading", { level: 1, name: "Privacy Policy" })).toBeVisible()
  await expect(page.getByText("including the Limited Use requirements")).toBeVisible()
  await expect(page.getByRole("link", { name: "gamemode61@gmail.com" }).first()).toHaveAttribute("href", "mailto:gamemode61@gmail.com")
})

test("the privacy policy fits a phone screen without sideways scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto("/privacy")
  await expect(page.getByRole("heading", { level: 1, name: "Privacy Policy" })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
})
