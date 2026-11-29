import { expect, test } from "@playwright/test"
import { mockWorkspace } from "./workspace-mock"

test("QR renewal, phone fallback and two-step verification on a narrow screen", async ({ page }) => {
  await page.setViewportSize({ width: 340, height: 650 })
  await page.addInitScript(() => localStorage.setItem("workspace.interface-language", "en"))
  let attempts = 0, polls = 0, cancelled = 0, linked = false
  const pending = (token: string) => ({ status: "pending", url: "tg://login?token=" + token, expires_at: Date.now() + 30000 })
  const base = "/api/integrations/telegram"
  await mockWorkspace(page, (url, route) => {
    if (url === base) return route.fulfill({ json: {status: linked ? "connected" : "disconnected", name: null, can_disconnect: linked} })
    if (url === base + "/qr" && route.request().method() === "POST") {
      attempts++
      return route.fulfill({ json: { ...pending("first"), challenge_id: String(attempts) } })
    }
    if (url === base + "/qr/1" && route.request().method() === "DELETE") {
      cancelled++
      return route.fulfill({json: {}})
    }
    if (url === base + "/qr/1/poll") {
      polls++
      return route.fulfill({json: pending("renewed")})
    }
    if (url === base + "/qr/2/poll") return route.fulfill({json:{status:"password_required"}})
    if (url === base + "/verify") {
      expect(route.request().postDataJSON()).toEqual({challenge_id:"2", password:" qr test "})
      linked = true
      return route.fulfill({json:{status:"authorized"}})
    }
    if (url === "/api/meeting-suggestions") return route.fulfill({json:{suggestions:[]}})
    if (url === "/api/meeting-suggestions/stream") return route.fulfill({contentType:"text/event-stream", body:""})
    if (url === base + "/selected-chats") return route.fulfill({json:[]})
  })
  await page.goto("/#/settings/integrations")
  const tg = page.getByRole("region", { name: "Telegram" })
  expect(attempts).toBe(0)
  await tg.getByRole("button", {name:"Connect Telegram"}).click()
  const qr = tg.getByRole("img", {name:"Telegram login QR code"})
  await expect(qr).toBeVisible()
  await expect(tg.getByRole("status").filter({ hasText: "Waiting for confirmation in Telegram…" })).toBeVisible()
  const modules = qr.locator("path").last()
  const initial = await modules.getAttribute("d")
  await expect.poll(() => polls).toBeGreaterThan(0)
  await expect(modules).not.toHaveAttribute("d", initial!)
  await page.getByRole("dialog").getByRole("button", {name:"Use phone number"}).click()
  await expect.poll(() => cancelled).toBe(1)
  await expect(tg.getByLabel("Phone number")).toBeVisible()
  await tg.getByRole("button", {name:"Sign in with QR code"}).click()
  await tg.getByLabel("Two-step verification password").fill(" qr test ")
  await page.getByRole("dialog").getByRole("button", {name:"Connect Telegram"}).click()
  await expect(tg.getByRole("button", {name:"Edit chats"})).toBeVisible()
})

test("desktop opens QR on demand and Escape cancels a late start", async ({page}) => {
  await page.addInitScript(() => localStorage.setItem("workspace.interface-language", "en"))
  let requested = false, cancelled = false, polls = 0
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const base = "/api/integrations/telegram"
  await mockWorkspace(page, (url, route) => {
    if (url === base) return route.fulfill({json:{status:"disconnected", name:null, can_disconnect:false}})
    if (url === base + "/qr") {
      requested = true
      return gate.then(() => route.fulfill({json:{status:"pending", challenge_id:"late", url:"tg://login?token=fake", expires_at:Date.now()+30000}}))
    }
    if (url === base + "/qr/late") { cancelled = true; return route.fulfill({json:{}}) }
    if (url.endsWith("/poll")) { polls++; return route.fulfill({json:{}}) }
  })
  await page.goto("/#/settings/integrations")
  const connect = page.getByRole("button", {name:"Connect Telegram"})
  await expect(connect).toBeVisible()
  expect(requested).toBe(false)
  await connect.click()
  await expect.poll(() => requested).toBe(true)
  await expect(page.getByRole("dialog").getByRole("status")).toHaveText("Preparing QR code…")
  await page.keyboard.press("Escape")
  await expect(page.getByRole("dialog")).toHaveCount(0)
  release()
  await expect.poll(() => cancelled).toBe(true)
  expect(polls).toBe(0)
  await expect(page.getByLabel("Phone number")).toHaveCount(0)
})
