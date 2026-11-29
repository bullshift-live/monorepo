import type { Delivery } from "./capture.ts"
import { MAX_BYTES } from "./audio-frame.ts"

const WINDOW_BYTES = 640 // 20 ms of mono PCM16 at 16 kHz
const PAUSE_WINDOWS = 40
const MAX_WINDOWS = 600
const PRE_ROLL_WINDOWS = 10

type Detector = { start():Promise<void>; score(pcm:Uint8Array):Promise<number>; dispose():void }

function rms(window: Uint8Array) {
  const samples = new DataView(window.buffer, window.byteOffset, window.byteLength)
  const length = Math.floor(window.length / 2)
  if (!length) return 0
  let sum = 0
  let energy = 0
  for (let offset = 0; offset + 1 < window.length; offset += 2) {
    const sample = samples.getInt16(offset, true)
    sum += sample
    energy += sample * sample
  }
  return Math.sqrt(Math.max(0, energy / length - (sum / length) ** 2))
}

// Keep recording while completed utterances are acknowledged in order.
export class ContinuousDelivery implements Delivery {
  private windows: Uint8Array[] = []
  private tail = new Uint8Array(0)
  private speech = false
  private onsetWindows = 0
  private noiseRms = 45
  private quiet = 0
  private quietVoice = false
  private queue: Uint8Array[] = []
  private queuedBytes = 0
  private active?: Delivery
  private sending?: Promise<void>
  private failed = false
  private disposed = false
  private heardSpeech = false

  private detector?: Detector
  private readonly frameBytes: number
  private analysis: Promise<void> = Promise.resolve()
  private pendingBytes = 0
  private initialized = false
  private probabilities = new Map<Uint8Array, number>()
  private gain = 1
  private ambientLevel = 4
  private readonly adaptiveGain: boolean

  constructor(create: () => Delivery, onFailure: (message: string) => void, detector?: Detector, adaptiveGain = false) {
    this.adaptiveGain = adaptiveGain
    this.detector = detector
    this.frameBytes = detector ? 1024 : WINDOW_BYTES
    this.create = create
    this.onFailure = onFailure
  }
  private readonly create: () => Delivery
  private readonly onFailure: (message: string) => void

  get hasAudio() { return this.heardSpeech || this.pendingBytes > 0 || this.tail.length > 0 }
  get remainingBytes() {
    return MAX_BYTES - this.pendingBytes - this.queuedBytes - this.windows.length * this.frameBytes - this.tail.length
  }

  async connect() {
    this.failed = false
    if (this.detector && !this.initialized) {
      try { await this.detector.start() } catch { this.disableDetector() }
      this.initialized = true
    }
    if (this.active) await this.active.connect()
  }

  append(pcm: Uint8Array) {
    const bytes = new Uint8Array(this.tail.length + pcm.length)
    bytes.set(this.tail)
    bytes.set(pcm, this.tail.length)
    let offset = 0
    for (; offset + this.frameBytes <= bytes.length; offset += this.frameBytes) {
      this.classify(bytes.slice(offset, offset + this.frameBytes))
    }
    this.tail = bytes.slice(offset)
  }

  private disableDetector() {
    this.detector?.dispose()
    this.detector = undefined
    if (!this.disposed) console.warn("Silero unavailable; using the microphone level detector")
  }

  private classify(window: Uint8Array) {
    if (this.frameBytes === WINDOW_BYTES) { this.addWindow(window); return }
    this.pendingBytes += window.length
    this.analysis = this.analysis.then(async () => {
      try {
        if (this.disposed) return
        let score: number | undefined
        if (this.detector) {
          try { score = await this.detector.score(window) } catch { this.disableDetector() }
        }
        if (!this.disposed) this.addWindow(window, score)
      } finally { this.pendingBytes -= window.length }
    })
  }

  // Detection always sees the raw PCM. Change only our copy for transmission.
  private amplify(window: Uint8Array, probability: number) {
    const level = rms(window)
    if (probability < 0.2) this.ambientLevel += 0.1 * (level - this.ambientLevel)
    const speech = probability >= 0.35 && level > Math.max(4, this.ambientLevel * 2)
    const target = speech ? Math.max(1, Math.min(31.6, 2400 / level, 240 / this.ambientLevel)) : 1
    const pcm = new DataView(window.buffer, window.byteOffset, window.byteLength)
    const count = Math.floor(window.byteLength / 2)
    let peak = 0
    for (let i = 0; i < count; i++) peak = Math.max(peak, Math.abs(pcm.getInt16(i * 2, true)))
    const headroom = Math.max(1, 30000 / Math.max(1, peak))
    const start = Math.min(this.gain, headroom)
    this.gain = Math.min(headroom, target > start ? start + 0.25 * (target - start) : target)
    if (start === 1 && this.gain === 1) return
    for (let i = 0; i < count; i++) {
      const gain = start + (this.gain - start) * (i + 1) / count
      pcm.setInt16(i * 2, Math.round(pcm.getInt16(i * 2, true) * gain), true)
    }
  }

  private addWindow(window: Uint8Array, probability?: number) {
    const level = rms(window)
    if (probability !== undefined && probability >= 0.5) this.quietVoice = level < 90
    if (this.adaptiveGain && probability !== undefined) this.probabilities.set(window, probability)
    this.windows.push(window)
    const frameMs = this.frameBytes / 32
    const onset = Math.max(105, this.noiseRms * 2.6)
    if (this.speech) {
      const voiced = probability === undefined ? level >= Math.max(65, onset * 0.6) : probability >= 0.35
      this.quiet = voiced ? 0 : this.quiet + 1
    } else {
      const voiced = probability === undefined ? level >= onset : probability >= 0.5
      this.onsetWindows = voiced ? this.onsetWindows + 1 : 0
      if (this.onsetWindows >= 2) this.heardSpeech = this.speech = true
      if (probability === undefined && !this.onsetWindows) this.noiseRms += 0.04 * (level - this.noiseRms)
      if (this.windows.length > Math.ceil((probability === undefined ? PRE_ROLL_WINDOWS * 20 : 2000) / frameMs)) {
        this.probabilities.delete(this.windows.shift()!)
      }
    }
    const durationMs = this.windows.length * frameMs
    const pauseMs = this.quiet * frameMs
    // Send long turns at a word boundary when one is available before the hard limit.
    const longTurnPause = durationMs >= 8000 && pauseMs >= 240
    if (longTurnPause || pauseMs >= (this.quietVoice ? 1600 : PAUSE_WINDOWS * 20) || durationMs >= MAX_WINDOWS * 20) {
      const continuing = this.quiet === 0
      this.seal()
      this.onsetWindows = continuing ? 1 : 0
    }
  }

  private seal() {
    if (!this.speech) return
    // A distant voice can drop below the detector during the final words.
    const tailWindows = Math.ceil((this.quietVoice ? 1600 : 160) * 32 / this.frameBytes)
    if (this.quiet > tailWindows) this.windows.splice(this.windows.length - this.quiet + tailWindows)
    if (this.probabilities.size) {
      let peak = 0
      for (const window of this.windows) {
        const pcm = new DataView(window.buffer, window.byteOffset, window.byteLength)
        for (let i = 0; i + 1 < pcm.byteLength; i += 2) peak = Math.max(peak, Math.abs(pcm.getInt16(i, true)))
      }
      // Use constant gain for a quiet utterance, including syllables missed by VAD.
      const quietGain = peak > 0 && peak < 2048 ? Math.min(31.6, 24000 / peak) : 1
      for (const window of this.windows) {
        if (quietGain > 1) {
          const pcm = new DataView(window.buffer, window.byteOffset, window.byteLength)
          for (let i = 0; i + 1 < pcm.byteLength; i += 2) pcm.setInt16(i, Math.round(pcm.getInt16(i, true) * quietGain), true)
        } else this.amplify(window, this.probabilities.get(window) ?? 0)
      }
      this.probabilities.clear()
    }
    const segment = new Uint8Array(this.windows.reduce((size, w) => size + w.length, 0))
    let offset = 0
    for (const window of this.windows) {
      segment.set(window, offset)
      offset += window.length
    }
    this.windows = []
    this.speech = false
    this.quietVoice = false
    this.quiet = 0
    this.queue.push(segment)
    this.queuedBytes += segment.length
    void this.flush().catch(() => {})
  }

  private flush(): Promise<void> {
    if (this.failed) return Promise.reject(new Error("Reconnect to send the recording."))
    this.sending ??= this.sendQueued().catch((error: unknown) => {
      this.failed = true
      if (!this.disposed) this.onFailure(error instanceof Error ? error.message : "Audio delivery failed.")
      throw error
    }).finally(() => { this.sending = undefined })
    return this.sending
  }

  private async sendQueued() {
    while (!this.disposed && this.queue.length) {
      const segment = this.queue[0]
      if (!this.active) {
        this.active = this.create()
        this.active.append(segment)
      }
      await this.active.connect()
      if (this.disposed) return
      await this.active.finish()
      this.active.dispose()
      this.active = undefined
      this.queue.shift()
      this.queuedBytes -= segment.length
    }
  }

  async finish() {
    if (this.tail.length) this.classify(this.tail)
    this.tail = new Uint8Array(0)
    await this.analysis
    this.seal()
    await this.flush()
    return this.heardSpeech ? "Audio queued" : "No audio captured"
  }

  dispose() {
    this.disposed = true
    this.detector?.dispose()
    this.active?.dispose()
    this.queue = []
    this.windows = []
    this.probabilities.clear()
  }
}
