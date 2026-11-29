import { expect, test } from "@playwright/test"
import type { KnowledgeItem } from "../../src/features/knowledge/types"
import { mockWorkspace } from "./workspace-mock"
import { mockPicker } from "./drive-picker-mock"

for (const width of [320, 1280]) {
  test(`library upload, excerpts, search, rules and decisions at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 })
    const items: KnowledgeItem[] = []
    await mockWorkspace(page, (path, route) => {
      const req = route.request()
      if (path === "/api/people") return route.fulfill({ json: [{ id: "sam", name: "Sam Lee", notes: "" }] })
      if (path === "/api/knowledge/upload") {
        expect(req.postDataBuffer()?.toString()).toContain('name="file"; filename="Notes.txt"')
        items.push({ id: "document", title: "Notes.txt", origin: "upload", kind: "document", status: "ready", enabled: true, passage_count: 1 })
        return route.fulfill({ json: items[0] })
      }
      if (path === "/api/knowledge/document") {
        if (req.method() === "PATCH") items[0].enabled = req.postDataJSON().enabled
        return route.fulfill({ json: { ...items[0], passages: [{ text: "A signed scope is required. ".repeat(400), location: "Paragraph 1" }] } })
      }
      if (path === "/api/knowledge") {
        if (req.method() === "POST") {
          const body = req.postDataJSON()
          items.push({ id: body.kind + items.length, enabled: true, status: "ready", ...body })
          return route.fulfill({ json: items.at(-1) })
        }
        return route.fulfill({ json: { items } })
      }
    })
    await page.goto("/#/meetings")
    await page.getByRole("link", { name: "Knowledge base" }).click()
    await expect(page.getByText("No documents yet.")).toBeVisible()
    await page.locator('input[type=file]').setInputFiles({ name: "Notes.txt", mimeType: "text/plain", buffer: Buffer.from("A signed scope is required.") })
    const documentButton = page.getByRole("button", { name: /Notes.txt/ })
    await expect(documentButton).toHaveAttribute("aria-expanded", "false")
    await documentButton.click()
    const reader = page.getByRole("region", { name: "What the lens can quote" })
    await reader.focus()
    const pageOffset = await page.evaluate(() => window.scrollY)
    await page.keyboard.press("PageDown")
    await expect.poll(() => reader.evaluate(element => element.scrollTop)).toBeGreaterThan(0)
    expect(await page.evaluate(() => window.scrollY)).toBe(pageOffset)
    await expect(reader.getByText("Paragraph 1")).toBeAttached()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
    await expect(page.locator("main")).toHaveCount(1)
    const toggle = page.getByRole("switch", { name: "Use Notes.txt in hints" })
    await toggle.click()
    await expect(toggle).not.toBeChecked()
    await page.reload()
    await expect(toggle).not.toBeChecked()
    await expect(documentButton).toHaveAttribute("aria-expanded", "false")
    await documentButton.click()
    await documentButton.click()
    await expect(reader).toHaveCount(0)
    await page.goto("/#/knowledge?item=document")
    await expect(reader).toContainText("A signed scope is required.")
    await page.goto("/#/knowledge")
    await page.getByRole("searchbox").fill("missing")
    await expect(page.getByText("No matching items.")).toBeVisible()
    await page.getByRole("searchbox").fill("")
    await page.getByRole("tab", { name: /Documents/ }).focus()
    await page.keyboard.press("ArrowRight")
    await expect(page.getByRole("tab", { name: /Rules/ })).toBeFocused()
    await page.getByLabel("New rule").fill("Ask about the budget")
    await page.getByRole("combobox", { name: "For", exact: true }).selectOption("sam")
    await page.getByRole("combobox", { name: "Remind" }).selectOption("request")
    await page.getByRole("button", { name: "Add rule" }).click()
    await expect(page.getByRole("listitem").getByText("Only when I ask")).toBeVisible()
    expect(items[1]).toMatchObject({ kind: "rule", person_id: "sam", condition: "request" })
    await page.getByRole("tab", { name: /Decisions/ }).click()
    await page.getByLabel("What was agreed").fill("Review every Friday")
    await page.getByRole("combobox", { name: "With" }).selectOption("sam")
    await page.getByLabel("Date").fill("2026-11-17")
    await page.getByRole("button", { name: "Add decision" }).click()
    await expect(page.getByText("Not quoted without a source")).toBeVisible()
    expect(items[2]).toMatchObject({ kind: "decision", person_id: "sam", date: "2026-11-17" })
    expect(items[2].source_id).toBeUndefined()
    await page.getByLabel("What was agreed").fill("Sign the scope first")
    await page.getByRole("combobox", { name: "With" }).selectOption("sam")
    await page.getByRole("combobox", { name: "Source" }).selectOption("document")
    await page.getByRole("button", { name: "Add decision" }).click()
    await expect(page.getByRole("listitem").filter({ hasText: "Sign the scope first" }).getByText("Notes.txt")).toBeVisible()
    expect(items[3]).toMatchObject({ source_id: "document", person_id: "sam" })
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
  })
}

test("shows localized loading, errors, retry and processing statuses", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("workspace.interface-language", "ru"))
  let ready!: () => void
  const waiting = new Promise<void>(resolve => { ready = resolve })
  let failed = true
  await mockWorkspace(page, (path, route) => {
    if (path !== "/api/knowledge") return
    if (failed) {
      return waiting.then(() => route.fulfill({ status: 503, json: { message: "Temporary failure" } }))
    }
    return route.fulfill({ json: { items: [
      { id: "p", title: "Reading.txt", kind: "document", enabled: true, status: "processing" },
      { id: "f", title: "Bad.pdf", kind: "document", enabled: true, status: "failed" },
    ] } })
  })
  await page.goto("/#/knowledge")
  await expect(page.getByText("Загрузка базы знаний…")).toBeVisible()
  ready()
  await expect(page.getByRole("alert")).toBeVisible()
  failed = false
  await page.getByRole("alert").getByRole("button").click()
  await expect(page.getByText("Обработка", { exact: true })).toBeVisible()
  await expect(page.getByText("Ошибка обработки", { exact: true })).toBeVisible()
})

test("imports the chosen Drive file into the library", async ({ page }) => {
  const imports: unknown[] = []
  await mockWorkspace(page, (path, route) => {
    if (path.endsWith("/drive/config")) return route.fulfill({ json: { client_id: "test", app_id: "7", api_key: "test" } })
    if (path === "/api/knowledge/drive") {
      imports.push(route.request().postDataJSON())
      return route.fulfill({ json: {} })
    }
    if (path === "/api/knowledge") return route.fulfill({ json: { items: imports.length ? [
      { id: "drive", title: "Proposal", origin: "drive", kind: "document", enabled: true, status: "processing" },
    ] : [] } })
  })
  await mockPicker(page)
  await page.goto("/#/knowledge")
  await page.getByRole("button", { name: "From Google Drive" }).click()
  await expect(page.getByText("Proposal")).toBeVisible()
  expect(imports).toEqual([{ file_id: "file", resource_key: "resource", access_token: "temporary" }])
})

test("links verified call and Telegram excerpts to decisions for the selected person", async ({ page }) => {
  const items: KnowledgeItem[] = []
  const saved: unknown[] = []
  await mockWorkspace(page, (path, route) => {
    const request = route.request()
    if (path === "/api/people") return route.fulfill({ json: [
      { id: "sam", name: "Sam", notes: "" }, { id: "alex", name: "Alex", notes: "" },
    ] })
    if (path === "/api/knowledge/decision-sources") {
      const params = new URL(request.url()).searchParams
      const kind = params.get("kind")
      const sam = params.get("person_id") === "sam"
      const found = sam && (kind === "call" || params.get("q") === "Monday")
      return route.fulfill({ json: { sources: found ? [{
        id: kind + "-ref", title: kind === "call" ? "Planning" : "Ops chat",
        excerpt: kind === "call" ? "Launch on Friday." : "New deadline is Monday.",
      }] : [] } })
    }
    if (path === "/api/knowledge") {
      if (request.method() === "POST") {
        const body = request.postDataJSON()
        saved.push(body)
        items.push({ ...body, id: String(items.length), enabled: true, status: "ready",
          source_title: body.source_kind === "call" ? "Planning" : "Ops chat" })
      }
      return route.fulfill({ json: { items } })
    }
  })
  await page.setViewportSize({ width: 320, height: 800 })
  await page.goto("/#/knowledge")
  await page.getByRole("tab", { name: /Decisions/ }).click()
  const who = page.getByRole("combobox", { name: "With", exact: true })
  const source = page.getByRole("combobox", { name: "Source", exact: true })
  await who.selectOption("sam")
  await source.selectOption("call")
  await page.getByRole("combobox", { name: "Call excerpt" }).selectOption("call-ref")
  await who.selectOption("alex")
  await expect(source).toHaveValue("")
  await who.selectOption("sam")
  await source.selectOption("call")
  await page.getByRole("combobox", { name: "Call excerpt" }).selectOption("call-ref")
  await page.getByLabel("What was agreed").fill("Launch Friday")
  await page.getByRole("button", { name: "Add decision" }).click()
  await expect(page.getByText("Prior call · Planning")).toBeVisible()
  await who.selectOption("sam")
  await source.selectOption("telegram")
  await expect(page.getByText("No matching sources.")).toBeVisible()
  await page.getByRole("textbox", { name: "Search evidence" }).fill("Monday")
  await page.getByRole("button", { name: "Search", exact: true }).click()
  await page.getByRole("combobox", { name: "Telegram message" }).selectOption("telegram-ref")
  await expect(page.getByRole("blockquote")).toContainText("New deadline is Monday.")
  await page.getByLabel("What was agreed").fill("Confirm Monday")
  await page.getByRole("button", { name: "Add decision" }).click()
  await expect(page.getByText("Telegram · Ops chat")).toBeVisible()
  expect(saved).toMatchObject([
    { person_id: "sam", source_kind: "call", source_ref: "call-ref" },
    { person_id: "sam", source_kind: "telegram", source_ref: "telegram-ref" },
  ])
  expect(saved.every(body => !Object.hasOwn(body as object, "source_id"))).toBe(true)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
})

test("a library switch shows the pending choice and rolls back a failed save", async ({ page }) => {
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  await mockWorkspace(page, (path, route) => {
    if (path === "/api/knowledge") return route.fulfill({ json: { items: [
      { id: "notes", title: "Notes", kind: "document", enabled: true, status: "ready" },
    ] } })
    if (path === "/api/knowledge/notes" && route.request().method() === "PATCH")
      return pending.then(() => route.fulfill({ status: 503, json: { message: "Save failed" } }))
    if (path === "/api/knowledge/notes") return route.fulfill({ json: { passages: [] } })
  })
  await page.goto("/#/knowledge")
  const toggle = page.getByRole("switch", { name: "Use Notes in hints" })
  await toggle.click()
  try {
    await expect(toggle).toBeDisabled()
    await expect(toggle).not.toBeChecked({ timeout: 1000 })
  } finally { release() }
  await expect(toggle).toBeChecked()
  await expect(toggle).toBeEnabled()
  await expect(page.getByRole("alert")).toBeVisible()
})
