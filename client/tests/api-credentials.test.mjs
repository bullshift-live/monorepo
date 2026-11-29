import assert from "node:assert/strict"
import test from "node:test"
import { apiCredentials } from "../src/platform/backend/url.ts"

test("packaged Even Hub calls the API without ambient credentials", () => {
  for (const port of [50496, 41811]) {
    const packagePage = new URL(`http://127.0.0.1:${port}/#/app/auth`)
    assert.equal(apiCredentials("https://api.bullshift.live/api/auth/browser-handoff/claim", packagePage), "omit")
    assert.equal(apiCredentials("https://api.bullshift.live/api/me", packagePage), "omit")
  }
})

test("web OAuth and the same-origin local proxy keep cookie support", () => {
  assert.equal(apiCredentials("https://api.bullshift.live/api/auth/google/start", new URL("https://bullshift.live/auth")), "include")
  assert.equal(apiCredentials("/api/auth/google/start", new URL("http://127.0.0.1:5173/auth")), "include")
})
