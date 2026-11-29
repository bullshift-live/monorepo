import { expect, test } from "@playwright/test"
import { mockWorkspace } from "./workspace-mock"

for (const width of [390, 1280]) {
  test(`review glasses status and save lens preferences at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    let preferences = { language: "en", hint_frequency: "normal", hint_types: ["question"], retain_transcript: false }
    let writes = 0
    await mockWorkspace(page, (path, route) => {
      if (path === "/api/me") return route.fulfill({ json: { id: "test", name: "Test", email: null, preferences } })
      if (path === "/api/me/preferences") {
        writes++
        if (writes === 1) return route.fulfill({ status: 503, json: { message: "Try again" } })
        preferences = route.request().postDataJSON()
        return route.fulfill({ json: preferences })
      }
      if (path === "/api/auth/browser-handoff") return route.fulfill({ json: { code: "fixture-code", expires_at: new Date(Date.now() + 120_000).toISOString() } })
    })
    await page.goto("/#/settings")
    await expect(page.getByText("Even G2 is not connected")).toBeVisible()
    const pairing = page.getByRole("button", { name: "Pairing instructions" })
    await pairing.click()
    await expect(pairing).toHaveAttribute("aria-expanded", "true")
    await expect(page.getByText("Pair your G2", { exact: false })).toBeVisible()
    await pairing.click()
    await expect(page.getByRole("switch", { name: "Keep audio after the meeting" })).toBeDisabled()
    await expect(page.getByLabel("Microphone")).toHaveValue("Glasses")
    await expect(page.getByRole("switch", { name: "Question" })).toBeChecked()
    await page.getByRole("switch", { name: "Fact check" }).check()
    await page.getByRole("switch", { name: "Keep transcript" }).check()
    await page.getByLabel("Hint frequency").selectOption("rare")
    await page.getByRole("button", { name: "Save preferences" }).click()
    await expect(page.getByRole("alert")).toHaveText("Try again")
    await page.getByRole("button", { name: "Save preferences" }).click()
    await expect(page.getByRole("status")).toHaveText("Preferences saved.")
    await page.reload()
    await expect(page.getByRole("switch", { name: "Keep transcript" })).toBeChecked()
    await expect(page.getByLabel("Hint frequency")).toHaveValue("rare")
    expect(preferences.hint_types).toEqual(["question", "fact_check"])
    await page.getByRole("button", { name: "Get a sign-in code" }).click()
    await expect(page.getByText("fixture-code")).toBeVisible()
    await page.getByRole("dialog").getByRole("button", { name: "Close" }).click()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
    await page.getByRole("link", { name: "Manage integrations" }).click()
    await expect(page).toHaveURL(/#\/settings\/integrations$/)
  })
}

test("loading and switch motion respect the system preference", async ({ page }) => {
  let releaseAccount!: () => void
  const waitForAccount = new Promise<void>(resolve => { releaseAccount = resolve })
  await mockWorkspace(page, (path, route) => {
    if (path === "/api/me") return waitForAccount.then(() => route.fulfill({ json: {
      id: "test", name: "Test", email: null,
      preferences: { language: "en", hint_frequency: "normal", hint_types: [], retain_transcript: false },
    } }))
  })
  await page.emulateMedia({ reducedMotion: "no-preference" })
  await page.goto("/#/settings")
  const loader = page.getByRole("status").filter({ hasText: "Loading your account…" })
  await expect(loader).toBeVisible()
  const animation = () => loader.evaluate(el => getComputedStyle(el, "::before").animationName)
  await expect.poll(animation).not.toBe("none")
  await page.emulateMedia({ reducedMotion: "reduce" })
  await expect.poll(animation).toBe("none")
  releaseAccount()
  const toggle = page.getByRole("switch", { name: "Keep transcript" })
  await expect(toggle).toBeVisible()
  await expect(loader).toHaveCount(0)
  const duration = () => toggle.evaluate(el => getComputedStyle(el, "::before").transitionDuration)
  await expect.poll(duration).toBe("0s")
  await page.emulateMedia({ reducedMotion: "no-preference" })
  await expect.poll(duration).not.toBe("0s")
  await toggle.focus()
  await page.keyboard.press("Space")
  await expect(toggle).toBeChecked()
})

test("expired sign-in code can be renewed in the dialog and Escape restores focus", async ({ page }) => {
  await page.clock.install()
  let count = 0
  await mockWorkspace(page, (path, route) => {
    if (path === "/api/auth/browser-handoff") return page.evaluate(() => Date.now()).then(now => route.fulfill({ json: {
      code: ++count === 1 ? "ABCD-EFGH-JKLM" : "LMNP-QRST-UVWX",
      expires_at: new Date(now + 120_000).toISOString(),
    } }))
  })
  await page.goto("/#/settings")
  const trigger = page.getByRole("button", { name: "Get a sign-in code" })
  await trigger.click()
  const dialog = page.getByRole("dialog")
  await expect(dialog.getByText("ABCD-EFGH-JKLM")).toBeVisible()
  await expect(dialog.getByRole("timer")).toHaveText("Code expires in 2:00")
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
  await dialog.getByRole("button", { name: "Copy code" }).click()
  await expect(dialog.getByRole("button", { name: "Copied" })).toBeVisible()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("ABCD-EFGH-JKLM")
  await page.clock.fastForward(65_000)
  await expect(dialog.getByRole("timer")).toHaveText("Code expires in 0:55")
  await page.clock.fastForward(56_000)
  await expect(dialog.getByRole("timer")).toHaveCount(0)
  await expect(dialog.getByRole("img")).toHaveCount(0)
  await dialog.getByRole("button", { name: "Get a sign-in code" }).click()
  await expect(dialog.getByText("LMNP-QRST-UVWX")).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(dialog).toHaveCount(0)
  await expect(trigger).toBeFocused()
})
