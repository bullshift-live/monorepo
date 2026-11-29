import { expect, test } from "@playwright/test"
import { mockWorkspace } from "./workspace-mock"

test("choose chats across pages, cancel changes and recover from conflicting grants", async ({ page }) => {
  const chats = ["Design", "Engineering", "Sales"].map((title, index) => ({ id: String(index), title }))
  let grants = ["0"]
  let reads = 0
  let conflict = false
  let resume!: () => void
  const refreshed = new Promise<void>(resolve => { resume = resolve })
  const path = "/api/integrations/telegram"
  await mockWorkspace(page, (url, route) => {
    if (url === path) return route.fulfill({ json: { status: "connected", name: "Test", can_disconnect: true } })
    if (url === path + "/dialogs") {
      reads++
      if (reads === 1) return route.fulfill({ json: { status: "queued", dialogs: [], next_cursor: "start" } })
      const first = new URL(route.request().url()).searchParams.get("cursor") === "start"
      return route.fulfill({ json: { dialogs: first ? chats.slice(0, 2) : chats.slice(2), next_cursor: first ? "next" : null } })
    }
    if (url === path + "/selected-chats") {
      if (route.request().method() === "PUT") {
        if (conflict) { grants = ["1"]; return route.fulfill({ status: 409, json: {} }) }
        expect(route.request().postDataJSON().expected_chat_ids).toEqual(grants)
        grants = route.request().postDataJSON().chat_ids
      }
      if (conflict && route.request().method() === "GET") {
        return refreshed.then(() => route.fulfill({ json: chats.filter(chat => grants.includes(chat.id)) }))
      }
      return route.fulfill({ json: chats.filter(chat => grants.includes(chat.id)) })
    }
    if (url === "/api/meeting-suggestions") return route.fulfill({ json: { suggestions: [] } })
  })
  await page.setViewportSize({ width: 360, height: 640 })
  await page.goto("/#/settings/integrations")
  const open = page.getByRole("button", { name: "Edit chats" })
  await open.click()
  const dialog = page.getByRole("dialog", { name: "Authorized chats" })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole("status")).toHaveText("Loading chats from Telegram…")
  await expect(dialog.getByLabel("Engineering")).toBeVisible()
  const indicator = dialog.getByLabel("Design")
  await expect(indicator).toHaveCSS("width", "18px")
  const rowHeight = await indicator.evaluate(input => input.closest("label")!.getBoundingClientRect().height)
  expect(rowHeight).toBeLessThanOrEqual(48)
  const search = dialog.getByRole("searchbox")
  await search.fill("sales")
  await dialog.getByLabel("Sales").check()
  await search.fill("design")
  await expect(dialog.getByLabel("Design")).toBeChecked()
  await dialog.getByRole("button", { name: "Save chats" }).click()
  await expect(dialog).toHaveCount(0)
  expect(grants).toEqual(["0", "2"])
  await open.click()
  await expect(dialog.getByLabel("Sales")).toBeVisible()
  expect(reads).toBe(3)
  await dialog.getByLabel("Design").uncheck()
  await page.keyboard.press("Escape")
  await expect(open).toBeFocused()
  expect(grants).toEqual(["0", "2"])
  await open.click()
  await dialog.getByLabel("Design").uncheck()
  conflict = true
  await dialog.getByRole("button", { name: "Save chats" }).click()
  await expect(page.getByText("Chat permissions changed. Reopen the chat list.")).toBeVisible()
  await expect(open).toBeDisabled()
  resume()
  await open.click()
  await expect(dialog.getByLabel("Engineering")).toBeChecked()
  await expect(dialog.getByLabel("Design")).not.toBeChecked()
})
