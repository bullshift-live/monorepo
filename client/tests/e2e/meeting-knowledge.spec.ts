import { expect, test } from "@playwright/test"
import { mockWorkspace } from "./workspace-mock"

test("draft selections survive reload and the picker enforces a shared ten-source limit", async ({ page }) => {
  const meeting = { id: "kb-meeting", type: "negotiation", title: "Review", instructions: "",
    goals: [{ text: "Review quote" }], status: "draft", person_ids: [], scheduled_at: null }
  const kinds = ["document", "rule", "decision", "gbrain"]
  const items = Array.from({ length: 11 }, (_, i) => ({ id: String(i), title: "Source " + i,
    kind: kinds[i % kinds.length], connection_id: i % 4 === 3 ? "c1" : null, enabled: i !== 1, status: "ready" }))
  let ids: string[] = []
  await mockWorkspace(page, (path, route) => {
    if (path.endsWith("/connections")) return route.fulfill({ json: { connections: [{ id: "c1", name: "Workspace", status: "connected" }] } })
    if (path === "/api/meetings") return route.fulfill({ json: [meeting] })
    if (path === "/api/meetings/kb-meeting") return route.fulfill({ json: meeting })
    if (path === "/api/knowledge") return route.fulfill({ json: { items } })
    if (path.endsWith("/knowledge-sources")) {
      if (route.request().method() === "PUT") ids = route.request().postDataJSON().ids
      return route.fulfill({ json: { ids } })
    }
  })
  await page.goto("/#/meetings/kb-meeting/edit")
  await expect(page.getByRole("heading", { name: "Edit meeting" })).toBeVisible()
  const picker = page.getByRole("region", { name: "Sources from knowledge base" })
  await expect(picker).toHaveCount(0)
  await page.getByRole("button", { name: "Add material", exact: true }).click()
  await page.getByRole("button", { name: /Add from knowledge base/ }).click()
  const choices = page.getByRole("group", { name: "Add from knowledge base" }).getByRole("checkbox")
  await expect(choices).toHaveCount(11)
  for (const row of (await choices.all()).slice(0, 10)) await row.check()
  await expect(choices.last()).toBeDisabled()
  await page.getByRole("button", { name: "Save draft" }).click()
  await expect(page).toHaveURL(/kb-meeting$/)
  expect(ids).toHaveLength(10)
  await page.reload()
  await page.goto("/#/meetings/kb-meeting/edit")
  await expect(page.getByRole("heading", { name: "Edit meeting" })).toBeVisible()
  await expect(picker.getByText("10 / 10")).toBeVisible()
  await expect(picker.getByText(/Hints disabled/)).toBeVisible()
  await picker.getByRole("button", { name: "Remove Source 1", exact: true }).click()
  await page.getByRole("button", { name: "Add material", exact: true }).click()
  await page.getByRole("button", { name: /Add from knowledge base/ }).click()
  await page.getByLabel("Search the knowledge base").fill("Source 10")
  await expect(choices).toHaveCount(1)
  await choices.check()
  await page.getByRole("button", { name: "Save draft" }).click()
  await expect(page).toHaveURL(/kb-meeting$/)
  expect(ids).toContain("10")
  expect(ids).not.toContain("1")
})

test("saves the selected page after import and keeps it distinct from a page on another connection", async ({ page }) => {
  const connections = ["first", "second"].map(id => ({ id, name: id, status: "connected" }))
  const items = [{ id: "old", kind: "gbrain", title: "Pricing", status: "ready", enabled: true, connection_id: "first", page_ref: "same" },
    { id: "lost", kind: "gbrain", title: "Old pricing", status: "ready", enabled: true, connection_id: "gone", page_ref: "other" }]
  const meeting = { id: "created", title: "Discuss pricing", instructions: "", type: "negotiation", status: "draft", goals: [{ text: "Review" }], person_ids: [], scheduled_at: null }
  let created = false
  let ids: string[] = []
  let finish!: () => void
  const importing = new Promise<void>(resolve => { finish = resolve })
  await mockWorkspace(page, (path, route) => {
    const request = route.request()
    if (path === "/api/knowledge") return route.fulfill({ json: { items } })
    if (path.endsWith("/connections")) return route.fulfill({ json: { connections } })
    if (path.endsWith("/gbrain/search")) return route.fulfill({ json: { pages: [{ id: "same", title: "Pricing" }] } })
    if (path.endsWith("/knowledge/gbrain")) {
      expect(request.postDataJSON()).toEqual({ connection_id: "second", page_id: "same", query: "Pricing" })
      const item = { ...items[0], id: "new", connection_id: "second" }
      return importing.then(() => { items.push(item); return route.fulfill({ json: item }) })
    }
    if (path === "/api/meetings") {
      if (request.method() === "POST") {
        expect(request.postDataJSON().scheduled_at).toBeNull()
        created = true
        return route.fulfill({ json: meeting })
      }
      return route.fulfill({ json: created ? [meeting] : [] })
    }
    if (path === "/api/meetings/created") return route.fulfill({ json: meeting })
    if (path.endsWith("/knowledge-sources")) {
      if (request.method() === "PUT") ids = request.postDataJSON().ids
      return route.fulfill({ json: { ids } })
    }
  })
  await page.goto("/#/meetings/new")
  await expect(page.getByLabel("Date", { exact: true })).toHaveValue("")
  await expect(page.getByLabel("Time", { exact: true })).toHaveValue("")
  await page.getByRole("textbox", { name: "Title", exact: true }).fill(meeting.title)
  await page.getByLabel("Goals, one to three, one per line").fill("Review")
  const picker = page.getByRole("region", { name: "Sources from knowledge base" })
  await page.getByRole("button", { name: "Add material", exact: true }).click()
  await page.getByRole("button", { name: /Add from knowledge base/ }).click()
  await page.getByLabel("Search the knowledge base").fill("Pricing")
  await expect(page.getByRole("group", { name: "Add from knowledge base" }).getByRole("checkbox")).toHaveCount(1)
  await page.getByRole("group", { name: "Add from knowledge base" }).getByRole("checkbox").check()
  await page.getByRole("button", { name: "Search pages in first" }).click()
  await expect(page.getByRole("button", { name: "Add page Pricing" })).toHaveCount(0)
  await page.getByRole("combobox", { name: "GBrain connection" }).selectOption("second")
  await page.getByRole("button", { name: "Search pages in second" }).click()
  await page.getByRole("button", { name: "Add page Pricing" }).click()
  const save = page.getByRole("button", { name: "Save draft" })
  await expect(save).toBeDisabled()
  finish()
  await expect(picker.getByText("2 / 10")).toBeVisible()
  await save.click()
  await expect(page).toHaveURL(/meetings\/created$/)
  expect(ids).toEqual(["old", "new"])
  await page.goto("/#/meetings/created/edit")
  await expect(picker.getByText("2 / 10")).toBeVisible()
})
