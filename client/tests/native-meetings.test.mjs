import { test } from "node:test"
import assert from "node:assert/strict"
import { NativeListRenderer } from "../src/platform/even-hub/native-list.ts"

test("native cursor identifies the displayed meeting across badge updates and row reordering", async () => {
  const pages = [], updates = []
  const list = new NativeListRenderer({
    async rebuildPageContainer(page) { pages.push(page); return true },
    async textContainerUpgrade(update) { updates.push(update); return true },
  })
  const rows = Array.from({ length: 6 }, (_, index) => ({ id: String(index), label: "Встреча" }))
  const model = { name: "meetings", title: "Сегодня", rows }
  assert.equal(await list.render(model, "", "Integrations", false), true)
  const [native] = pages[0].listObject
  assert.equal(native.itemContainer.itemCount, 6)
  assert.equal(native.isEventCapture, 1)
  assert.ok(pages[0].textObject.every(box => !box.isEventCapture))
  for (const index of [3, 4, 3]) assert.equal(list.selection({ currentSelectItemIndex: index })?.id, rows[index].id)
  const notices = ["New Telegram message ●", "New Telegram message", "New Gmail message ●"]
  for (const notice of notices) await list.render(model, notice, "Integrations", false)
  assert.equal(pages.length, 1)
  assert.ok(updates.every(update => update.containerName === "arrival"))
  assert.deepEqual(updates.map(update => update.content), notices)
  const heading = pages[0].textObject.find(box => box.containerName === "heading")
  const arrival = pages[0].textObject.find(box => box.containerName === "arrival")
  assert.ok(heading.xPosition + heading.width <= arrival.xPosition)
  assert.equal(arrival.xPosition + arrival.width, 552)
  assert.equal(list.selection({ currentSelectItemName: "Встреча" }), undefined)
  assert.equal(list.selection({})?.id, "0")
  assert.equal(list.selection({ containerName: "other" }), undefined)
  await list.render({ ...model, rows: rows.toReversed() }, "", "Integrations", false)
  assert.equal(list.selection({ currentSelectItemIndex: 4 })?.id, "1")
  list.clear()
  assert.equal(list.selection({ currentSelectItemIndex: 4 }), undefined)
})

test("a rejected native list allows the existing text renderer to take over", async () => {
  const list = new NativeListRenderer({ async rebuildPageContainer() { return false } })
  assert.equal(await list.render({ name: "meetings", title: "Today", rows: [{ id: "a", label: "Sync" }] }, "", "", false), false)
  assert.equal(list.active, false)
})

test("a confirmation without a badge displays the full Russian heading", async () => {
  let page
  const list = new NativeListRenderer({
    async rebuildPageContainer(value) { page = value; return true },
  })
  const title = "Завершить эту встречу?"
  const rows = [{ id: "cancel", label: "Отмена" }, { id: "end", label: "Завершить встречу" }]
  assert.equal(await list.render({ name: "confirm", title, rows }, "", "", false), true)
  assert.equal(page.textObject.find(box => box.containerName === "heading").content, title)
  assert.equal(page.textObject.find(box => box.containerName === "arrival"), undefined)
})
