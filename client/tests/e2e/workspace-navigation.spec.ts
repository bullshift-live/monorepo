import { expect, test } from "@playwright/test"
import { mockWorkspace } from "./workspace-mock"

for (const width of [320, 1280]) {
  test(`workspace navigation opens each redesigned area at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 })
    await mockWorkspace(page, () => undefined)
    await page.goto("/#/settings")
    await expect(page).toHaveTitle("Bullshift")
    const nav = page.getByRole("navigation", { name: "Main navigation" })
    for (const [name, path] of [
      ["People", "/people"], ["Memory", "/memory"],
      ["Integrations", "/settings/integrations"], ["Settings", "/settings"],
    ]) {
      const link = nav.getByRole("link", { name, exact: true })
      await link.click()
      await expect(page).toHaveURL(url => url.hash === "#" + path)
      await expect(nav.locator('[aria-current="page"]')).toHaveCount(1)
      await expect(link).toHaveAttribute("aria-current", "page")
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
    }
  })
}

test("Russian navigation, meeting counts and document titles fit a narrow phone", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  await page.addInitScript(() => localStorage.setItem("workspace.interface-language", "ru"))
  const document = { id: "notes", kind: "document", origin: "notion", title: "Project_".repeat(12),
    status: "ready", enabled: true, passage_count: 129 }
  await mockWorkspace(page, (path, route) => {
    if (path === "/api/knowledge") return route.fulfill({ json: { items: [document] } })
  })
  await page.goto("/#/meetings")
  const nav = page.getByRole("navigation").first()
  const links = nav.getByRole("link")
  await expect(links).toHaveCount(6)
  expect(await links.evaluateAll(items => new Set(items.map(item => item.getBoundingClientRect().top)).size)).toBe(2)
  const today = page.getByRole("button", { name: /Сегодня/ })
  await expect(today).toBeVisible()
  expect((await today.boundingBox())!.width).toBeGreaterThan(250)
  await nav.getByRole("link", { name: "База знаний" }).click()
  const tabs = page.getByRole("tab")
  await expect(tabs).toHaveCount(3)
  expect(await tabs.evaluateAll(items => new Set(items.map(item => item.getBoundingClientRect().top)).size)).toBe(1)
  const title = page.getByText(document.title, { exact: true })
  await expect(title).toBeVisible()
  expect((await title.boundingBox())!.width).toBeGreaterThan(175)
  expect(await page.evaluate(() => window.document.documentElement.scrollWidth)).toBe(320)
})

for (const width of [390, 1440]) {
  test(`opening integrations resets page scroll and Back restores Settings at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 650 })
    await mockWorkspace(page, () => undefined)
    await page.goto("/#/settings")
    const link = page.getByRole("link", { name: "Manage integrations" })
    await link.scrollIntoViewIfNeeded()
    const offset = await page.evaluate(() => window.scrollY)
    expect(offset).toBeGreaterThan(0)
    await link.click()
    await expect(page.getByRole("heading", { name: "Integrations", exact: true })).toBeInViewport()
    expect(await page.evaluate(() => window.scrollY)).toBe(0)
    await page.goBack()
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(offset)
  })
}

test("the upcoming empty state opens unscheduled drafts and Back retains the selected view", async ({ page }) => {
  const draft = { id: "draft", title: "Supplier call", type: "negotiation", scheduled_at: null, status: "draft", person_ids: [], goals: [] }
  await mockWorkspace(page, (path, route) => {
    if (path === "/api/meetings") return route.fulfill({ json: [draft] })
  })
  await page.goto("/#/meetings")
  await expect(page.getByText("No upcoming meetings.")).toBeVisible()
  await page.getByRole("button", { name: "Show unscheduled meeting" }).click()
  await page.getByRole("link", { name: "Prepare", exact: true }).click()
  await page.goBack()
  await expect(page.getByRole("link", { name: "Supplier call", exact: false })).toBeVisible()
  await page.getByRole("searchbox").fill("another topic")
  await expect(page.getByText("No matching meetings.")).toBeVisible()
  await expect(page.getByRole("button", { name: "Show unscheduled meeting" })).toHaveCount(0)
})
