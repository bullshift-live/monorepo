import { expect, test } from "@playwright/test"
import { mockWorkspace } from "./workspace-mock"

test.use({ timezoneId: "UTC" })

test("a Gmail-only user can schedule and accept a meeting suggestion", async ({ page }) => {
  const path = "/api/meeting-suggestions"
  let accepted = false
  await mockWorkspace(page, (url, route) => {
    if (url === "/api/integrations/telegram") return route.fulfill({ json: { status: "disconnected" } })
    if (url === "/api/integrations/google/gmail") return route.fulfill({ json: { connected: true } })
    const snapshot = { suggestions: accepted ? [] : [{
      id: "example", source: "gmail", title: "Project call", contact_name: "Taylor", proposed_scheduled_at: null,
    }] }
    if (url === path) return route.fulfill({ json: snapshot })
    if (url === path + "/stream") return route.fulfill({
      contentType: "text/event-stream", body: "event: suggestions\ndata: " + JSON.stringify(snapshot) + "\n\n",
    })
    if (url === path + "/example/accept") {
      expect(route.request().postDataJSON()).toEqual({ confirmed_scheduled_at: "2030-01-08T15:00:00.000Z" })
      accepted = true
      return route.fulfill({ json: { meeting_id: "created" } })
    }
  })
  await page.goto("/#/meetings")
  const panel = page.getByRole("region", { name: "Meeting suggestions" })
  await expect(panel.getByText("Gmail · Taylor")).toBeVisible()
  await panel.getByLabel("Date and time").fill("2030-01-08T15:00")
  await panel.getByRole("button", { name: "Accept" }).click()
  await expect(panel.getByRole("link", { name: "Project call" })).toHaveAttribute("href", "#/meetings/created")
  await expect(panel.getByRole("button", { name: "Accept" })).toHaveCount(0)
})
