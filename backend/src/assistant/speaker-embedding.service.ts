import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { AppConfigService } from "../config/app-config.service";
import { SPEAKER_MODEL_HASH, SpeakerEncoderWorker } from "./speaker-encoder-worker";

export { SPEAKER_MODEL_HASH } from "./speaker-encoder-worker";
type Priority = "live" | "background";
type Job = {
  pcm: Buffer;
  sampleRate: number;
  signal: AbortSignal;
  resolve: (result: Float32Array) => void;
  reject: (reason: unknown) => void;
  onAbort: () => void;
};

@Injectable()
export class SpeakerEmbeddingService implements OnModuleInit, OnModuleDestroy {
  readonly modelId = `redimnet2-b3-vox2-lm:${SPEAKER_MODEL_HASH}`;
  private readonly workers: SpeakerEncoderWorker[];
  private readonly idle: SpeakerEncoderWorker[];
  private readonly waiting = { live: new Set<Job>(), background: new Set<Job>() };
  private readonly log = new Logger(SpeakerEmbeddingService.name);
  private nextWarning = 0;
  private liveStreak = 0;
  private closed = false;

  constructor(private readonly config: AppConfigService = new AppConfigService()) {
    this.workers = Array.from({length:config.speakerEncoderWorkers}, () => new SpeakerEncoderWorker());
    this.idle = [...this.workers];
  }

  onModuleInit() { this.workers.forEach(worker => worker.warmUp()); }

  async extract(pcm: Buffer, sampleRate: number, signal: AbortSignal, priority: Priority = "live") {
    signal.throwIfAborted();
    if (this.closed) throw new Error("Speaker encoder is stopping");
    const queue = this.waiting[priority];
    const total = this.waiting.live.size + this.waiting.background.size;
    // Reserve the last waiting place for a live phrase when imports fill the queue.
    const limit = this.config.speakerEncoderQueueSize - (priority === "background" ? 1 : 0);
    if (!this.idle.length && total >= limit) {
      this.warnPressure("queue_full");
      throw new Error("Speaker encoder queue is full");
    }
    return new Promise<Float32Array>((resolve,reject) => {
      const job: Job = { pcm, sampleRate, signal, resolve, reject, onAbort: () => {
        if (queue.delete(job)) {
          if (signal.reason?.name === "TimeoutError") this.warnPressure("queue_deadline");
          reject(signal.reason);
        }
      }};
      queue.add(job);
      signal.addEventListener("abort", job.onAbort, {once:true});
      this.dispatch();
    });
  }

  private dispatch() {
    while (!this.closed && this.idle.length && (this.waiting.live.size || this.waiting.background.size)) {
      const live = this.waiting.live.size > 0 && (!this.waiting.background.size || this.liveStreak < 3);
      const queue = live ? this.waiting.live : this.waiting.background;
      const job = queue.values().next().value!;
      queue.delete(job);
      job.signal.removeEventListener("abort", job.onAbort);
      this.liveStreak = live ? Math.min(3,this.liveStreak+1) : 0;
      const worker = this.idle.pop()!;
      // ONNX cannot cancel an inference in progress. Stop waiting immediately,
      // but reuse the warm slot only after this inference has actually stopped.
      const cancelCaller = () => job.reject(job.signal.reason);
      job.signal.addEventListener("abort",cancelCaller,{once:true});
      void worker.extract(job.pcm,job.sampleRate,job.signal).then(job.resolve,job.reject).finally(() => {
        job.signal.removeEventListener("abort",cancelCaller);
        this.idle.push(worker);
        this.dispatch();
      });
    }
  }

  private warnPressure(reason: string) {
    if (Date.now() < this.nextWarning) return;
    this.nextWarning = Date.now() + 60_000;
    this.log.warn({event:"speaker_encoder_capacity",reason,live:this.waiting.live.size,background:this.waiting.background.size});
  }

  async onModuleDestroy() {
    this.closed = true;
    for (const queue of Object.values(this.waiting)) {
      for (const job of queue) {
        job.signal.removeEventListener("abort",job.onAbort);
        job.reject(new Error("Speaker encoder is stopping"));
      }
      queue.clear();
    }
    await Promise.all(this.workers.map(worker => worker.close()));
  }
}
