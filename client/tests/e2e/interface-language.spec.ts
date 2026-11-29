import { expect, test } from "@playwright/test"

test("interface and conversation languages persist independently", async ({ page }) => {
  let preferences = { language: "en", hint_frequency: "normal", hint_types: [], retain_transcript: false }
  let writes = 0
  await page.addInitScript(() => sessionStorage.setItem("workspace.account.session", "test-token"))
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname
    if (path === "/api/me/preferences") {
      preferences = { ...preferences, ...route.request().postDataJSON() }
      writes++
      return route.fulfill({ json: preferences })
    }
    if (path === "/api/me") return route.fulfill({ json: { id: "test", name: "Test", email: null, preferences } })
    if (path.endsWith("/connections")) return route.fulfill({ json: { connections: [] } })
    return route.fulfill({ json: [] })
  })
  await page.goto("/#/settings")
  await page.getByLabel("Interface language").selectOption("ru")
  await expect(page.locator("html")).toHaveAttribute("lang", "ru")
  await expect(page.getByLabel("Язык разговора")).toHaveValue("en")
  await page.reload()
  await expect(page.getByRole("heading", { name: "Настройки" })).toBeVisible()
  expect(writes).toBe(0)
  await page.getByLabel("Язык разговора").selectOption("ru")
  await page.getByRole("button", { name: "Сохранить настройки" }).click()
  await expect(page.getByRole("status")).toHaveText("Настройки сохранены.")
  await page.getByLabel("Язык интерфейса").selectOption("en")
  await page.reload()
  await expect(page.getByLabel("Interface language")).toHaveValue("en")
  await expect(page.getByLabel("Conversation language")).toHaveValue("ru")
  expect(writes).toBe(1)
})

test("privacy policy follows the selected interface language on a phone", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("workspace.interface-language", "ru"))
  await page.setViewportSize({width:390, height:844})
  await page.goto("/privacy")
  await expect(page).toHaveTitle("Политика конфиденциальности · Bullshift")
  await expect(page.getByRole("heading", {name:"Какие сведения мы собираем"})).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
})
