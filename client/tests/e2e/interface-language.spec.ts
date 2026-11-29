import { expect, test } from "@playwright/test"

test("interface, conversation and assistant languages persist independently", async ({ page }) => {
  type Preferences = { language: string; assistant_language?: string | null; hint_frequency: string; hint_types: string[]; retain_transcript: boolean }
  let preferences: Preferences = {
    language: "en", hint_frequency: "normal", hint_types: [], retain_transcript: false,
  }
  const writes: Partial<Preferences>[] = []
  await page.addInitScript(() => sessionStorage.setItem("workspace.account.session", "test-token"))
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname
    if (path === "/api/me/preferences") {
      const submitted = route.request().postDataJSON() as Partial<Preferences>
      writes.push(submitted)
      preferences = { ...preferences, ...submitted }
      if (preferences.assistant_language === null) delete preferences.assistant_language
      return route.fulfill({ json: preferences })
    }
    if (path === "/api/me") return route.fulfill({ json: { id: "test", name: "Test", email: null, preferences } })
    if (path.endsWith("/connections")) return route.fulfill({ json: { connections: [] } })
    return route.fulfill({ json: [] })
  })
  await page.goto("/#/settings")
  await page.getByLabel("Interface language").selectOption("ru")
  await expect(page.locator("html")).toHaveAttribute("lang", "ru")
  await expect(page.getByRole("combobox", { name: "Язык разговора", exact: true })).toHaveValue("en")
  await expect(page.getByLabel("Язык помощника").locator("option:checked")).toHaveText("Как язык разговора")
  await page.reload()
  await expect(page.getByRole("heading", { name: "Настройки" })).toBeVisible()
  expect(writes).toHaveLength(0)
  await page.getByLabel("Язык помощника").selectOption("en")
  await page.getByRole("combobox", { name: "Язык разговора", exact: true }).selectOption("ru")
  await page.getByRole("button", { name: "Сохранить настройки" }).click()
  await expect(page.getByRole("status")).toHaveText("Настройки сохранены.")
  expect(preferences).toMatchObject({ language: "ru", assistant_language: "en" })
  await page.getByLabel("Язык интерфейса").selectOption("en")
  await page.reload()
  await expect(page.getByLabel("Interface language")).toHaveValue("en")
  await expect(page.getByRole("combobox", { name: "Conversation language", exact: true })).toHaveValue("ru")
  await expect(page.getByLabel("Assistant language")).toHaveValue("en")
  expect(writes).toHaveLength(1)
  await page.getByLabel("Assistant language").selectOption({ label: "Use conversation language" })
  await page.getByRole("button", { name: "Save preferences" }).click()
  await expect(page.getByRole("status")).toHaveText("Preferences saved.")
  expect(writes[1]).toEqual({ assistant_language: null })
  await page.reload()
  await expect(page.getByLabel("Assistant language").locator("option:checked")).toHaveText("Use conversation language")
})

test("privacy policy follows the selected interface language on a phone", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("workspace.interface-language", "ru"))
  await page.setViewportSize({width:390, height:844})
  await page.goto("/privacy")
  await expect(page).toHaveTitle("Политика конфиденциальности · Bullshift")
  await expect(page.getByRole("heading", {name:"Какие сведения мы собираем"})).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
})
