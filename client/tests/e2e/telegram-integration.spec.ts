import { test, expect } from "@playwright/test"
import { mockWorkspace } from "./workspace-mock"
import { telegramLocales } from "../../src/features/telegram/telegram-locales"

for (const locale of ["ru", "en"] as const) {
  test(`Telegram sign-in, restored chat selection and suggestion replay (${locale})`, async ({ page }) => {
    const labels = telegramLocales[locale]
    const path = "/api/integrations/telegram"
    let connected = false
    let other = false
    let outage = false
    let selected: string[] = []
    const chat = { id: "17", title: "Sprint" }
    const date = "2026-12-01T18:00:00.000Z"
    const invitations = ["One", "Two"].map(id => ({ id, title: id, contact_name: "Sam", proposed_scheduled_at: date }))
    let streams = 0
    await page.addInitScript(lang => localStorage.setItem("workspace.interface-language", lang), locale)
    await mockWorkspace(page, (url, route) => {
      const request = route.request()
      if (url === "/api/me" && other) return route.fulfill({ json: { id: "other", name: "Other", email: null, preferences: {language:locale, hint_types:[]} } })
      if (url.startsWith(path)) expect(request.headers().authorization).toBe("Bearer test-token")
      if (url === path) {
        if (request.method() === "DELETE") connected = false
        if (outage) return route.fulfill({ status: 503, json: {} })
        return route.fulfill({ json: {status: connected && !other ? "connected" : "disconnected", name: connected && !other ? "Alice" : null, can_disconnect: connected && !other} })
      }
      if (url === path + "/send-code") return route.fulfill({json: {challenge_id:"challenge", delivery:"sms"}})
      if (url === path + "/verify") {
        const body = request.postDataJSON() as { code?: string; password?: string }
        if (body.password) { expect(body.password).toBe("fixture-password"); connected = true }
        else expect(body.code).toBe("12345")
        return route.fulfill({json:{status:connected ? "authorized" : "password_required"}})
      }
      if (url === path + "/dialogs") return route.fulfill({ json: { dialogs: [chat], next_cursor: null } })
      if (url === path + "/selected-chats") {
        if (request.method() === "PUT") {
          const body = request.postDataJSON() as { expected_chat_ids: string[]; chat_ids: string[] }
          expect(body.expected_chat_ids).toEqual(selected)
          selected = body.chat_ids
        }
        return route.fulfill({ json: selected.includes(chat.id) ? [chat] : [] })
      }
      if (url === "/api/meeting-suggestions") return route.fulfill({json: { suggestions: streams ? invitations : [] }})
      if (url === "/api/meeting-suggestions/stream") {
        streams++
        return route.fulfill({ contentType: "text/event-stream", body: `event: suggestions\ndata: ${JSON.stringify({suggestions: invitations})}\n\n` })
      }
      if (url.startsWith("/api/meeting-suggestions/")) {
        const [, , , id, action] = url.split("/")
        if (action === "accept") expect(request.postDataJSON()).toEqual({ confirmed_scheduled_at: date })
        invitations.splice(invitations.findIndex(item => item.id === id), 1)
        return route.fulfill({json:{meeting_id: "accepted"}})
      }
    })
    await page.goto("/#/settings/integrations")
    const telegram = page.getByRole("region", { name: "Telegram" })
    await telegram.getByRole("button", {name: labels.qrPhone}).click()
    await telegram.getByLabel(labels.phone).fill("+19995550142")
    await telegram.getByRole("button", { name: labels.send }).click()
    await telegram.getByLabel(labels.code).fill("12345")
    await telegram.getByRole("button", {name: labels.verify}).click()
    await telegram.getByLabel(labels.password).fill("fixture-password")
    await telegram.getByRole("button", { name: labels.finish }).click()
    await telegram.getByRole("button", { name: labels.edit }).click()
    await telegram.getByLabel(chat.title).check()
    await telegram.getByRole("button", {name: labels.save}).click()
    await expect(telegram.getByText(labels.selectedCount + " 1")).toBeVisible()
    await page.reload()
    await expect(telegram.getByText(labels.selectedCount + " 1")).toBeVisible()
    await expect(telegram.getByRole("heading", { name: labels.suggestions })).toHaveCount(0)
    await page.setViewportSize({ width: locale === "ru" ? 320 : 1280, height: 800 })
    await page.getByRole("navigation").first().getByRole("link", { name: locale === "ru" ? "Встречи" : "Meetings", exact: true }).click()
    const panel = page.getByRole("region", { name: labels.suggestions })
    await expect(panel.getByText("One", { exact: true })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(locale === "ru" ? 320 : 1280)
    await panel.getByRole("button", {name:labels.accept}).first().click()
    await panel.getByRole("button", {name:labels.dismiss}).first().click()
    await expect(panel.getByRole("listitem")).toHaveCount(0)
    await expect(panel.getByRole("link", { name: "One" })).toHaveAttribute("href", "#/meetings/accepted")
    expect(streams).toBeGreaterThan(1)
    await page.goto("/#/settings/integrations")
    await expect(telegram.getByText(labels.selectedCount + " 1")).toBeVisible()
    outage = true
    await page.evaluate(() => window.dispatchEvent(new Event("focus")))
    await expect(telegram.getByRole("alert")).toContainText(labels.error)
    await expect(telegram.getByText(labels.selectedCount + " 1")).toBeVisible()
    outage = false
    await telegram.getByRole("alert").getByRole("button", { name: labels.retry }).click()
    await expect(telegram.getByRole("alert")).toHaveCount(0)
    other = true
    await page.reload()
    await expect(telegram.getByRole("button", {name: labels.finish})).toBeVisible()
    await expect(telegram.getByText(chat.title)).toHaveCount(0)
    other = false
    await page.reload()
    page.once("dialog", dialog => dialog.accept())
    await telegram.getByRole("button", {name: labels.disconnect}).click()
    await expect(telegram.getByRole("button", {name: labels.finish})).toBeVisible()
    const storage = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))
    expect(storage).not.toMatch(/12345|fixture-password|challenge/)
  })
}
