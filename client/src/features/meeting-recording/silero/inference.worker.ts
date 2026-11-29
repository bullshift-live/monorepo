import { env, InferenceSession, Tensor } from "onnxruntime-web/wasm"
import wasm from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url"
import mjs from "onnxruntime-web/ort-wasm-simd-threaded.mjs?url"
import model from "./silero-vad.onnx?url"

// Silero VAD, snakers4/silero-vad@446da2ad95fc90d67a3b12e12ea3f5410b9b3ec4.
env.wasm.numThreads = 1
env.wasm.wasmPaths = {wasm:new URL(wasm,location.href).href, mjs:new URL(mjs,location.href).href}
const samples = new Float32Array(64 + 512)
const input = new Tensor("float32", samples, [1,samples.length])
const sr = new Tensor("int64", BigInt64Array.of(16000n), [])
let state = new Tensor("float32", new Float32Array(256), [2,1,128])
let session: InferenceSession

self.onmessage = async ({data}: MessageEvent<Uint8Array | null>) => {
  try {
    if (data === null) {
      session = await InferenceSession.create(new URL(model,location.href).href, {executionProviders:["wasm"]})
      self.postMessage(0)
      return
    }
    const view = new DataView(data.buffer,data.byteOffset,data.byteLength)
    // Quiet far-field speech must be audible to VAD before transmission gain is applied.
    let peak = 0
    for (let offset = 0; offset + 1 < view.byteLength; offset += 2) {
      peak = Math.max(peak, Math.abs(view.getInt16(offset, true)))
    }
    const gain = Math.max(1, Math.min(16, 8192 / Math.max(1, peak)))
    for (let i = 0; i < 512; i++) {
      samples[64 + i] = 2 * i + 1 < view.byteLength ? view.getInt16(2 * i, true) * gain / 32768 : 0
    }
    const result = await session.run({input, sr, state})
    state = result.stateN as typeof state
    samples.copyWithin(0,512)
    self.postMessage(Number(result.output.data[0]))
  } catch {
    self.postMessage(null)
  }
}
