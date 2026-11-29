import assert from "node:assert/strict"
import { test } from "node:test"
import { formatDateTime, formatDay, formatSourceDate } from "../src/platform/format-date.ts"

const now = new Date("2026-11-27T12:00:00")

test("days read as day and short month, with the year only outside the current one", () => {
  assert.equal(formatDay("2026-11-17", "en", now), "17 Nov")
  assert.equal(formatDay("2025-11-17", "en", now), "17 Nov 2025")
  assert.equal(formatDay("2026-11-17", "en-US", now), "17 Nov")
})

test("date-only strings stay on their calendar day", () => {
  assert.equal(formatDay("2026-01-01", "en", now), "1 Jan")
})

test("times use 24 hours after the day", () => {
  assert.equal(formatDateTime(new Date("2026-11-26T15:03:00"), "en", now), "26 Nov, 15:03")
})

test("source labels reformat ISO dates and keep other text", () => {
  assert.equal(formatSourceDate("2026-11-24", "en", now), "24 Nov")
  assert.equal(formatSourceDate("section 3", "en", now), "section 3")
})

test("invalid values are shown as given", () => {
  assert.equal(formatDay("soon", "en", now), "soon")
})
