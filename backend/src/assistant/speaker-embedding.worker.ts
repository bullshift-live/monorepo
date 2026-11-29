import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";

const ort: typeof import("onnxruntime-web") = require("onnxruntime-web/wasm");
ort.env.wasm.numThreads = 1;

const port = parentPort;
if (!port) throw new Error("Speaker encoder requires a worker");
const model = readFileSync(workerData.modelPath);
if (createHash("sha256").update(model).digest("hex") !== workerData.modelHash) {
  throw new Error("Invalid speaker encoder checksum");
}
const session = ort.InferenceSession.create(model, { executionProviders: ["wasm"] });

port.on("message", async ({ audio, sampleRate }: { audio: Uint8Array; sampleRate: number }) => {
  try {
    const waveform = toWaveform(audio, sampleRate);
    const input = new ort.Tensor("float32", waveform, [1, waveform.length]);
    const { embedding } = await (await session).run({ waveform: input });
    if (!(embedding.data instanceof Float32Array) || embedding.data.length !== 192) {
      throw new Error("Unexpected speaker encoder output");
    }
    const vector = Float32Array.from(embedding.data);
    port.postMessage(vector, [vector.buffer]);
  } catch {
    port.postMessage(null);
  }
});

function toWaveform(audio: Uint8Array, sampleRate: number): Float32Array {
  const pcm = Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength);
  if (sampleRate === 16_000) {
    return Float32Array.from({ length: pcm.length / 2 }, (_, index) => pcm.readInt16LE(index * 2) / 32768);
  }
  if (sampleRate !== 24_000) throw new Error("Unexpected sample rate");

  // Area resampling from groups of three input samples to two output samples.
  const waveform = new Float32Array(Math.floor(pcm.length / 6) * 2);
  for (let offset = 0, i = 0; i < waveform.length; offset += 6, i += 2) {
    const middle = pcm.readInt16LE(offset + 2);
    waveform[i] = (2 * pcm.readInt16LE(offset) + middle) / 98304;
    waveform[i + 1] = (middle + 2 * pcm.readInt16LE(offset + 4)) / 98304;
  }
  return waveform;
}
