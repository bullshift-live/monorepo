import assert from "node:assert/strict"
import test from "node:test"
import { displayError } from "../src/platform/display-error.ts"

test("external errors use the client fallback for Cyrillic or missing details", () => {
  const fallback = "Could not save the voice sample."
  for (const detail of [undefined, " ", new Error("HTTP 400: \u0416")]) {
    assert.equal(displayError(detail, fallback), fallback)
  }
  assert.equal(displayError(new Error("Sample too short."), fallback), "Sample too short.")
})
