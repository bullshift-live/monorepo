import { expect, test } from "@playwright/test"
import { randomUUID } from "node:crypto"

test("separate browser sessions synchronize workspace changes without navigation", async ({ browser, playwright, baseURL }) => {
  const token = process.env.E2E_ACCESS_TOKEN
  test.skip(!token, "Requires a dedicated backend test account")
  test.setTimeout(35_000)
  const api = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Authorization: `Bearer ${token}` } })
  const web = await browser.newContext({ baseURL })
  const companion = await browser.newContext({ baseURL, viewport: { width: 390, height: 800 } })
  const first = await web.newPage()
  const second = await companion.newPage()
  const chat = randomUUID()
  let meetingId: string | undefined
  let contactId: string | undefined
  let ruleId: string | undefined
  const { preferences } = await (await api.get("/api/me")).json()
  const originalNotifications = await (await api.get("/api/glasses/notification-preferences")).json()
  const stamp = randomUUID().slice(0, 8)
  const title = "Sync meeting " + stamp
  const contact = "Sync contact " + stamp
  const rule = "Sync rule " + stamp
  async function signIn(page: typeof first, route: string) {
    const codeResponse = await api.post("/api/auth/browser-handoff")
    expect(codeResponse.ok(), await codeResponse.text()).toBeTruthy()
    const { code } = await codeResponse.json()
    await page.goto("/?handoff=1#/" + route)
    await page.getByLabel("One-time sign-in code").fill(code)
    const feed = page.waitForResponse(response => new URL(response.url()).pathname === "/api/workspace/events" && response.ok())
    await page.getByRole("button", { name: "Sign in", exact: true }).click()
    await feed
  }

  try {
    await signIn(first, "meetings")
    await signIn(second, "meetings")
    const app = await second.evaluateHandle(() => document.documentElement)
    await first.getByRole("link", { name: "New meeting" }).click()
    await first.getByLabel("Title").fill(title)
    await first.getByLabel(/Goals, one to three/).fill("Agree on next steps")
    const created = first.waitForResponse(response => new URL(response.url()).pathname === "/api/meetings"
      && response.request().method() === "POST" && response.ok())
    await first.getByRole("button", { name: "Save draft" }).click()
    meetingId = (await (await created).json()).id
    await expect(second.getByText(title, { exact: true })).toBeVisible()
    expect(await app.evaluate(node => node === document.documentElement)).toBe(true)
    await second.getByText(title, { exact: true }).click()
    await second.getByRole("link", { name: "Edit", exact: true }).click()
    await second.getByLabel("Title").fill("Unsaved local edit")
    const updated = await api.patch(`/api/meetings/${meetingId}`, { data: { title: title + " revised" } })
    expect(updated.ok()).toBeTruthy()
    await expect(first.getByRole("heading", { name: title + " revised" })).toBeVisible()
    await expect(second.getByLabel("Title")).toHaveValue("Unsaved local edit")

    await second.getByRole("link", { name: "People", exact: true }).click()
    const createdContact = await api.post("/api/people", { data: { name: contact } })
    expect(createdContact.ok()).toBeTruthy()
    contactId = (await createdContact.json()).id
    await expect(second.getByRole("link", { name: contact })).toBeVisible()

    await second.getByRole("link", { name: "Settings", exact: true }).click()
    const conversationLanguage = second.getByRole("combobox", { name: "Conversation language", exact: true })
    await expect(conversationLanguage).toHaveValue(preferences.language)
    const language = preferences.language === "ru" ? "en" : "ru"
    const frequency = preferences.hint_frequency === "rare" ? "normal" : "rare"
    await second.getByLabel("Hint frequency").selectOption(frequency)
    expect((await api.patch("/api/me/preferences", { data: { language } })).ok()).toBeTruthy()
    await expect(conversationLanguage).toHaveValue(language)
    await expect(second.getByLabel("Hint frequency")).toHaveValue(frequency)
    const glassesNotices = second.getByRole("switch", { name: "Notifications on glasses" })
    await expect(glassesNotices).toBeChecked({ checked: originalNotifications.enabled })
    expect((await api.patch("/api/glasses/notification-preferences", { data: { enabled: !originalNotifications.enabled } })).ok()).toBeTruthy()
    await expect(glassesNotices).toBeChecked({ checked: !originalNotifications.enabled })

    await second.getByRole("link", { name: "Knowledge base", exact: true }).click()
    await second.getByRole("tab", { name: /^Rules/ }).click()
    const createdRule = await api.post("/api/knowledge", { data: { kind: "rule", title: rule, condition: "request" } })
    expect(createdRule.ok(), await createdRule.text()).toBeTruthy()
    ruleId = (await createdRule.json()).id
    await expect(second.getByText(rule, { exact: true })).toBeVisible()

    await second.getByRole("link", { name: "Memory", exact: true }).click()
    const question = "Which facts are recorded for " + stamp + "?"
    const createdTurn = await api.post(`/api/memory/threads/${chat}/turns`, { data: {
      question, language: "en", request_id: randomUUID(),
    } })
    expect(createdTurn.ok(), await createdTurn.text()).toBeTruthy()
    const recent = second.getByRole("complementary", { name: "Chats" })
    const chats = second.getByRole("button", { name: "Chats", exact: true })
    if (await chats.isVisible()) await chats.click()
    await recent.getByRole("button", { name: new RegExp(stamp) }).click()
    const conversation = second.getByRole("region", { name: "Ask your memory" })
    await expect(conversation.getByText(question, { exact: true })).toBeVisible()
    const followUp = "Can you summarize?"
    expect((await api.post(`/api/memory/threads/${chat}/turns`, { data: {
      question: followUp, language: "en", request_id: randomUUID(),
    } })).ok()).toBeTruthy()
    await expect(conversation.getByText(followUp, { exact: true })).toBeVisible()
    await expect(conversation.getByText(question, { exact: true })).toBeVisible()

    expect((await api.delete(`/api/meetings/${meetingId}`)).ok()).toBeTruthy()
    meetingId = undefined
    await expect(first.getByRole("heading", { name: "Meeting unavailable" })).toBeVisible()
  } finally {
    await Promise.all([web.close(), companion.close()])
    if (meetingId) await api.delete(`/api/meetings/${meetingId}`)
    if (contactId) await api.delete(`/api/people/${contactId}`)
    if (ruleId) await api.patch(`/api/knowledge/${ruleId}`, { data: { enabled: false } })
    await api.patch("/api/me/preferences", { data: { language: preferences.language } })
    await api.patch("/api/glasses/notification-preferences", { data: { enabled: originalNotifications.enabled } })
    await api.dispose()
  }
})
