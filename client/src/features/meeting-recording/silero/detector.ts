// The caller awaits each score before submitting the next frame. This preserves
// the model's recurrent state and bounds the worker to one outstanding request.
export class SileroDetector {
  private worker?: Worker
  private cancel?: () => void

  private ready?: Promise<number>

  async start() {
    if (this.ready) { await this.ready; return }
    this.worker = new Worker(new URL("./inference.worker.ts", import.meta.url), {type:"module"})
    this.ready = this.request(null, 8000)
    await this.ready
  }

  score(pcm: Uint8Array) {
    return this.request(pcm, 2000)
  }

  private request(pcm: Uint8Array | null, timeoutMs: number): Promise<number> {
    const worker = this.worker
    if (!worker) return Promise.reject(new Error("Voice detector unavailable"))
    return new Promise((resolve, reject) => {
      const fail = () => { clearTimeout(timer); this.cancel = undefined; reject(new Error("Voice detector unavailable")) }
      const timer = setTimeout(fail, timeoutMs)
      this.cancel = fail
      worker.onerror = fail
      worker.onmessageerror = fail
      worker.onmessage = ({data}) => {
        if (typeof data !== "number" || !Number.isFinite(data)) { fail(); return }
        clearTimeout(timer)
        this.cancel = undefined
        resolve(data)
      }
      worker.postMessage(pcm)
    })
  }

  dispose() {
    this.worker?.terminate()
    this.worker = undefined
    this.cancel?.()
  }
}
