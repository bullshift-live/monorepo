import { expect, test } from "@playwright/test"
import { mockWorkspace } from "./workspace-mock"

for (const companion of [false, true]) {
  test(`Gmail connection, renewal and glasses preferences in ${companion ? "Companion" : "browser"}`, async ({ page, context }, testInfo) => {
    let knowledge = false
    let connected = false
    let expired = false
    let connections = 0
    const prefs = { enabled: true, telegramEnabled: true, telegramChatIds: null as string[] | null,
      gmailEnabled: true, gmailFilter: "primary", gmailLabelIds: [] as string[] }
    const patches: object[] = []
    const url = "https://accounts.google.com/fixture"
    await context.route(url, route => route.fulfill({ body: "Consent fixture" }))
    await mockWorkspace(page, (path, route) => {
      if (path.endsWith("/notification-preferences")) {
        if (route.request().method() === "PATCH") {
          const patch = route.request().postDataJSON()
          patches.push(patch)
          Object.assign(prefs, patch)
        }
        return route.fulfill({ json: prefs })
      }
      if (path.endsWith("/meeting-suggestions")) return route.fulfill({ json: { suggestions: [] } })
      if (path.endsWith("/telegram")) return route.fulfill({ json: { status: "connected" } })
      if (path.endsWith("/selected-chats")) return route.fulfill({ json: [{ id: "42", title: "Design" }] })
      if (path.endsWith("/gmail/knowledge")) {
        expect(route.request().method()).toBe("PUT")
        knowledge = route.request().postDataJSON().enabled
        return route.fulfill({json:{configured:true,connected,email:"fixture@example.com",reauthorization_required:false,knowledge_enabled:knowledge}})
      }
      if (path.endsWith("/gmail")) {
        if (route.request().method() === "DELETE") connected = false
        return route.fulfill({ json: { configured: true, connected: connected && !expired, email: connected ? "fixture@example.com" : null, knowledge_enabled: knowledge, reauthorization_required: expired } })
      }
      if (path.endsWith("/gmail/labels")) return route.fulfill({ json: { items: [{ id: "Label_20", name: "Travel" }] } })
      if (path.endsWith("/gmail/start")) {
        expect(route.request().postDataJSON()).toEqual(companion ? { companion: true } : null)
        return route.fulfill({ json: { authorization_url: url, poll_token: "fixture", poll_interval_ms: 100, expires_at: new Date(Date.now() + 300000).toISOString() } })
      }
      if (path === (companion ? "/api/integrations/google/gmail/companion-result" : "/api/auth/google/result")) {
        expect(route.request().postDataJSON()).toEqual({ poll_token: "fixture", ...(companion && { receipt: "1234-5678-ABCD" }) })
        connected = true
        expired = false
        connections++
        return route.fulfill({ json: { status: "connected" } })
      }
    })
    await page.goto("/" + (companion ? "?simulator=1" : "") + "#/settings/integrations")
    const gmail = page.getByRole("region", { name: "Gmail", exact: true })
    async function connect(reconnect = false) {
      if (companion) {
        await gmail.getByRole("button", { name: reconnect ? "Reconnect Gmail" : "Connect Gmail", exact: true }).click()
        await expect(gmail.getByRole("link", { name: "Open Google sign-in" })).toHaveAttribute("href", url)
        await page.reload()
        await gmail.getByLabel("Confirmation code from the Google sign-in window").fill("1234-5678-ABCD")
        await gmail.getByRole("button", { name: "Confirm connection" }).click()
      } else {
        const popup = page.waitForEvent("popup")
        await gmail.getByRole("button", { name: reconnect ? "Reconnect Gmail" : "Connect Gmail", exact: true }).click()
        await popup
      }
      await expect(gmail.getByText("Connected", { exact: true })).toBeVisible()
    }
    await connect()
    await expect(gmail.getByText("fixture@example.com")).toBeVisible()
    await gmail.getByRole("button", { name: /^Gmail/ }).click()
    const knowledgeSwitch = gmail.getByRole("switch",{name:"Use Gmail in workspace knowledge"})
    await knowledgeSwitch.check()
    await expect.poll(() => knowledge).toBe(true)
    const filter = gmail.getByLabel("Messages in glasses inbox")
    await expect(filter).toHaveValue("primary")
    await filter.selectOption("all")
    await expect.poll(() => prefs.gmailFilter).toBe("all")
    await filter.selectOption("labels")
    await gmail.getByLabel("Travel").check()
    await expect.poll(() => prefs.gmailLabelIds).toEqual(["Label_20"])
    await gmail.getByRole("switch", { name: "Gmail alerts on glasses" }).uncheck()
    const tg = page.getByRole("region", { name: "Telegram", exact: true })
    await tg.getByRole("combobox", { name: "Chats for alerts" }).selectOption("selected")
    await expect.poll(() => prefs.telegramChatIds).toEqual([])
    await tg.getByLabel("Design").check()
    await tg.getByRole("switch", { name: "Telegram alerts on glasses" }).uncheck()
    await expect(page.getByRole("switch", { name: "Notifications on glasses" })).toHaveCount(0)
    await page.goto(companion ? "/?simulator=1#/settings" : "/#/settings")
    const globalAlerts = page.getByRole("switch", { name: "Notifications on glasses" })
    await expect(globalAlerts).toBeChecked()
    await globalAlerts.uncheck()
    await expect.poll(() => prefs.enabled).toBe(false)
    await page.reload()
    await expect(page.getByRole("switch", { name: "Notifications on glasses" })).not.toBeChecked()
    await page.goto(companion ? "/?simulator=1#/settings/integrations" : "/#/settings/integrations")
    await gmail.getByRole("button", { name: /^Gmail/ }).click()
    await expect(knowledgeSwitch).toBeChecked()
    await knowledgeSwitch.uncheck()
    await expect.poll(() => knowledge).toBe(false)
    await expect(gmail.getByLabel("Travel")).toBeChecked()
    await expect(tg.getByLabel("Design")).toBeChecked()
    await page.screenshot({ path: testInfo.outputPath("integration-settings.png"), fullPage: true })
    expect(patches).toEqual([{ gmailFilter: "all" }, { gmailFilter: "labels" }, { gmailLabelIds: ["Label_20"] },
      { gmailEnabled: false }, { telegramChatIds: [] }, { telegramChatIds: ["42"] }, { telegramEnabled: false }, { enabled: false }])
    prefs.enabled = true
    expired = true
    await page.evaluate(() => window.dispatchEvent(new Event("focus")))
    await expect(gmail.getByText("Authorization expired")).toBeVisible()
    await connect(true)
    expect(connections).toBe(2)
    page.once("dialog", dialog => dialog.accept())
    await gmail.getByRole("button", { name: "Disconnect Gmail" }).click()
    await expect(gmail.getByRole("button", { name: "Connect Gmail" })).toBeVisible()
    await expect(gmail.getByText("fixture@example.com")).toHaveCount(0)
  })
}

test("a failed preference write restores the saved switch and can be retried", async ({ page }) => {
  let enabled = true
  let fail = true
  await mockWorkspace(page, (path, route) => {
    if (!path.endsWith("/notification-preferences")) return
    if (route.request().method() === "PATCH") {
      if (fail) return route.fulfill({ status: 503, json: { message: "Mail settings unavailable" } })
      enabled = route.request().postDataJSON().enabled
    }
    return route.fulfill({ json: { enabled, telegramEnabled: true, telegramChatIds: null,
      gmailEnabled: true, gmailFilter: "primary", gmailLabelIds: [] } })
  })
  await page.goto("/#/settings")
  const toggle = page.getByRole("switch", { name: "Notifications on glasses" })
  await toggle.click()
  await expect(page.getByRole("alert")).toContainText("Mail settings unavailable")
  await expect(toggle).toBeChecked()
  fail = false
  await toggle.click()
  await expect.poll(() => enabled).toBe(false)
  await expect(page.getByRole("alert")).toHaveCount(0)
})

for (const service of ["Gmail", "Google Calendar"]) {
  test(`explicit account picker starts ${service} consent`, async ({page,context}) => {
    await context.route("https://accounts.google.com/fixture", route => route.fulfill({body:"Consent fixture"}))
    const path = service === "Gmail" ? "/api/integrations/google/gmail/start" : "/api/integrations/google-calendar/connect"
    await mockWorkspace(page,(url,route) => {
      if (url === "/api/me") return route.fulfill({json:{id:"test",name:"Test",identities:[{provider:"google",email:"user@example.test"}],preferences:{language:"en"}}})
      if (url.endsWith("/gmail") || url.endsWith("/google-calendar/status")) return route.fulfill({json:{connected:false,configured:true}})
      if (url === path) return route.fulfill({json:{authorization_url:"https://accounts.google.com/fixture",poll_token:"test",expires_at:new Date(Date.now()+60000).toISOString(),poll_interval_ms:3000}})
    })
    await page.goto("/#/settings/integrations")
    const request = page.waitForRequest(req => new URL(req.url()).pathname === path)
    await page.getByRole("region",{name:service,exact:true}).getByRole("button",{name:"Use another Google account"}).click()
    expect((await request).postDataJSON()).toEqual({choose_account:true})
  })
}
