import assert from "node:assert/strict"
import test from "node:test"
import { memoryId, sourceLink } from "../src/pages/MemoryPage/memory.ts"

test("memory sources allow workspace routes and secure external references", () => {
  for (const href of ["//untrusted.test", "/\\untrusted.test", "javascript:alert(1)", "https://user@private.test", " /people", null])
    assert.equal(sourceLink(href), null)
  assert.deepEqual(sourceLink("/people/1"), { internal: true, href: "/people/1" })
  assert.deepEqual(sourceLink("https://example.org/doc"), { internal: false, href: "https://example.org/doc" })
})

test("new thread and delivery identifiers are distinct UUIDs", () => {
  assert.match(memoryId(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.notEqual(memoryId(), memoryId())
})
