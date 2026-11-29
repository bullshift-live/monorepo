import { existsSync } from "node:fs";
import { extname, join } from "node:path";
import { Worker } from "node:worker_threads";

export const SPEAKER_MODEL_HASH = "dcecdce7d52bbd4739b24d0874359ec564d43f4b3a392f0104f505593b566d41";

type Work = {
  resolve: (embedding: Float32Array) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
};

export class SpeakerEncoderWorker {
  private readonly modelPath = process.env.SPEAKER_EMBEDDING_MODEL_PATH?.trim()
    || join(process.cwd(), ".data", "speaker-embedding.onnx");
  private worker?: Worker;
  private pending?: Work;
  private terminating?: Promise<number>;
  private closed = false;

  warmUp() {
    // The worker loads the local ONNX session before serving its first message.
    if (!this.worker) this.startWorker();
  }

  async extract(pcm: Buffer, sampleRate: number, signal: AbortSignal): Promise<Float32Array> {
    if (this.terminating) await this.terminating;
    signal.throwIfAborted();
    if (this.closed || this.pending) throw new Error("Speaker encoder is busy or stopping");
    const worker = this.worker ?? this.startWorker();
    if (!worker) throw new Error("Speaker model is missing");
    const audio = Uint8Array.from(pcm);
    return new Promise<Float32Array>((resolve, reject) => {
      const watchdog = setTimeout(() => {
        this.stop(worker, new Error("Speaker encoder timed out"));
      }, 10_000);
      watchdog.unref();
      this.pending = {
        resolve, reject,
        cleanup: () => clearTimeout(watchdog),
      };
      try {
        worker.postMessage({ audio, sampleRate }, [audio.buffer]);
      } catch {
        this.stop(worker, new Error("Speaker encoder is unavailable"));
      }
    });
  }

  private startWorker(): Worker | undefined {
    if (!existsSync(this.modelPath)) return;
    const ext = extname(__filename);
    const worker = new Worker(join(__dirname, `speaker-embedding.worker${ext}`), {
      execArgv: ext === ".ts" ? ["-r", require.resolve("ts-node/register")] : [],
      workerData: { modelPath: this.modelPath, modelHash: SPEAKER_MODEL_HASH },
    });
    this.worker = worker;
    worker.on("message", (embedding: unknown) => {
      if (this.worker !== worker) return;
      const work = this.clearPending();
      if (embedding instanceof Float32Array) work?.resolve(embedding);
      else work?.reject(new Error("Speaker encoder could not extract a vector"));
    });
    worker.on("error", () => this.stop(worker, new Error("Speaker encoder is unavailable")));
    worker.on("exit", () => this.release(worker, new Error("Speaker encoder stopped")));
    return worker;
  }

  private clearPending() {
    const work = this.pending;
    this.pending = undefined;
    work?.cleanup();
    return work;
  }

  private stop(worker: Worker, error: Error) {
    if (this.worker !== worker) return;
    this.terminating = worker.terminate().finally(() => { this.terminating = undefined; });
    // Callers awaiting a replacement receive termination errors through extract().
    void this.terminating.catch(() => {});
    this.release(worker, error);
  }

  private release(worker: Worker, error: Error) {
    if (this.worker !== worker) return;
    this.worker = undefined;
    this.clearPending()?.reject(error);
  }

  async close() {
    this.closed = true;
    const worker = this.worker;
    if (worker) this.stop(worker, new Error("Speaker encoder is stopping"));
    await this.terminating;
  }
}
