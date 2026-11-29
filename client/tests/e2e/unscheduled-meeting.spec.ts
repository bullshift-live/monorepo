import { expect, test } from "@playwright/test"
import { mockWorkspace } from "./workspace-mock"

test("edit an unscheduled meeting, validate a partial schedule and remove an existing schedule", async ({ page }) => {
  let meeting = { id: "draft", title: "Weekly", type: "negotiation", person_ids: [], goals: [{ id: "g", text: "Plan", status: "open" }],
    instructions: "", status: "draft", scheduled_at: null as string | null }
  let writes = 0
  await mockWorkspace(page, (path, route) => {
    if (path === "/api/meetings") return route.fulfill({ json: [meeting] })
    if (path === "/api/meetings/draft" && route.request().method() === "PATCH") {
      const data = route.request().postDataJSON()
      writes++
      expect(data.scheduled_at).toBeNull()
      meeting = { ...meeting, title: data.title, scheduled_at: data.scheduled_at }
      return route.fulfill({ json: meeting })
    }
  })
  await page.goto("/#/meetings/draft/edit")
  await page.getByLabel("Title").fill("Renamed")
  await page.getByLabel("Time", { exact: true }).fill("14:00")
  await page.getByRole("button", { name: "Save draft" }).click()
  await expect(page.getByRole("alert")).toHaveText("Enter both a date and a time, or leave both empty.")
  expect(writes).toBe(0)
  await page.getByLabel("Time", { exact: true }).fill("")
  await page.getByRole("button", { name: "Save draft" }).click()
  await expect(page.getByRole("heading", { name: "Renamed" })).toBeVisible()
  expect(writes).toBe(1)
  meeting.scheduled_at = "2035-01-02T13:00:00Z"
  await page.reload()
  await page.getByRole("link", { name: "Edit", exact: true }).click()
  await expect(page.getByLabel("Date", { exact: true })).toHaveValue("2035-01-02")
  await page.getByLabel("Date", { exact: true }).fill("")
  await page.getByLabel("Time", { exact: true }).fill("")
  await page.getByRole("button", { name: "Save draft" }).click()
  await expect(page.getByRole("heading", { name: "Renamed" })).toBeVisible()
  expect(writes).toBe(2)
})
