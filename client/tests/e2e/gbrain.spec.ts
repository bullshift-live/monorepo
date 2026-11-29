import { test, expect } from "@playwright/test"
import { randomUUID } from "node:crypto"

test("authorize a GBrain source, select it for a brief and open its citation", async ({ page, baseURL, playwright }) => {
  const token = process.env.E2E_ACCESS_TOKEN
  if (!token) throw new Error("A dedicated E2E account is required")
  const api = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Authorization: "Bearer " + token } })
  const id = randomUUID()
  const title = "GBrain review " + id
  const server = "https://brain.example/mcp"
  const connection = { id, name: "Team wiki", server_url: server, status: "pending" }
  let exists = false
  let selected: string[] = []
  let prepared = false
  let meetingPath: string | undefined
  try {
    await page.addInitScript(value => sessionStorage.setItem("workspace.account.session", value), token)
    await page.route("**/api/integrations/mcp/connections", async route => {
      if (route.request().method() === "POST") {
        expect(route.request().postDataJSON()).toEqual({ name: "Team wiki", server_url: server })
        exists = true
        await route.fulfill({ json: { connection_id: id, authorization_url: "https://brain.example/authorize" } })
      } else await route.fulfill({ json: { connections: exists ? [connection] : [] } })
    })
    await page.route("**/api/meetings/*/mcp-sources", async route => {
      if (route.request().method() === "PUT") {
        selected = route.request().postDataJSON().connection_ids
      }
      await route.fulfill({ json: { sources: selected.includes(id) ? [connection] : [] } })
    })
    await page.route("**/api/meetings/*/prepare", async route => {
      expect(selected).toEqual([id])
      prepared = true
      await route.fulfill({ status: 202, json: { status: "processing" } })
    })
    await page.route("**/api/meetings/*/briefing", route => route.fulfill({ json: prepared ? {
      status: "ready", briefing: {
        questions: [{ text: "Check signed terms", source_ids: ["mcp_1"] }],
        red_lines: [], expected_objections: [], key_arguments: [],
        source_statuses: [{ connection_id: id, server_name: "Team wiki", status: "ready" }],
        sources: [{ id: "mcp_1", server_name: "Team wiki", title: "Contract", excerpt: "Warranty terms", url: "https://brain.example/contract" }],
      },
    } : { status: "not_started" } }))
    await page.goto("/#/settings/integrations")
    await page.getByRole("button", { name: "Add GBrain connection" }).click()
    await page.getByLabel("Connection name").fill("Team wiki")
    await page.getByLabel("MCP endpoint").fill(server)
    await page.getByRole("button", { name: "Start authorization" }).click()
    await expect(page.getByRole("link", { name: "Authorize in GBrain" })).toHaveAttribute("href", "https://brain.example/authorize")
    connection.status = "connected"
    await expect(page.getByRole("region", { name: "GBrain" }).getByText("Connected", { exact: true })).toBeVisible()
    await page.getByRole("link", { name: "Meetings", exact: true }).click()
    await page.getByRole("link", { name: "New meeting" }).click()
    await page.getByLabel("Title").fill(title)
    await page.getByLabel(/Goals, one to three/).fill("Review terms")
    await page.getByLabel("Team wiki").check()
    await page.getByRole("button", { name: "Prepare me" }).click()
    await expect(page.getByRole("heading", { name: title })).toBeVisible()
    meetingPath = "/api" + new URL(page.url()).hash.slice(1)
    await page.getByText("Team wiki · Contract", { exact: true }).click()
    await expect(page.getByText("Warranty terms")).toBeVisible()
    await expect(page.getByRole("link", { name: "Open source document" })).toHaveAttribute("href", "https://brain.example/contract")
    await page.getByRole("link", { name: "Edit", exact: true }).click()
    await expect(page.getByLabel("Team wiki")).toBeChecked()
    await page.getByLabel("Team wiki").uncheck()
    await page.getByRole("button", { name: "Save draft" }).click()
    await expect(page.getByRole("heading", { name: title })).toBeVisible()
    expect(selected).toEqual([])
  } finally {
    if (meetingPath) await api.delete(meetingPath)
    await api.dispose()
  }
})
