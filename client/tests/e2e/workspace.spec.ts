import { expect, test, type APIResponse } from "@playwright/test"
import { randomUUID } from "node:crypto"

async function body<T>(response: APIResponse): Promise<T> {
  expect(response.status(), response.url()).toBeGreaterThanOrEqual(200)
  expect(response.status(), response.url()).toBeLessThan(300)
  return await response.json() as T
}

type Preferences = { language: string; hint_frequency: string; hint_types: string[]; retain_transcript: boolean }
type RecordSummary = { id: string; title?: string; name?: string }

test("sign in, save preferences and contacts, plan a meeting and review its report status", async ({ page, playwright, baseURL }) => {
  const token = process.env.E2E_ACCESS_TOKEN
  if (!token) throw new Error("Set E2E_ACCESS_TOKEN to a dedicated backend test account session")
  const api = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Authorization: `Bearer ${token}` } })
  const { preferences } = await body<{ preferences: Preferences }>(await api.get("/api/me"))
  const language = preferences.language === "ru" ? "en" : "ru"
  const stamp = randomUUID().slice(0, 12)
  const title = `E2E meeting ${stamp}`
  const revised = `${title} revised`
  const names = [`E2E Alice ${stamp}`, `E2E Sam ${stamp}`]
  const filename = `notes-${stamp}.md`
  let session: string | undefined

  try {
    const { code } = await body<{ code: string }>(await api.post("/api/auth/browser-handoff"))
    await page.goto("/?handoff=1#/settings")
    await page.getByLabel("One-time sign-in code").fill(code)
    const claim = page.waitForResponse(r => new URL(r.url()).pathname === "/api/auth/browser-handoff/claim")
    await page.getByRole("button", { name: "Sign in", exact: true }).click()
    session = ((await (await claim).json()) as { access_token: string }).access_token
    await page.getByRole("combobox", { name: "Conversation language", exact: true }).selectOption(language)
    await page.getByRole("button", { name: "Save preferences" }).click()
    await expect(page.getByText("Preferences saved.")).toBeVisible()
    await page.reload()
    await expect(page.getByRole("combobox", { name: "Conversation language", exact: true })).toHaveValue(language)
    await page.getByRole("link", { name: "People", exact: true }).click()
    for (const name of names) {
      await page.getByRole("button", { name: "Add contact", exact: true }).click()
      await page.getByLabel("Name", { exact: true }).fill(name)
      await page.getByRole("button", { name: "Save contact" }).click()
      await expect(page.getByRole("heading", { name })).toBeVisible()
    }
    await page.getByRole("link", { name: "Meetings", exact: true }).click()
    await page.getByRole("link", { name: "New meeting" }).click()
    await page.getByLabel("Title").fill(title)
    await page.getByLabel("Participant 1", { exact: true }).fill(names[0])
    await page.getByLabel(/Goals, one to three/).fill("Confirm milestone")
    await page.getByRole("button", { name: "Add material", exact: true }).click()
    await page.getByRole("button", { name: "From device" }).click()
    await page.getByLabel(/Attach text/).setInputFiles({ name: filename, mimeType: "text/markdown", buffer: Buffer.from("# Agenda\nConfirm milestone and deadline.") })
    await page.getByRole("button", { name: "Save draft" }).click()
    await expect(page.getByRole("heading", { name: title })).toBeVisible()
    await page.getByRole("link", { name: "Edit", exact: true }).click()
    await expect(page.getByLabel("Participant 1", { exact: true })).toHaveValue(names[0])
    await page.getByRole("button", { name: "Add participant" }).click()
    await page.getByLabel("Participant 2", { exact: true }).fill(names[1])
    await page.getByLabel("Title").fill(revised)
    await page.getByLabel("Context").fill("Delivery review")
    await page.getByRole("button", { name: "Save draft" }).click()
    await expect(page.getByRole("heading", { name: revised })).toBeVisible()
    await page.reload()
    await expect(page.getByRole("heading", { name: revised })).toBeVisible()
    await expect(page.getByText("Delivery review")).toBeVisible()
    await expect(page.getByText("Confirm milestone")).toBeVisible()
    await expect(page.getByText(names.join(", "), { exact: false })).toBeVisible()
    await expect(page.getByText(filename, { exact: true })).toBeVisible()

    const meeting = new URL(page.url()).hash.slice(1)
    expect(meeting).toMatch(/^\/meetings\/[\da-f-]+$/)
    const persisted = await body<{ person_ids: string[] }>(await api.get("/api" + meeting))
    const contacts = await body<{ id: string; name: string }[]>(await api.get("/api/people"))
    expect(persisted.person_ids.map(id => contacts.find(person => person.id === id)?.name)).toEqual(names)
    await page.getByRole("link", { name: "Open voice meeting" }).click()
    await expect(page.getByText(/connect your glasses/i)).toBeVisible()
    await expect(page.getByRole("button", { name: /record/i })).toHaveCount(0)

    await page.getByRole("link", { name: "Back to meeting brief" }).click()
    await page.getByRole("button", { name: "Prepare brief", exact: true }).click()
    await expect(page.getByText("Brief ready.", { exact: true })).toBeVisible({ timeout: 75_000 })
    page.once("dialog", dialog => dialog.accept())
    await page.getByRole("button", { name: "End meeting", exact: true }).click()
    await expect(page.getByLabel("Summary")).toBeVisible({ timeout: 75_000 })
    const report = await body<{report_status: string; report: {summary: string}}>(await api.get(`/api${meeting}/report`))
    expect(report.report_status).toBe("ready")
    expect(report.report.summary).toBeTruthy()
    await expect(page.getByLabel("Summary")).toHaveValue(report.report.summary)
    await page.getByRole("button", { name: "Add agreement" }).click()
    await page.getByLabel("What", { exact: true }).last().fill("Send the timeline")
    await page.getByRole("button", { name: "Review and confirm" }).click()
    await expect(page.getByText("Report confirmed.")).toBeVisible()
    await page.getByRole("link", { name: "Plan next meeting" }).click()
    await expect(page.getByLabel("Title")).toHaveValue(revised)
    await expect(page.getByLabel("Participant 2", { exact: true })).toHaveValue(names[1])
    await page.getByRole("link", { name: "People", exact: true }).click()
    await page.getByRole("link", { name: new RegExp(names[0]) }).click()
    const agreement = page.getByRole("region", { name: "Commitments", exact: true }).getByRole("listitem").filter({ hasText: "Send the timeline" })
    await agreement.getByRole("button", { name: "Mark done" }).click()
    await expect(agreement.getByRole("button", { name: "Mark done" })).toHaveCount(0)
    await page.getByRole("link", { name: "Settings", exact: true }).click()
    await page.getByRole("button", { name: "Sign out" }).click()
    await expect(page.getByRole("heading", { name: "Sign in", exact: true })).toBeVisible()
    session = undefined
  } finally {
    const cleanupErrors: string[] = []
    async function cleanup(path: string, done: () => Promise<APIResponse>) {
      try {
        const response = await done()
        if (!response.ok()) cleanupErrors.push(`${path} returned HTTP ${response.status()}`)
      } catch { cleanupErrors.push(`Could not clean up ${path}`) }
    }
    // Discover by this run's unique labels even if the UI failed between creation and navigation.
    for (const [path, field, labels] of [
      ["/api/meetings", "title", [title, revised]],
      ["/api/people", "name", names],
    ] as const) {
      try {
        const rows = await body<RecordSummary[]>(await api.get(path))
        for (const row of rows.filter(row => labels.some(label => label === row[field]))) {
          await cleanup(path, () => api.delete(`${path}/${row.id}`))
        }
      } catch { cleanupErrors.push(`Could not list ${path} for cleanup`) }
    }
    await cleanup("preferences", () => api.patch("/api/me/preferences", { data: preferences }))
    if (session) await cleanup("session", () => api.post("/api/auth/logout", { headers: { Authorization: `Bearer ${session}` } }))
    await api.dispose()
    expect(cleanupErrors).toEqual([])
  }
})
