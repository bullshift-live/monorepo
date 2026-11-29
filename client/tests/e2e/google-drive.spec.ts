import { expect, test } from "@playwright/test"
import { mockPicker } from "./drive-picker-mock"
import { mockWorkspace } from "./workspace-mock"

test("attach a selected Drive file to the current meeting and cancel the next selection", async ({ page }) => {
  const selections: unknown[] = []
  await mockWorkspace(page, (path, route) => {
    if (path === "/api/meetings") return route.fulfill({ json: [{ id: "m1", title: "Contract", type: "negotiation", person_ids: [], goals: [], scheduled_at: null, status: "draft", instructions: "" }] })
    if (path.endsWith("/drive/config")) return route.fulfill({ json: { client_id: "test", app_id: "7", api_key: "public" } })
    if (path.endsWith("/m1/google-drive")) {
      selections.push(route.request().postDataJSON())
      return route.fulfill({ json: { material_id: "doc" } })
    }
    if (path.endsWith("/materials")) return route.fulfill({ json: selections.length ? [{ id: "doc", title: "Proposal", status: "ready" }] : [] })
  })
  await mockPicker(page)
  await page.goto("/#/meetings/m1")
  await page.getByRole("button", { name: "Add material", exact: true }).click()
  await page.getByRole("button", { name: "Add from Google Drive" }).click()
  await expect(page.getByText("Proposal", { exact: false })).toBeVisible()
  await page.getByRole("button", { name: "Save materials" }).click()
  await page.getByRole("button", { name: "Add material", exact: true }).click()
  await page.getByRole("button", { name: "Add from Google Drive" }).click()
  await expect(page.getByText("Selection cancelled")).toBeVisible()
  expect(selections).toEqual([{ file_id: "file", resource_key: "resource", access_token: "temporary" }])
})

test("opens the same meeting from the companion without adding credentials to its URL", async ({ page }) => {
  await mockWorkspace(page, (path, route) => {
    if (path.endsWith("/drive/config")) return route.fulfill({ json: { client_id: "test", app_id: "7", api_key: "public" } })
    if (path === "/api/meetings") return route.fulfill({ json: [{ id: "contract", title: "Contract", type: "negotiation", person_ids: [], goals: [], scheduled_at: null, status: "draft", instructions: "" }] })
    if (path.endsWith("/browser-handoff")) return route.fulfill({ json: { code: "A1B2-C3D4" } })
  })
  await page.goto("/?simulator=1#/meetings/contract")
  await page.getByRole("button", { name: "Add material", exact: true }).click()
  await page.getByRole("button", { name: "Add from Google Drive" }).click()
  const link = page.getByRole("link", { name: "Open meeting in browser" })
  await expect(link).toBeVisible()
  const destination = new URL((await link.getAttribute("href"))!)
  expect(destination.hash).toBe("#/meetings/contract")
  expect(destination.search).toBe("?handoff=1")
  expect(destination.href).not.toContain("A1B2")
  await expect(page.getByText("A1B2-C3D4")).toBeVisible()
})

test("keeps local upload available without a Drive connection", async ({ page }) => {
  await mockWorkspace(page, (path, route) => {
    if (path.endsWith("/drive/config")) return route.fulfill({ status: 409, json: { message: "Link a Google account first" } })
  })
  const checked = page.waitForResponse(response => response.url().endsWith("/drive/config"))
  await page.goto("/#/meetings/new")
  await page.getByRole("button", { name: "Add material", exact: true }).click()
  await checked
  const chooser = page.waitForEvent("filechooser")
  await page.getByRole("button", { name: "From device" }).click()
  expect((await chooser).isMultiple()).toBe(true)
  await expect(page.getByRole("button", { name: /drive/i })).toHaveCount(0)
})

test("adds Drive files to a new meeting when the draft is saved", async ({ page }) => {
  const imported: unknown[] = []
  const meeting = { id: "m2", title: "New draft", type: "negotiation", person_ids: [], goals: [], scheduled_at: null, status: "draft", instructions: "" }
  await mockWorkspace(page, (path, route) => {
    if (path.endsWith("/drive/config")) return route.fulfill({ json: { client_id: "test", app_id: "7", api_key: "public" } })
    if (path === "/api/meetings") return route.fulfill({ json: route.request().method() === "POST" ? meeting : [meeting] })
    if (path.endsWith("/m2/google-drive")) {
      imported.push(route.request().postDataJSON())
      return route.fulfill({ json: { material_id: "attached" } })
    }
  })
  await mockPicker(page)
  await page.goto("/#/meetings/new")
  await page.getByRole("button", { name: "Add material", exact: true }).click()
  await page.getByRole("button", { name: "Add from Google Drive" }).click()
  await expect(page.getByText("Proposal", { exact: false }).first()).toBeVisible()
  await page.getByLabel("Title", { exact: true }).fill("New draft")
  await page.locator('input[name="goal"], input[aria-label*="Goal"], textarea[aria-label*="Goal"]').first().fill("Review proposal")
  await page.getByRole("button", { name: "Save draft" }).click()
  await expect(page).toHaveURL(/meetings\/m2$/)
  expect(imported).toEqual([{ file_id: "file", resource_key: "resource", access_token: "temporary" }])
})

test("companion validates and saves a new draft with staged materials before showing its Drive handoff", async ({ page }) => {
  const actions: string[] = []
  const meeting = { id: "saved-draft", title: "Review proposal", type: "negotiation", person_ids: [], goals: [{ text: "Review terms" }], status: "draft" }
  const rows: { id: string; title: string; status: string }[] = []
  await mockWorkspace(page, (path, route) => {
    if (path.endsWith("/drive/config")) return route.fulfill({ json: { client_id: "test", app_id: "7", api_key: "public" } })
    if (path === "/api/meetings") {
      if (route.request().method() === "POST") {
        actions.push("create")
        return route.fulfill({ json: meeting })
      }
      return route.fulfill({ json: actions.includes("create") ? [meeting] : [] })
    }
    if (path === "/api/meetings/saved-draft/materials") {
      if (route.request().method() === "POST") {
        actions.push("attach")
        rows.push({ id: "url", title: route.request().postDataJSON().url, status: "ready" })
      }
      return route.fulfill({ json: rows })
    }
    if (path.endsWith("/browser-handoff")) {
      actions.push("handoff")
      return route.fulfill({ json: { code: "A1B2-C3D4" } })
    }
  })
  await page.goto("/?simulator=1#/meetings/new")
  await page.getByLabel("Title", { exact: true }).fill(meeting.title)
  await page.getByRole("button", { name: "Add material", exact: true }).click()
  const drive = page.getByRole("button", { name: "Add from Google Drive" })
  await drive.click({ timeout: 5000 })
  await expect(page.getByRole("alert")).toContainText("Enter one to three different goals")
  expect(actions).toEqual([])
  await page.getByLabel("Goals, one to three, one per line").fill("Review terms")
  await page.getByRole("button", { name: "From URL" }).click()
  await page.getByLabel("Public HTTPS text or Markdown link").fill("https://example.org/terms")
  await page.getByRole("button", { name: "Add link" }).click()
  expect(actions).toEqual([])
  await drive.click()
  await expect(page.getByText("A1B2-C3D4")).toBeVisible()
  const link = page.getByRole("link", { name: "Open meeting in browser" })
  const url = new URL((await link.getAttribute("href"))!)
  expect(url.search + url.hash).toEqual("?handoff=1#/meetings/saved-draft")
  expect(actions).toEqual(["create", "attach", "handoff"])
  rows.push({ id: "drive", title: "Browser selection", status: "ready" })
  await page.evaluate(() => window.dispatchEvent(new Event("focus")))
  await expect(page.getByText("Browser selection", { exact: true })).toBeVisible()
})

test("Drive selection recovers from blocked and silent Google windows", async ({ page }) => {
  await mockWorkspace(page, (path, route) => {
    if (path.endsWith("/drive/config")) return route.fulfill({ json: { client_id: "test", app_id: "7", api_key: "public" } })
  })
  await mockPicker(page)
  await page.goto("/#/meetings/new")
  await page.clock.install()
  await page.evaluate(() => {
    const sdk = (window as unknown as { google: { accounts: { oauth2: {
      initTokenClient: (options: { error_callback: (value: { type: string }) => void }) => { requestAccessToken(): void }
    } } } }).google
    let blocked = true
    sdk.accounts.oauth2.initTokenClient = options => ({ requestAccessToken() {
      if (blocked) options.error_callback({ type: "popup_failed_to_open" })
      blocked = false
    } })
  })
  await page.getByRole("button", { name: "Add material", exact: true }).click()
  const drive = page.getByRole("button", { name: "Add from Google Drive" })
  await drive.click()
  await expect(page.getByRole("alert")).toHaveText(/Allow pop-ups/)
  await drive.click()
  await expect(drive).toBeDisabled()
  await page.clock.fastForward(120001)
  await expect(page.getByRole("alert")).toHaveText(/timed out/)
  await expect(drive).toBeEnabled()
})
