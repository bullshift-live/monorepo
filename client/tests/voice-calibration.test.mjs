import assert from "node:assert/strict"
import test from "node:test"
import { Capture } from "../src/features/meeting-recording/capture.ts"
import { VoiceCalibration } from "../src/features/meeting-recording/voice-calibration.ts"

function setup(save = false) {
  const microphone = []
  const statuses = []
  const requests = []
  const capture = new Capture(async enabled => { microphone.push(enabled); return true },
    (phase, text) => statuses.push({ phase, text }), () => assert.fail("Normal recording started during calibration"))
  const sample = new VoiceCalibration(async (path, init) => {
    const packet = JSON.parse(init.body)
    requests.push({ path, packet, method: init.method })
    return { type: "speaker.calibrated", request_id: packet.request_id, saved_to_account:packet.save_to_account }
  }, "meeting", "session", save)
  return { capture, microphone, statuses, requests, sample }
}

test("calibration owns the mic until its bounded sample uploads", async () => {
  const { capture, sample, microphone, requests, statuses } = setup()
  await capture.start(() => sample)
  await capture.start()
  const pcm = Uint8Array.from({ length: 1920100 }, (_, index) => index % 256)
  capture.audio(pcm)
  await capture.stop()
  assert.deepEqual(microphone, [true, false])
  assert.equal(requests.length, 1)
  const [{ path, method, packet }] = requests
  assert.equal(path, "/api/meetings/meeting/live-sessions/session/speaker-calibration")
  assert.equal(method, "POST")
  assert.equal(packet.save_to_account, undefined)
  assert.equal(packet.sample_rate, 16000)
  assert.deepEqual(Buffer.from(packet.audio, "base64"), Buffer.from(pcm.subarray(0, 1920000)))
  assert.deepEqual(statuses.at(-1), { phase: "idle", text: "Voice calibrated" })
})

test("a short sample releases the mic and allows a new recording", async () => {
  const { capture, sample, microphone, requests, statuses } = setup()
  await capture.start(() => sample)
  capture.audio(new Uint8Array(31998))
  await capture.stop()
  assert.deepEqual(microphone, [true, false])
  assert.equal(requests.length, 0)
  assert.equal(capture.phase, "idle")
  assert.match(statuses.at(-1).text, /at least one second/)
})

test("disposing during calibration drains the mic and discards the sample", async () => {
  const { capture, sample, microphone, requests } = setup()
  await capture.start(() => sample)
  capture.audio(new Uint8Array(32000))
  capture.dispose()
  await capture.stop()
  assert.equal(capture.phase, "closed")
  assert.deepEqual(microphone, [true, false])
  assert.equal(requests.length, 0)
  assert.equal(sample.hasAudio, false)
})

test("manual stop submits just the collected voice", async () => {
  const { capture, sample, requests } = setup()
  await capture.start(() => sample)
  capture.audio(new Uint8Array(96000))
  await capture.stop()
  assert.equal(Buffer.from(requests[0].packet.audio, "base64").length, 96000)
})

test("account enrollment is opt-in and confirmed after upload", async () => {
  const { capture, sample, statuses, requests } = setup(true)
  await capture.start(() => sample)
  capture.audio(new Uint8Array(96000))
  await capture.stop()
  assert.equal(requests[0].packet.save_to_account, true)
  assert.equal(statuses.at(-1).text, "Voice saved for future meetings")
})
