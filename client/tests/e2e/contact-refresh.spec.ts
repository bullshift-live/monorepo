import { expect, test } from "@playwright/test"
import { mockWorkspace } from "./workspace-mock"

test("retry a failed refresh after creating a contact without repeating the write", async ({ page }) => {
  const person = { id: "contact", name: "Taylor", notes: "" }
  let writes = 0
  let failRefresh = false
  await mockWorkspace(page, (path, route) => {
    if (path === "/api/people" && route.request().method() === "POST") {
      writes++
      failRefresh = true
      return route.fulfill({ json: person })
    }
    if (path === "/api/meetings" && failRefresh) {
      failRefresh = false
      return route.fulfill({ status: 503, json: { detail: "Temporarily unavailable" } })
    }
    if (path === "/api/people") return route.fulfill({ json: writes ? [person] : [] })
    if (path === "/api/people/contact") return route.fulfill({ json: { ...person, recent_reports: [], open_commitments: [] } })
  })
  await page.goto("/#/people")
  await page.getByRole("button", { name: "Add contact" }).click()
  await page.getByLabel("Name", { exact: true }).fill(person.name)
  await page.getByRole("button", { name: "Save contact" }).click()
  await expect(page.getByRole("alert")).toBeVisible()
  await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible()
  await page.getByRole("button", { name: "Retry", exact: true }).click()
  await expect(page).toHaveURL(/#\/people\/contact$/)
  await expect(page.getByRole("heading", { name: person.name })).toBeVisible()
  expect(writes).toBe(1)
})
