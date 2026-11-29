import assert from "node:assert/strict"
import test from "node:test"
import { Capture } from "../src/features/meeting-recording/capture.ts"
import { ContinuousDelivery } from "../src/features/meeting-recording/continuous-delivery.ts"

const speech = windows => new Uint8Array(Int16Array.from({length:320 * windows}, (_,i)=>i%2 ? 1200 : -1200).buffer)
const silence = windows => new Uint8Array(640 * windows)
const settle = () => new Promise(resolve => setImmediate(resolve))

test("two utterances are delivered with a single microphone start and stop", async () => {
  const microphone = []
  const segments = []
  const capture = new Capture(async enabled => { microphone.push(enabled); return true }, () => {},
    fail => new ContinuousDelivery(() => ({
      connect: async () => {}, append: bytes => segments.push(bytes), finish: async () => {}, dispose() {},
    }), fail))
  await capture.start()
  capture.audio(silence(80))
  await settle()
  assert.equal(segments.length, 0)
  capture.audio(speech(10))
  capture.audio(silence(40))
  await settle()
  assert.deepEqual(microphone, [true])
  assert.equal(segments.length, 1)
  assert.equal(capture.phase, "recording")
  const second = speech(5)
  capture.audio(second.subarray(0, 22))
  capture.audio(second.subarray(22))
  await capture.stop()
  assert.deepEqual(microphone, [true, false])
  assert.deepEqual(segments[1], second)
})

test("retries a failed segment before sending the next one", async () => {
  let attempts = 0
  let created = 0
  const failures = []
  const delivery = new ContinuousDelivery(() => {
    created++
    return { connect: async () => {}, append() {}, dispose() {}, async finish() {
      if (++attempts === 1) throw new Error("Connection lost")
    } }
  }, reason => failures.push(reason))
  delivery.append(speech(601))
  await settle()
  assert.deepEqual(failures, ["Connection lost"])
  await delivery.connect()
  await delivery.finish()
  assert.equal(attempts, 3)
  assert.equal(created, 2)
})

test("quiet speech reaches STT while DC offset, isolated clicks and trailing silence do not dominate packets", async () => {
  const sent=[]
  const delivery=new ContinuousDelivery(()=>({append:b=>sent.push(b),async connect(){},async finish(){},dispose(){}}),()=>{})
  const offset=new Uint8Array(new Int16Array(320*60).fill(1600).buffer)
  delivery.append(offset)
  delivery.append(speech(1))
  delivery.append(silence(50))
  await settle()
  assert.equal(sent.length,0)
  const quiet=new Uint8Array(Int16Array.from({length:320*50},(_,i)=>i%2 ? 165 : -165).buffer)
  delivery.append(quiet)
  delivery.append(silence(40))
  await delivery.finish()
  assert.equal(sent.length,1)
  assert.ok(sent[0].length>=quiet.length && sent[0].length<=640*72)
})

test("model-selected quiet speech survives stopping while inference is pending, with unchanged PCM", async () => {
  const sent = []
  let release
  const pending = new Promise(resolve => { release = resolve })
  const detector = {async start(){}, async score(){ await pending; return 0.95 }, dispose(){}}
  const delivery = new ContinuousDelivery(() => ({append:b => sent.push(b),async connect(){},async finish(){},dispose(){}}),
    () => assert.fail("transport failed"), detector)
  await delivery.connect()
  const quiet = new Uint8Array(Int16Array.from({length: 512 * 4 + 37}, (_,i)=>i%2 ? 12 : -12).buffer)
  delivery.append(quiet.subarray(0,333))
  delivery.append(quiet.subarray(333))
  const done = delivery.finish()
  release()
  await done
  assert.deepEqual(sent, [quiet])
  delivery.dispose()
})

test("Silero-guided gain lifts quiet speech, bounds peaks and leaves pauses and detector input intact", async () => {
  const sent = []
  const frames = []
  const scores = []
  const frame = (level, score) => {
    frames.push(new Uint8Array(Int16Array.from({length:512}, (_, i) => i % 2 ? level : -level).buffer))
    scores.push(score)
  }
  for (let i=0;i<12;i++) frame(8, 0)
  for (let i=0;i<20;i++) frame(80, 0.95)
  frame(29000, 0.95)
  for (let i=0;i<12;i++) frame(8, 0)
  const detector = {async start(){}, async score(pcm){
    assert.deepEqual(pcm, frames[this.index])
    return scores[this.index++]
  }, index:0, dispose(){}}
  const delivery = new ContinuousDelivery(() => ({append:b=>sent.push(b), async connect(){}, async finish(){}, dispose(){}}),
    () => assert.fail("transport failed"), detector, true)
  await delivery.connect()
  for (const pcm of frames) delivery.append(pcm)
  await delivery.finish()
  const samples = new Int16Array(sent[0].buffer)
  assert.ok(samples.some(sample => sample > 320 && sample < 2600))
  assert.ok(samples.every(sample => Math.abs(sample) <= 30000))
  assert.equal(samples.at(-1),8)
  assert.equal(detector.index,frames.length)
})

test("quiet words before and after a VAD hit keep their level relative to the middle of the utterance", async () => {
  const sent = []
  let frameIndex = 0
  const detector = { async start() {}, async score() { return [0, 0, 1, 1, 0][frameIndex++] }, dispose() {} }
  const delivery = new ContinuousDelivery(() => ({
    append: bytes => sent.push(bytes), async connect() {}, async finish() {}, dispose() {},
  }), () => assert.fail("transport failed"), detector, true)
  await delivery.connect()
  for (const level of [20, 20, 60, 60, 20]) {
    delivery.append(new Uint8Array(Int16Array.from({length:512}, (_, i) => i % 2 ? -level : level).buffer))
  }
  await delivery.finish()
  assert.equal(sent.length, 1)
  const samples = new Int16Array(sent[0].buffer)
  assert.ok(samples[0] > 20)
  assert.equal(samples[0] * 3, samples[2 * 512])
  assert.equal(samples[4 * 512], samples[0])
})

test("a long utterance uses a pause before the packet limit and keeps the following words", async () => {
  const sent=[]
  const delivery=new ContinuousDelivery(()=>({append:b=>sent.push(b),async connect(){},async finish(){},dispose(){}}),()=>{})
  const first=speech(450), second=speech(155)
  delivery.append(first)
  delivery.append(silence(14))
  delivery.append(second)
  await delivery.finish()
  assert.equal(sent.length,2)
  assert.deepEqual(sent[0].subarray(0,first.length),first)
  assert.ok(sent[0].length<=first.length+silence(14).length)
  assert.deepEqual(sent[1].subarray(-second.length),second)
})
