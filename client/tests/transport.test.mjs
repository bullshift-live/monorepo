import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { AudioTransport } from '../src/features/meeting-recording/audio-transport.ts'
import { encodeFrame } from '../src/features/meeting-recording/audio-frame.ts'

const request = '00112233-4455-4677-8899-aabbccddeeff'

test('binary v1 header and sliced SDK buffer preserve the wire bytes', () => {
  const sdkBuffer = Uint8Array.of(0, 255, 127, 0, 128, 0)
  const encoded = encodeFrame(request, 258, sdkBuffer.subarray(1, 5))
  assert.equal(Buffer.from(encoded).toString('hex'), '0100112233445546778899aabbccddeeff0102ff7f0080')
})

async function setup(t) {
  const sockets = []
  const failures = []
  let creates = 0
  class Socket {
    sent = []
    constructor(url) {
      assert.equal(String(url), 'wss://companion.test/api/meetings/meeting/live')
      sockets.push(this)
      queueMicrotask(() => this.onopen?.({}))
    }
    send(data) {
      const packet = typeof data === 'string' ? JSON.parse(data) : data
      this.sent.push(packet)
      if (packet.type === 'session.start') {
        assert.equal(packet.access_token, 'test-token')
        assert.equal(packet.session_id, 'same-session')
        queueMicrotask(() => this.message({ type: 'session.resumed', session_id: 'same-session' }))
      }
    }
    message(event) { this.onmessage?.({ data: JSON.stringify(event) }) }
    close() { this.onclose?.({}) }
  }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    creates++
    assert.equal(url, '/api/meetings/meeting/live-sessions')
    assert.equal(options.headers.Authorization, 'Bearer test-token')
    return Response.json({ session_id: 'same-session' })
  })
  const originalLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')
  Object.defineProperty(globalThis, 'location', { value: new URL('https://companion.test/'), configurable: true })
  t.after(() => {
    if (originalLocation) Object.defineProperty(globalThis, 'location', originalLocation)
    else delete globalThis.location
  })
  const originalSocket = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket')
  Object.defineProperty(globalThis, 'WebSocket', { value: Socket, configurable: true })
  t.after(() => {
    if (originalSocket) Object.defineProperty(globalThis, 'WebSocket', originalSocket)
    else delete globalThis.WebSocket
  })
  const transport = new AudioTransport('meeting', 'test-token', message => failures.push(message))
  t.after(() => transport.dispose())
  await transport.connect()
  return { transport, sockets, failures, creates: () => creates }
}

function frames(socket) { return socket.sent.filter(packet => packet instanceof Uint8Array) }

function accept(socket, packet) {
  const hex = Buffer.from(packet.subarray(1, 17)).toString('hex')
  const id = hex.replace(/^(\w{8})(\w{4})(\w{4})(\w{4})(\w{12})$/, '$1-$2-$3-$4-$5')
  socket.message({ type: 'audio.accepted', request_id: id, seq: new DataView(packet.buffer).getUint16(17) })
}

test('sends available callbacks immediately, bounds ACK window, coalesces blocked audio and drains before commit', async t => {
  const { transport, sockets: [socket] } = await setup(t)
  const input = Uint8Array.of(0, 0)
  for (let i = 1; i <= 6; i++) {
    input[0] = i
    transport.append(input)
  }
  assert.equal(frames(socket).length, 4)
  const delivery = transport.finish()
  assert.ok(!socket.sent.some(packet => packet.type === 'input_audio_buffer.commit'))
  for (const packet of frames(socket)) accept(socket, packet)
  await sleep(75)
  const last = frames(socket).at(-1)
  assert.deepEqual([...last.subarray(19)], [5, 0, 6, 0])
  accept(socket, last)
  const commit = socket.sent.at(-1)
  assert.equal(commit.frame_count, 5)
  socket.message({ type: 'request.accepted', request_id: commit.request_id, status: 'queued' })
  await delivery
})

test('connection loss replays identical unacknowledged bytes and retries a lost commit ACK', async t => {
  const { transport, sockets, creates, failures } = await setup(t)
  transport.append(Uint8Array.of(2, 4))
  sockets[0].close()
  assert.equal(failures.length, 1)
  await transport.connect()
  assert.deepEqual(frames(sockets[1]), frames(sockets[0]))
  accept(sockets[1], frames(sockets[1])[0])
  const failedCommit = transport.finish()
  const firstCommit = sockets[1].sent.at(-1)
  sockets[1].close()
  await assert.rejects(failedCommit)
  await transport.connect()
  const retried = transport.finish()
  assert.equal(creates(), 1)
  assert.equal(frames(sockets[2]).length, 0)
  const secondCommit = sockets[2].sent.at(-1)
  assert.deepEqual(secondCommit, firstCommit)
  sockets[2].message({ type: 'request.accepted', request_id: secondCommit.request_id, duplicate: true })
  await retried
})

test('empty recording and invalid PCM never generate a commit', async t => {
  const { transport, sockets: [socket] } = await setup(t)
  transport.append(new Uint8Array())
  assert.throws(() => transport.append(Uint8Array.of(1)))
  assert.throws(() => transport.append(new Uint8Array(1024 * 1024 + 2)))
  assert.equal(transport.remainingBytes, 1024 * 1024)
  await transport.finish()
  assert.equal(socket.sent.length, 1)
})

test('missing audio ACK times out, detaches the socket and preserves pending bytes', async t => {
  const { transport, sockets, failures } = await setup(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  transport.append(Uint8Array.of(3, 14))
  t.mock.timers.tick(16_000)
  assert.equal(failures.length, 1)
  await assert.rejects(transport.finish(), /Reconnect to send the recording/)
  await transport.connect()
  assert.deepEqual(frames(sockets[1]), frames(sockets[0]))
})

test('bursts with immediate ACKs respect frame rate and deliver the exact tail', async t => {
  await sleep(1010)
  const { transport, sockets: [socket] } = await setup(t)
  for (let i = 0; i < 25; i++) {
    transport.append(Uint8Array.of(i, 0))
    const produced = frames(socket)
    if (i < 20) accept(socket, produced.at(-1))
  }
  assert.equal(frames(socket).length, 20)
  const delivery = transport.finish()
  await sleep(1040)
  const produced = frames(socket)
  assert.equal(produced.length, 21)
  assert.deepEqual([...produced.at(-1).subarray(19)], [20, 0, 21, 0, 22, 0, 23, 0, 24, 0])
  accept(socket, produced.at(-1))
  const commit = socket.sent.at(-1)
  socket.message({ type: 'request.accepted', request_id: commit.request_id })
  await delivery
})

test("reads only the committed utterance transcript and hint from durable events", async t => {
  const { transport, sockets: [socket] } = await setup(t)
  transport.append(Uint8Array.of(100, 0))
  await sleep(80)
  accept(socket, frames(socket)[0])
  const delivery = transport.finish()
  const commit = socket.sent.at(-1)
  socket.message({ type: "request.accepted", request_id: commit.request_id })
  await delivery
  transport.dispose()

  globalThis.fetch.mock.restore()
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "/api/meetings/meeting/live-sessions/same-session/events?after=0")
    assert.equal(options.headers.Authorization, "Bearer test-token")
    return Response.json([
      { event_id: 1, request_id: "other", type: "response", text: "Ignore me" },
      { event_id: 2, request_id: commit.request_id, type: "transcript.final", transcript: "Next week." },
      { event_id: 3, request_id: commit.request_id, type: "response", text: "Ask for a date.", hint: { type: "question" } },
    ])
  })
  assert.deepEqual(await transport.result(new AbortController().signal), {
    transcript: "Next week.", text: "Ask for a date.", category: "question",
  })
})
