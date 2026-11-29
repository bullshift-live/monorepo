import assert from "node:assert/strict"
import test from "node:test"
import { Capture } from "../src/features/meeting-recording/capture.ts"

function setup() {
  const steps = []
  let fail
  const transport = {
    remainingBytes: 1048576, hasAudio: false,
    async connect() { steps.push("connect") },
    append(bytes) { steps.push([...bytes]); this.hasAudio = true; this.remainingBytes -= bytes.length },
    async finish() { steps.push("commit") },
    dispose() { steps.push("dispose") },
  }
  const capture = new Capture(async enabled => {
    steps.push(enabled ? "mic on" : "mic off")
    if (!enabled) capture.audio(Uint8Array.of(2, 3))
    return true
  }, () => {}, callback => { fail = callback; return transport })
  return { capture, steps, transport, fail: () => fail("Connection lost") }
}

test("opens mic after handshake and drains the last SDK callback before commit", async () => {
  const { capture, steps } = setup()
  await capture.start()
  capture.audio(Uint8Array.of(0, 1))
  await capture.stop()
  assert.deepEqual(steps, ["connect", "mic on", [0,1], "mic off", [2,3], "commit", "dispose"])
})

test("delivery retry reconnects the same utterance without reopening the mic", async () => {
  const { capture, steps, fail } = setup()
  await capture.start()
  capture.audio(Uint8Array.of(0, 1))
  fail()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(capture.phase, "retry")
  await capture.retry()
  assert.deepEqual(steps.filter(s => typeof s === "string"), ["connect","mic on","mic off","connect","commit","dispose"])
})

test("leaving while the microphone drains delivers its last callback before disposal", async () => {
  const steps = []
  let release
  const stopping = new Promise(resolve => { release = resolve })
  const capture = new Capture(async enabled => {
    steps.push(enabled ? "on" : "off")
    if (!enabled) await stopping
    return true
  }, () => {}, () => ({
    remainingBytes: 8192, hasAudio: true, connect: async () => {},
    append: bytes => steps.push([...bytes]), finish: async () => { steps.push("commit") },
    dispose: () => steps.push("dispose"),
  }))
  await capture.start()
  void capture.stop()
  const closed = capture.close()
  capture.audio(Uint8Array.of(1, 2))
  release()
  await closed
  assert.deepEqual(steps, ["on", [1, 2], "off", "commit", "dispose"])
  assert.equal(capture.phase, "closed")
})
