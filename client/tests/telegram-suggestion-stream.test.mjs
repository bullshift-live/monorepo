import assert from "node:assert/strict"
import { test } from "node:test"
import { readSuggestionStream } from "../src/features/telegram/suggestion-stream.ts"

test("fragmented UTF-8 snapshots and repeated replay replace the complete suggestion list", async () => {
  const one = { id: "one", title: "Встреча", contact_name: "Анна", proposed_scheduled_at: null }
  const snapshots = [[one], [one], []]
  const stream = new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder()
      for (const suggestions of snapshots) {
        const bytes = encoder.encode(`: ping\r\n\r\nevent: suggestions\r\ndata: ${JSON.stringify({ suggestions })}\r\n\r\n`)
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
      }
      controller.close()
    },
  })
  const received = []
  await readSuggestionStream(stream, frame => received.push(frame.suggestions))
  assert.deepEqual(received, snapshots)
})
