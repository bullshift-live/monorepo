import { expect, test } from "@playwright/test"
import { mockWorkspace } from "./workspace-mock"

test("upload, replace and remove a contact voice sample without changing their notes", async ({ page }) => {
  const person = { id: "anna", name: "Anna", notes: "Review specifications" }
  let saved = false
  let uploads = 0
  await mockWorkspace(page, (path, route) => {
    if (path === "/api/people") return route.fulfill({ json: [person] })
    if (path === "/api/people/anna") return route.fulfill({ json: { ...person, recent_reports: [], open_commitments: [] } })
    if (!path.endsWith("/anna/speaker-profile")) return
    if (route.request().method() === "POST") {
      expect(route.request().headers()["content-type"]).toContain("multipart/form-data")
      expect(route.request().postDataBuffer()?.toString()).toContain("sample.ogg")
      if (++uploads === 2) return route.fulfill({ status: 400, json: { message: "Could not decode audio sample." } })
      saved = true
    } else if (route.request().method() === "DELETE") saved = false
    return route.fulfill({ json: { has_profile: saved } })
  })
  await page.goto("/#/people/anna")
  const sample = { name: "sample.ogg", mimeType: "audio/ogg", buffer: Buffer.from("OggS") }
  const upload = page.getByLabel("Voice sample file")
  await expect(upload).toBeEnabled({ timeout: 3000 })
  await upload.setInputFiles(sample)
  await expect(page.getByText("Voice profile saved.", { exact: true })).toBeVisible()
  await upload.setInputFiles(sample)
  await expect(page.getByRole("alert")).toHaveText("Could not decode audio sample.")
  await upload.setInputFiles(sample)
  await expect(page.getByRole("alert")).toHaveCount(0)
  page.once("dialog", dialog => dialog.accept())
  await page.getByRole("button", { name: "Remove voice profile" }).click()
  await expect(page.getByText("No voice profile saved.")).toBeVisible()
  await expect(page.getByText(person.notes)).toBeVisible()
  expect(uploads).toBe(3)
})
