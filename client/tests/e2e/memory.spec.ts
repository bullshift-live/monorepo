import { expect, test } from "@playwright/test"
import { mockWorkspace } from "./workspace-mock"
import type { ConversationData, MemoryTurn } from "../../src/pages/MemoryPage/memory"

const contact = { id: "5b626743-e8c8-41b2-8aaa-a4f7fc5028e6", name: "Sam", notes: "" }
const tid = "31456a6e-feff-4ba9-8299-f38cea84ae02"
const summary = { id: tid, title: "SSO discussion", updated_at: "2026-11-27T12:00:00Z", person_id: contact.id }
const answer: MemoryTurn = {
  id: "first", question: "What was agreed on SSO?", status: "answered", incomplete: false,
  claims: [{ text: "Sam proposed Friday.", citations: ["msg"] }, { text: "The signed scope says Monday.", citations: ["signed"] }],
  sources: [
    { id: "msg", kind: "telegram", title: "Sam", quote: "I can do Friday.", date: "2026-11-24" },
    { id: "signed", kind: "drive", title: "Signed scope", quote: "Delivery on Monday.", href: "/knowledge?item=scope" },
  ],
}

test("a lost first response retries the same delivery and opens on a second client", async ({ page, browser }) => {
  let data: ConversationData | undefined
  const requests: { url: string; body: unknown }[] = []
  await mockWorkspace(page, (path, route) => {
    if (path === "/api/memory/threads") return route.fulfill({ json: { threads: data ? [data.thread] : [] } })
    if (path === "/api/knowledge") return route.fulfill({ json: { items: [
      { id: "scope", title: "Signed scope", kind: "document", origin: "drive", status: "ready", enabled: true },
    ] } })
    if (path === "/api/knowledge/scope") return route.fulfill({ json: { passages: [{ text: "The approved delivery date is Monday.", location: "Page 3" }] } })
    if (path.endsWith("/turns")) {
      requests.push({ url: path, body: route.request().postDataJSON() as unknown })
      data = { thread: { ...summary, id: path.split("/")[4], title: answer.question, person_id: null }, turns: [answer] }
      if (requests.length === 1) return route.abort("failed")
      return route.fulfill({ json: data })
    }
    if (path === "/api/memory/threads/" + data?.thread.id) return route.fulfill({ json: data })
  })
  await page.goto("/#/memory")
  const input = page.getByRole("textbox", { name: "Ask your memory" })
  await input.fill(answer.question)
  await input.press("Enter")
  await expect(page.getByText("Could not confirm delivery.")).toBeVisible()
  await page.getByRole("button", { name: "Retry" }).click()
  await expect(page.getByText(answer.claims[0].text)).toBeVisible()
  expect(requests).toHaveLength(2)
  expect(requests[0]).toEqual(requests[1])
  expect(requests[0].body).toMatchObject({ language: "en", question: answer.question, request_id: expect.stringMatching(/^[0-9a-f-]{36}$/) })
  await page.getByRole("button", { name: "Source 2" }).click()
  await expect(page.getByRole("listitem").filter({ hasText: "Delivery on Monday." })).toBeFocused()
  await expect(page.getByRole("link", { name: /Google Drive · Signed scope/ })).toHaveAttribute("href", "#/knowledge?item=scope")
  await page.getByRole("link", { name: /Google Drive · Signed scope/ }).click()
  await expect(page.getByText("The approved delivery date is Monday.")).toBeVisible()
  await page.goBack()
  await page.getByRole("button", { name: "New chat" }).click()
  await expect(page.getByRole("heading", { name: "Ask your memory" })).toBeVisible()
  const other = await browser.newPage()
  try {
    await mockWorkspace(other, (path, route) => {
      if (path === "/api/memory/threads") return route.fulfill({ json: { threads: [data!.thread] } })
      if (path === "/api/memory/threads/" + data?.thread.id) return route.fulfill({ json: data })
    })
    await other.goto(new URL("/#/memory", page.url()).href)
    await other.getByRole("button", { name: new RegExp(answer.question.slice(0, 10)) }).click()
    await expect(other.getByText(answer.claims[1].text)).toBeVisible()
  } finally { await other.close() }
})

test("mobile scoped history preserves scope and distinguishes partial retrieval, no evidence and withheld history", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 720 })
  await page.addInitScript(() => localStorage.setItem("workspace.interface-language", "ru"))
  const data = { thread: summary, turns: [{ ...answer, incomplete: true, unavailable_sources: ["gbrain"], claims: [{ text: "Длинный ответ. ".repeat(100), citations: ["msg"] }] }] } as ConversationData
  let failRead = true
  let filter: string | null = null
  let followup: unknown
  await mockWorkspace(page, (path, route) => {
    if (path === "/api/people") return route.fulfill({ json: [contact] })
    if (path === "/api/memory/threads") {
      filter = new URL(route.request().url()).searchParams.get("person_id")
      return route.fulfill({ json: { threads: [summary] } })
    }
    if (path.endsWith("/turns")) {
      followup = route.request().postDataJSON() as unknown
      data.turns = [{ ...answer, status: "withheld", claims: [], sources: [] }, { id: "next", question: "А сроки?", status: "no_evidence", claims: [], sources: [], incomplete: true, unavailable_sources: ["workspace", "gbrain"] }]
      return route.fulfill({ json: data })
    }
    if (path.endsWith(tid)) {
      if (failRead) return route.fulfill({ status: 503, json: {} })
      return route.fulfill({ json: data })
    }
  })
  await page.goto("/#/memory?personId=" + contact.id)
  await page.getByRole("button", { name: "Чаты", exact: true }).click()
  await page.getByRole("button", { name: /SSO discussion/ }).click()
  expect(filter).toBe(contact.id)
  await expect(page.getByText("Не удалось загрузить чат.")).toBeVisible()
  failRead = false
  await page.getByRole("button", { name: "Повторить" }).click()
  await expect(page.getByText("При подготовке этого ответа поиск был неполным в источниках: GBrain.")).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360)
  const input = page.getByRole("textbox", { name: "Спросить у памяти" })
  await expect(input).toBeInViewport()
  await page.goto("/#/memory?threadId=" + tid)
  await expect(page.getByRole("link", { name: "Sam" })).toBeVisible()
  await input.fill("А сроки?")
  await input.press("Enter")
  await expect(page.getByText("В доступных записях не нашлось подходящего источника.")).toBeVisible()
  await expect(page.getByText("Не удалось проверить все источники этого ответа.")).toBeVisible()
  await expect(page.getByText("При подготовке этого ответа поиск был неполным в источниках: Записи кабинета, GBrain.")).toBeVisible()
  await expect(page.getByText("I can do Friday.")).toHaveCount(0)
  expect(followup).toMatchObject({ question: "А сроки?", language: "ru", person_id: contact.id })
})

test("changing account clears the open answer and recent titles", async ({ page }) => {
  await mockWorkspace(page, (path, route) => {
    const second = route.request().headers().authorization === "Bearer other"
    if (path === "/api/me" && second) return route.fulfill({ json: { id: "other", name: "Other", preferences: { language: "en" } } })
    if (path === "/api/people") return route.fulfill({ json: [contact] })
    if (path === "/api/memory/threads") return route.fulfill({ json: { threads: second ? [] : [summary] } })
    if (path.endsWith(tid)) return second ? route.fulfill({ status: 404, json: {} }) : route.fulfill({ json: { thread: summary, turns: [answer] } })
  })
  await page.goto("/#/memory?threadId=" + tid)
  await expect(page.getByText("Sam proposed Friday.")).toBeVisible()
  await page.evaluate(() => {
    const key = "workspace.account.session"
    localStorage.setItem(key, "other")
    window.dispatchEvent(new StorageEvent("storage", { key, storageArea: localStorage, newValue: "other" }))
  })
  await expect(page.getByText("Could not load chat.")).toBeVisible()
  await expect(page.getByText("Sam proposed Friday.")).toHaveCount(0)
  await expect(page.getByRole("button", { name: /SSO discussion/ })).toHaveCount(0)
})

test("returning to an open thread rechecks evidence and preserves the draft", async ({ page }) => {
  let revoked = false
  await mockWorkspace(page, (path, route) => {
    if (path === "/api/people") return route.fulfill({ json: [contact] })
    if (path === "/api/memory/threads") return route.fulfill({ json: { threads: [summary] } })
    if (path.endsWith(tid)) return route.fulfill({ json: { thread: summary, turns: [
      revoked ? { ...answer, status: "withheld", claims: [], sources: [] } : answer,
    ] } })
  })
  await page.goto("/#/memory?threadId=" + tid)
  await expect(page.getByText("Sam proposed Friday.")).toBeVisible()
  const input = page.getByRole("textbox", { name: "Ask your memory" })
  await input.fill("What dates are confirmed?")
  revoked = true
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")))
  await expect(page.getByText("Memory could not verify all sources for this answer.")).toBeVisible()
  await expect(page.getByText("Sam proposed Friday.")).toHaveCount(0)
  revoked = false
  await page.getByRole("button", { name: "Recheck sources" }).click()
  await expect(page.getByText("Sam proposed Friday.")).toBeVisible()
  await expect(input).toHaveValue("What dates are confirmed?")
})

for (const width of [360, 1280]) {
  test(`only conversation history scrolls at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 640 })
    const turns = Array.from({ length: 18 }, (_, n) => ({ ...answer, id: String(n) }))
    await mockWorkspace(page, (path, route) => {
      if (path.endsWith(tid)) return route.fulfill({ json: { thread: { ...summary, person_id: null }, turns } })
      if (path === "/api/memory/threads") return route.fulfill({ json: { threads: [] } })
    })
    await page.goto("/#/memory?threadId=" + tid)
    const articles = page.getByRole("article")
    await expect(articles.last()).toBeInViewport()
    const input = page.getByRole("textbox", { name: "Ask your memory" })
    const composer = await input.boundingBox()
    await articles.first().scrollIntoViewIfNeeded()
    await expect(articles.first()).toBeInViewport()
    await expect(articles.last()).not.toBeInViewport()
    expect(await input.boundingBox()).toEqual(composer)
    expect(await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)).toBe(0)
  })
}

test("first delivery keeps the composer mounted and follow-ups preserve existing turns", async ({ page }) => {
  let reads = 0
  const turns: MemoryTurn[] = []
  await mockWorkspace(page, (path, route) => {
    if (path === "/api/memory/threads") return route.fulfill({ json: { threads: [] } })
    if (path.endsWith("/turns")) {
      const body = route.request().postDataJSON()
      turns.push({ ...answer, question: body.question, id: body.request_id })
      return route.fulfill({ json: { thread: { ...summary, id: path.split("/")[4], person_id: null }, turns } })
    }
    if (path.startsWith("/api/memory/threads/")) { reads++; return route.abort() }
  })
  await page.goto("/#/memory")
  const input = page.getByRole("textbox", { name: "Ask your memory" })
  const original = await input.elementHandle()
  await input.fill("First question")
  await input.press("Enter")
  await expect(page.getByText("Sam proposed Friday.")).toBeVisible()
  expect(await original!.evaluate(el => el.isConnected)).toBe(true)
  const first = await page.getByRole("article").first().elementHandle()
  await input.fill("Follow-up")
  await input.press("Enter")
  await expect(page.getByText("Sam proposed Friday.")).toHaveCount(2)
  expect(await first!.evaluate(el => el.isConnected)).toBe(true)
  expect(reads).toBe(0)
})

test("waiting for an answer preserves keyboard focus, the next draft and reading position", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 })
  const turns = Array.from({ length: 15 }, (_, n) => ({ ...answer, id: String(n) }))
  const thread = { ...summary, person_id: null }
  let finish!: () => void
  const gate = new Promise<void>(resolve => { finish = resolve })
  await mockWorkspace(page, (path, route) => {
    if (path === "/api/memory/threads") return route.fulfill({ json: { threads: [thread] } })
    if (path.endsWith(tid)) return route.fulfill({ json: { thread, turns } })
    if (path.endsWith("/turns")) return gate.then(() => route.fulfill({ json: { thread, turns: [
      ...turns, { ...answer, question: "New question", id: route.request().postDataJSON().request_id },
    ] } }))
  })
  await page.goto("/#/memory?threadId=" + tid)
  await expect(page.getByRole("article")).toHaveCount(15)
  const input = page.getByRole("textbox", { name: "Ask your memory" })
  await input.fill("New question")
  await input.press("Enter")
  await expect(input).toBeFocused()
  await input.fill("My next question")
  await expect(page.getByRole("button", { name: "Send question" })).toBeDisabled()
  const oldest = page.getByRole("article").first()
  await oldest.scrollIntoViewIfNeeded()
  await expect(oldest).toBeInViewport()
  finish()
  await expect(page.getByRole("button", { name: "Send question" })).toBeEnabled()
  await expect(oldest).toBeInViewport()
  await expect(input).toHaveValue("My next question")
})

test("companion history keeps titles and dates readable when the list overflows", async ({ page }) => {
  await page.setViewportSize({ width: 590, height: 640 })
  const threads = Array.from({ length: 24 }, (_, index) => ({
    ...summary, id: String(index), title: "Что можешь сказать про участника встречи " + index,
  }))
  await mockWorkspace(page, (path, route) => {
    if (path === "/api/memory/threads") return route.fulfill({ json: { threads } })
  })
  await page.goto("/?simulator=1#/memory")
  await page.getByRole("button", { name: "Chats", exact: true }).click()
  const sidebar = page.getByRole("complementary", { name: "Chats" })
  const titles = sidebar.locator("button span")
  await expect(titles).toHaveCount(threads.length)
  expect(await titles.evaluateAll(items => items.every(item =>
    item.clientHeight >= parseFloat(getComputedStyle(item).lineHeight)))).toBe(true)
  const last = titles.last()
  await last.scrollIntoViewIfNeeded()
  await expect(last).toBeInViewport()
})
