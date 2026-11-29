import { displayError } from "../../platform/display-error.ts"
/** One utterance. The SDK may deliver audio while the on/off commands are pending. */
export interface Delivery {
  readonly retryable?: boolean
  readonly remainingBytes: number
  readonly hasAudio: boolean
  connect(): Promise<void>
  append(pcm: Uint8Array): void
  finish(): Promise<void | string>
  dispose(): void
}

export type CapturePhase = "idle" | "starting" | "recording" | "stopping" | "retry" | "mic-error" | "closed"

function message(error: unknown) {
  return displayError(error, "Audio session failed")
}

export class Capture {
  private currentPhase: CapturePhase = "idle"

  get phase(): CapturePhase { return this.currentPhase }
  private delivery?: Delivery
  private micRequested = false
  private collect = false
  private interrupted = ""
  private limitReached = false
  private cancelled = false
  private operation: Promise<void> = Promise.resolve()
  private readonly microphone: (enabled: boolean) => Promise<boolean>
  private readonly render: (phase: CapturePhase, text: string) => void
  private readonly create: (onFailure: (reason: string) => void) => Delivery

  constructor(
    microphone: (enabled: boolean) => Promise<boolean>,
    render: (phase: CapturePhase, text: string) => void,
    create: (onFailure: (reason: string) => void) => Delivery,
  ) {
    this.microphone = microphone
    this.render = render
    this.create = create
  }

  private show(phase: CapturePhase, text: string) {
    if (this.phase === "closed") return
    this.currentPhase = phase
    this.render(phase, text)
  }

  start(create = this.create): Promise<void> {
    if (this.phase !== "idle") return this.operation
    this.show("starting", "Connecting to meeting…")
    this.interrupted = ""
    this.limitReached = false
    this.cancelled = false
    this.operation = Promise.resolve().then(() => this.begin(create))
    return this.operation
  }

  private async begin(create: Capture["create"]) {
    if (this.phase !== "starting") return
    try {
      const delivery = create(reason => this.interrupt(reason))
      this.delivery = delivery
      await delivery.connect()
      if (this.phase !== "starting") return
      this.micRequested = true
      this.collect = true
      if (!await this.microphone(true)) throw new Error("Glasses microphone unavailable")
      if (this.phase === "starting") this.show("recording", "REC · Tap to stop")
    } catch (error) {
      this.interrupt(message(error))
    }
  }

  audio(pcm: Uint8Array) {
    const delivery = this.delivery
    if (!this.collect || !delivery || !pcm.length) return
    const count = Math.min(pcm.length, delivery.remainingBytes)
    try {
      if (count) delivery.append(pcm.subarray(0, count))
      if (!delivery.remainingBytes) {
        this.limitReached = true
        this.collect = false
        void this.stop()
      }
    } catch (error) {
      this.interrupt(message(error))
    }
  }

  private interrupt(reason: string) {
    if (this.phase === "closed") return
    this.interrupted = reason
    if (this.phase === "recording" || this.phase === "starting") void this.stop()
  }

  disconnect() {
    // No further PCM or stop confirmation can arrive from this device connection.
    this.collect = false
    this.micRequested = false
    if (this.delivery?.retryable === false) {
      this.dispose()
      return this.operation
    }
    return this.stop()
  }

  stop(): Promise<void> {
    if (!["starting", "recording", "mic-error"].includes(this.phase)) return this.operation
    this.show("stopping", "Stopping recording…")
    this.operation = this.operation.then(() => this.drain(false))
    return this.operation
  }

  cancel(): Promise<void> {
    if (!["starting", "recording", "mic-error"].includes(this.phase)) return this.operation
    this.cancelled = true
    this.collect = false
    return this.stop()
  }

  retry(): Promise<void> {
    if (this.phase !== "retry") return this.operation
    this.show("stopping", "Retrying delivery…")
    this.interrupted = ""
    this.operation = this.operation.then(() => this.drain(true))
    return this.operation
  }

  private async drain(reconnect: boolean) {
    if (this.micRequested) {
      try {
        if (!await this.microphone(false)) throw new Error("Microphone stop unconfirmed")
        this.micRequested = false
      } catch (error) {
        if (this.micRequested) {
          this.show("mic-error", `REC? · ${message(error)} · Tap to stop`)
          return
        }
      }
    }
    this.collect = false
    if (this.phase === "closed") return
    const delivery = this.delivery
    if (this.cancelled) {
      delivery?.dispose()
      this.delivery = undefined
      this.show("idle", "Recording cancelled")
      return
    }
    const hasAudio = delivery?.hasAudio
    if (this.interrupted && hasAudio && delivery?.retryable !== false) {
      this.show("retry", `${this.interrupted} · Retry delivery`)
      return
    }
    try {
      if (reconnect) await delivery?.connect()
      let success: void | string = undefined
      if (hasAudio && !this.interrupted) {
        this.show("stopping", "Sending final audio…")
        success = await delivery?.finish()
      }
      delivery?.dispose()
      this.delivery = undefined
      const queued = this.limitReached ? "Recording limit reached · Audio queued" : "Audio queued"
      this.show("idle", this.interrupted || success || (hasAudio ? queued : "No audio captured"))
    } catch (error) {
      if (delivery?.retryable === false) {
        delivery.dispose()
        this.delivery = undefined
        this.show("idle", message(error))
      } else this.show("retry", `${message(error)} · Retry delivery`)
    }
  }

  async close() {
    if (this.delivery?.retryable !== false && (this.micRequested || this.phase === "stopping" || this.phase === "retry")) {
      await this.stop()
      if (this.phase === "retry") await this.retry()
    }
    this.dispose()
  }

  dispose() {
    this.currentPhase = "closed"
    this.collect = false
    this.delivery?.dispose()
    if (this.micRequested) void this.operation.finally(() => this.microphone(false)).catch(() => {})
  }
}
