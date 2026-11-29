import { displayError } from "../../platform/display-error.ts"
import { apiPath, socketUrl } from "../../platform/backend/url.ts"
import { encodeFrame, MAX_BYTES, MAX_FRAMES } from "./audio-frame.ts"

const ACK_WINDOW = 4
const TIMEOUT_MS = 15_000

function signal() {
  let resolve!: () => void
  let reject!: (error: Error) => void
  const promise = new Promise<void>((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

// The server budgets 1200 frames/minute per user. Share 20 sends/second
// across consecutive recordings in this WebView, including retransmissions.
const sendTimes: number[] = []

export class AudioTransport {
  private readonly meetingId: string
  private readonly token: string
  private readonly onFailure: (message: string) => void
  private readonly requestId: string
  private sessionId?: string
  private socket?: WebSocket
  private completed = false
  private disposed = false
  private ready = false
  private connecting?: Promise<void>
  private handshake?: ReturnType<typeof signal>
  private finishing?: ReturnType<typeof signal>
  private httpAbort?: AbortController
  private controlTimer?: number
  private rateTimer?: number
  private bytes = 0
  private nextSeq = 0
  private chunks: Uint8Array[] = []
  private queuedBytes = 0
  private readonly unacked = new Map<number, Uint8Array<ArrayBuffer>>()
  private readonly inFlight = new Map<number, number>()
  private commitSent = false

  constructor(meetingId: string, token: string, onFailure: (message: string) => void, sessionId?: string) {
    this.meetingId = meetingId
    this.token = token
    this.sessionId = sessionId
    this.onFailure = onFailure
    // getRandomValues also works for simulator URLs served over LAN HTTP.
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    bytes[6] = (bytes[6] & 15) | 64
    bytes[8] = (bytes[8] & 63) | 128
    const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
    this.requestId = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
  }

  get remainingBytes() { return MAX_BYTES - this.bytes }
  get hasAudio() { return this.bytes > 0 }

  connect(): Promise<void> {
    if (this.disposed || this.completed) return Promise.reject(new Error('Recording has ended.'))
    if (this.ready) return Promise.resolve()
    this.connecting ??= this.open().finally(() => { this.connecting = undefined })
    return this.connecting
  }

  private async open(): Promise<void> {
    const base = '/api/meetings/' + encodeURIComponent(this.meetingId)
    if (!this.sessionId) {
      this.httpAbort = new AbortController()
      const timeout = setTimeout(() => this.httpAbort?.abort(), TIMEOUT_MS)
      try {
        const response = await fetch(apiPath(base + '/live-sessions'), {
          method: 'POST', headers: { Authorization: 'Bearer ' + this.token }, signal: this.httpAbort.signal,
        })
        if (!response.ok) throw new Error('Could not create the recording session. HTTP ' + response.status)
        const data: unknown = await response.json()
        if (!object(data) || typeof data.session_id !== 'string' || !data.session_id) {
          throw new Error('The server did not return a session ID.')
        }
        this.sessionId = data.session_id
      } finally {
        clearTimeout(timeout)
        this.httpAbort = undefined
      }
    }
    if (this.disposed) throw new Error('Recording session closed.')
    const url = socketUrl(base + '/live')
    const ws = new WebSocket(url)
    this.socket = ws
    const handshake = signal()
    this.handshake = handshake
    this.watchControl('Connection timed out.')
    ws.onopen = () => {
      if (ws === this.socket) this.send(JSON.stringify({
        type: 'session.start', access_token: this.token, session_id: this.sessionId,
      }))
    }
    ws.onmessage = (event: MessageEvent<unknown>) => {
      if (ws !== this.socket) return
      try {
        if (typeof event.data !== 'string') throw new Error()
        const message: unknown = JSON.parse(event.data)
        if (!object(message)) throw new Error()
        this.receive(message)
      } catch {
        this.fail('Invalid server message.')
      }
    }
    ws.onerror = ws.onclose = () => {
      if (ws === this.socket) this.fail('Lost connection to the server.')
    }
    return handshake.promise
  }

  append(pcm: Uint8Array): void {
    if (!pcm.length) return
    if (this.disposed || this.completed || this.finishing) throw new Error('Recording has ended.')
    if (pcm.length % 2 || pcm.length > this.remainingBytes) throw new Error('Invalid PCM16 buffer size.')
    this.chunks.push(pcm.slice())
    this.bytes += pcm.length
    this.queuedBytes += pcm.length
    this.pump()
  }

  finish(): Promise<void> {
    if (this.completed) return Promise.resolve()
    if (!this.ready) return Promise.reject(new Error('Reconnect to send the recording.'))
    if (this.finishing) return this.finishing.promise
    if (!this.hasAudio) {
      this.completed = true
      this.detach()
      return Promise.resolve()
    }
    const delivery = signal()
    this.finishing = delivery
    this.pump()
    return delivery.promise
  }

  async result(signal: AbortSignal): Promise<{ text: string; transcript: string; category?: string }> {
    if (!this.completed || !this.sessionId) throw new Error("Audio delivery has not been confirmed.")
    const base = `/api/meetings/${encodeURIComponent(this.meetingId)}/live-sessions/${encodeURIComponent(this.sessionId)}/events`
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(90_000)])
    let cursor = 0
    let transcript = ""
    while (!deadline.aborted) {
      const response = await fetch(apiPath(`${base}?after=${cursor}`), {
        headers: { Authorization: `Bearer ${this.token}` },
        signal: deadline,
      })
      if (!response.ok) throw new Error(`Could not fetch voice results (HTTP ${response.status}).`)
      const items: unknown = await response.json()
      if (!Array.isArray(items)) throw new Error("Invalid voice results.")
      for (const value of items as unknown[]) {
        if (!object(value)) continue
        if (typeof value.event_id === "number") cursor = Math.max(cursor, value.event_id)
        if (value.request_id !== this.requestId) continue
        if (typeof value.transcript === "string") transcript = value.transcript
        if (value.type === "request.error") {
          throw new Error(displayError(value.message, "Audio processing failed."))
        }
        if (value.type === "response") {
          return { transcript, text: typeof value.text === "string" ? value.text : "",
            category: object(value.hint) && typeof value.hint.type === "string" ? value.hint.type : undefined }
        }
      }
      if (items.length < 200) await new Promise(resolve => setTimeout(resolve, 750))
    }
    throw new Error("Voice results did not arrive.")
  }

  private receive(message: Record<string, unknown>) {
    if (message.type === 'error') {
      this.fail(displayError(message.message, "The server rejected the request."))
      return
    }
    if (message.type === 'session.resumed' && this.handshake && message.session_id === this.sessionId) {
      clearTimeout(this.controlTimer)
      this.ready = true
      this.handshake.resolve()
      this.handshake = undefined
      this.pump()
      return
    }
    if (!this.ready || message.request_id !== this.requestId) return
    if (message.type === 'audio.accepted' && typeof message.seq === 'number' && this.unacked.delete(message.seq)) {
      clearTimeout(this.inFlight.get(message.seq))
      this.inFlight.delete(message.seq)
      this.pump()
    } else if (message.type === 'request.accepted' && this.commitSent) {
      this.completed = true
      this.finishing?.resolve()
      this.finishing = undefined
      this.detach()
    }
  }

  private nextFrame(): [number, Uint8Array<ArrayBuffer>] | undefined {
    for (const entry of this.unacked) {
      if (!this.inFlight.has(entry[0])) return entry
    }
    if (!this.queuedBytes) return
    // Reserve seq 999 for the tail of unusually small, slow SDK callbacks.
    if (this.nextSeq === MAX_FRAMES - 1 && !this.finishing) return
    let payload = this.chunks[0]
    if (this.chunks.length > 1) {
      payload = new Uint8Array(this.queuedBytes)
      let offset = 0
      for (const chunk of this.chunks) {
        payload.set(chunk, offset)
        offset += chunk.length
      }
    }
    this.chunks = []
    this.queuedBytes = 0
    const seq = this.nextSeq++
    const frame = encodeFrame(this.requestId, seq, payload)
    this.unacked.set(seq, frame)
    return [seq, frame]
  }

  private pump() {
    if (!this.ready || this.commitSent) return
    if (this.finishing && !this.queuedBytes && !this.unacked.size) {
      this.commitSent = true
      this.watchControl('The server did not confirm that the recording was queued.')
      this.send(JSON.stringify({
        type: 'input_audio_buffer.commit', request_id: this.requestId, frame_count: this.nextSeq,
      }))
      return
    }
    while (this.inFlight.size < ACK_WINDOW && this.ready) {
      const now = performance.now()
      while (sendTimes.length && now - sendTimes[0] >= 1000) sendTimes.shift()
      if (sendTimes.length >= 20) {
        this.rateTimer ??= setTimeout(() => {
          this.rateTimer = undefined
          this.pump()
        }, Math.ceil(sendTimes[0] + 1000 - now))
        return
      }
      const entry = this.nextFrame()
      if (!entry) return
      const [seq, frame] = entry
      sendTimes.push(now)
      this.inFlight.set(seq, setTimeout(() => this.fail('The server did not acknowledge the audio frame.'), TIMEOUT_MS))
      this.send(frame)
    }
  }

  private send(data: string | Uint8Array<ArrayBuffer>) {
    try {
      this.socket?.send(data)
    } catch {
      this.fail('Could not send data over the recording connection.')
    }
  }

  private watchControl(message: string) {
    clearTimeout(this.controlTimer)
    this.controlTimer = setTimeout(() => this.fail(message), TIMEOUT_MS)
  }

  private detach() {
    this.ready = false
    this.commitSent = false
    clearTimeout(this.controlTimer)
    clearTimeout(this.rateTimer)
    this.rateTimer = undefined
    for (const timer of this.inFlight.values()) clearTimeout(timer)
    this.inFlight.clear()
    const ws = this.socket
    this.socket = undefined
    if (ws) {
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null
      ws.close()
    }
  }

  private fail(message: string) {
    const notify = this.ready && !this.disposed
    this.detach()
    const error = new Error(message)
    this.handshake?.reject(error)
    this.handshake = undefined
    this.finishing?.reject(error)
    this.finishing = undefined
    if (notify) this.onFailure(message)
  }

  dispose() {
    this.disposed = true
    this.httpAbort?.abort()
    this.fail('Recording session closed.')
    this.unacked.clear()
    this.chunks = []
    this.queuedBytes = 0
  }
}
