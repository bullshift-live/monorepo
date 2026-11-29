import { expect, test } from "@playwright/test"
import { mockPicker } from "./drive-picker-mock"
import { mockWorkspace } from "./workspace-mock"

for (const isNew of [true, false]) {
  test(`retains unfinished materials after a partial save on ${isNew ? "new drafts" : "meeting details"}`, async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 740 })
    const meeting = { id: "proposal", title: "Review", status: "draft", type: "negotiation", goals: [{ text: "Review quote" }], person_ids: [] }
    const library = { id: "kb1", title: "Pricing", kind: "document", enabled: true, status: "ready" }
    const rows: { id: string; title: string; status: string }[] = []
    const draftAttempts: string[] = [], fileAttempts: string[] = [], urlAttempts: string[] = []
    let drives = 0
    let ids: string[] = []
    await mockWorkspace(page, (path, route) => {
      const req = route.request()
      if (path === "/api/meetings") {
        if (req.method() === "POST") {
          draftAttempts.push(req.postDataJSON().request_id)
          if (draftAttempts.length === 1) return route.abort("connectionreset")
          return route.fulfill({ json: meeting })
        }
        return route.fulfill({ json: draftAttempts.length || !isNew ? [meeting] : [] })
      }
      if (path === "/api/meetings/proposal") return route.fulfill({ json: meeting })
      if (path === "/api/knowledge") return route.fulfill({ json: { items: [library] } })
      if (path.endsWith("/knowledge-sources")) {
        if (req.method() === "PUT") ids = req.postDataJSON().ids
        return route.fulfill({ json: { ids } })
      }
      if (path.endsWith("/drive/config")) return route.fulfill({ json: { client_id: "test", app_id: "7", api_key: "public" } })
      if (path.endsWith("/google-drive")) {
        drives++
        rows.push({ id: "drive", title: "Proposal", status: "ready" })
        return route.fulfill({ json: { material_id: "drive" } })
      }
      if (path.endsWith("/materials")) {
        if (req.method() === "GET") return route.fulfill({ json: rows })
        const file = req.headers()["content-type"].includes("multipart")
        const attempts = file ? fileAttempts : urlAttempts
        const requestId = file ? req.postDataBuffer()?.toString().match(/name="request_id"\r\n\r\n([^\r]+)/)?.[1] : req.postDataJSON().request_id
        attempts.push(requestId)
        const entry = { id: file ? "upload" : "url", title: file ? "brief.md" : req.postDataJSON().url, status: "ready" }
        if (attempts.length === 1) {
          rows.push(entry)
          return route.abort("connectionreset")
        }
        return route.fulfill({ json: entry })
      }
    })
    await mockPicker(page)
    await page.goto(isNew ? "/#/meetings/new" : "/#/meetings/proposal")
    if (isNew) {
      await page.getByLabel("Title", { exact: true }).fill("Review")
      await page.getByLabel("Goals, one to three, one per line").fill("Review quote")
    }
    await page.getByRole("button", { name: "Add material", exact: true }).click()
    await page.getByRole("button", { name: "Add from knowledge base" }).click()
    await page.getByRole("checkbox", { name: /Pricing/ }).check()
    await page.getByRole("button", { name: "From device" }).click()
    await page.locator('input[type="file"]').setInputFiles({ name: "brief.md", mimeType: "text/markdown", buffer: Buffer.from("brief") })
    await page.getByRole("button", { name: "From URL" }).click()
    await page.getByLabel("Public HTTPS text or Markdown link").fill("https://example.org/quote")
    await page.getByRole("button", { name: "Add link" }).click()
    await page.getByRole("button", { name: "Add from Google Drive" }).click()
    await expect(page.getByText("Proposal", { exact: true })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    expect(rows).toEqual([])
    expect(ids).toEqual([])
    const save = page.getByRole("button", { name: isNew ? "Save draft" : "Save materials" })
    for (const attempts of [...(isNew ? [draftAttempts] : []), fileAttempts, urlAttempts]) {
      await save.click()
      await expect.poll(() => attempts.length).toBe(1)
      await expect(page.getByRole("alert").first()).toBeVisible()
    }
    await save.click()
    await expect(page.getByRole("heading", { name: "Review", exact: true })).toBeVisible()
    await expect.poll(() => drives).toBe(1)
    const operations = isNew ? [draftAttempts, fileAttempts, urlAttempts] : [fileAttempts, urlAttempts]
    for (const attempts of operations) {
      expect(attempts[0]).toMatch(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i)
      expect(attempts).toEqual([attempts[0], attempts[0]])
    }
    expect(new Set(operations.map(attempts => attempts[0])).size).toBe(operations.length)
    await expect.poll(() => ids).toEqual(["kb1"])
    expect(rows.map(row => row.id)).toEqual(["upload", "url", "drive"])
    await page.getByRole("button", { name: "Remove Pricing", exact: true }).click()
    await page.getByRole("button", { name: "Save materials" }).click()
    await expect.poll(() => ids).toEqual([])
    await page.getByRole("button", { name: "Add material", exact: true }).click()
    await page.getByRole("button", { name: "Add from knowledge base" }).click()
    await page.getByRole("checkbox", { name: /Pricing/ }).check()
    await page.getByRole("button", { name: "Cancel", exact: true }).click()
    await expect(page.getByRole("button", { name: "Remove Pricing" })).toHaveCount(0)
    expect(ids).toEqual([])
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  })
}

test("updates a queued URL as it is fetched and indexed, and keeps finished materials read-only", async ({ page }) => {
  let status = "queued"
  await mockWorkspace(page, (path, route) => {
    if (path === "/api/meetings") return route.fulfill({ json: [{ id: "read", title: "Archive", status: "ended", type: "negotiation", goals: [], person_ids: [] }] })
    if (path === "/api/knowledge") return route.fulfill({ json: { items: [] } })
    if (path.endsWith("/materials")) {
      return route.fulfill({ json: [{ id: "a", title: "Quote", status, index_status: "ready" }] })
    }
  })
  await page.goto("/#/meetings/read")
  const row = page.getByText("Quote", { exact: true }).locator("../..")
  await expect(row).toContainText("pending")
  status = "fetching"
  await expect(row).toContainText("processing")
  status = "ready"
  await expect(row).toContainText("ready")
  await expect(page.getByRole("button", { name: "Remove Quote" })).toHaveCount(0)
  await expect(page.getByRole("button", { name: "Add material", exact: true })).toHaveCount(0)
})
