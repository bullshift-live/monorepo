import { expect, test } from "@playwright/test"
import { mockWorkspace } from "./workspace-mock"

test("resume a pending GBrain connection after reload and expire the link after authorization", async ({ page }) => {
  const connection = { id: "example", name: "Team wiki", server_url: "https://gbrain.io/mcp", status: "pending" }
  const authorize = "https://gbrain.io/oauth/authorize?state=pending"
  let otherAccount = false
  let exists = false
  await mockWorkspace(page, (path, route) => {
    if (path === "/api/me" && otherAccount) return route.fulfill({ json: {
      id: "other", name: "Other account", email: null,
      preferences: { language: "en", hint_frequency: "normal", hint_types: [], retain_transcript: false },
    } })
    if (!path.endsWith("/connections")) return
    if (route.request().method() === "POST") {
      exists = true
      return route.fulfill({ json: { connection_id: connection.id, authorization_url: authorize } })
    }
    return route.fulfill({ json: { connections: exists ? [connection] : [] } })
  })
  await page.goto("/#/settings/integrations")
  await page.getByRole("button", { name: "Add GBrain connection" }).click()
  await page.getByLabel("MCP endpoint").fill(connection.server_url)
  await page.context().route("https://gbrain.io/**", route => route.fulfill({ body: "GBrain consent" }))
  const opened = page.waitForEvent("popup")
  await page.getByRole("button", { name: "Start authorization" }).click()
  const popup = await opened
  await expect(popup).toHaveURL(authorize)
  const link = page.getByRole("link", { name: "Authorize in GBrain" })
  await expect(link).toHaveAttribute("href", authorize)
  await page.reload()
  await expect(link).toHaveAttribute("href", authorize)
  const progress = page.getByRole("region", { name: "GBrain" }).getByRole("status").filter({ hasText: "Waiting for authorization…" })
  await expect(progress).toBeVisible()
  otherAccount = true
  await page.reload()
  await expect(page.getByText("To restart authorization, disconnect this connection and add it again.")).toBeVisible()
  await expect(link).toHaveCount(0)
  otherAccount = false
  await page.reload()
  await expect(link).toHaveAttribute("href", authorize)
  const reopened = page.waitForEvent("popup")
  await link.click()
  const resumed = await reopened
  await expect(resumed).toHaveURL(authorize)
  connection.status = "connected"
  await expect(page.getByRole("region", { name: "GBrain" }).getByText("Connected", { exact: true })).toBeVisible()
  await expect(progress).toHaveCount(0)
  await expect.poll(() => resumed.isClosed()).toBe(true)
  expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain("gbrain.io/oauth")
  connection.status = "pending"
  await page.reload()
  await expect(page.getByText("To restart authorization, disconnect this connection and add it again.")).toBeVisible()
  await expect(link).toHaveCount(0)
})
