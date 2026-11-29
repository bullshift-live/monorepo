import type { AccountContextValue } from "../account/context"
import type { Delivery } from "./capture"

const SAMPLE_RATE = 16000
const BYTES_PER_SECOND = SAMPLE_RATE * 2
export const CALIBRATION_SECONDS = 60

export class VoiceCalibration implements Delivery {
  readonly retryable = false
  private readonly pcm = new Uint8Array(CALIBRATION_SECONDS * BYTES_PER_SECOND)
  private size = 0
  private readonly controller = new AbortController()
  private readonly api: AccountContextValue["api"]
  private readonly path: string

  private readonly saveToAccount: boolean

  constructor(api: AccountContextValue["api"], meetingId: string, sessionId: string, saveToAccount = false) {
    this.saveToAccount = saveToAccount
    this.api = api
    this.path = `/api/meetings/${encodeURIComponent(meetingId)}/live-sessions/${encodeURIComponent(sessionId)}/speaker-calibration`
  }

  get remainingBytes() { return this.pcm.length - this.size }
  get hasAudio() { return this.size > 0 }

  connect() { return Promise.resolve() }

  append(bytes: Uint8Array) {
    const chunk = bytes.subarray(0, this.remainingBytes)
    this.pcm.set(chunk, this.size)
    this.size += chunk.length
  }

  async finish() {
    if (this.size < BYTES_PER_SECOND) throw new Error("Sample too short. Record at least one second of speech.")
    const size = this.size - this.size % 2
    let binary = ""
    for (let i = 0; i < size; i += 8192) {
      binary += String.fromCharCode(...this.pcm.subarray(i, Math.min(size, i + 8192)))
    }
    const requestId = `cal_${crypto.getRandomValues(new Uint32Array(2)).join("_")}`
    const result = await this.api<{ type: string; request_id: string; saved_to_account?: boolean }>(this.path, {
      method: "POST",
      body: JSON.stringify({ request_id: requestId, sample_rate: SAMPLE_RATE, audio: btoa(binary), ...(this.saveToAccount && {save_to_account:true}) }),
      signal: this.controller.signal,
    })
    if (result.type !== "speaker.calibrated" || result.request_id !== requestId) throw new Error("Calibration was not confirmed. Record another sample.")
    if (this.saveToAccount && !result.saved_to_account) throw new Error("The account voice profile was not saved.")
    return this.saveToAccount ? "Voice saved for future meetings" : "Voice calibrated"
  }

  dispose() {
    this.controller.abort()
    this.pcm.fill(0)
    this.size = 0
  }
}
