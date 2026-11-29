import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import { DatabaseService } from "../database/database.service";
import { OpenRouterService } from "../llm/openrouter.service";
import { extractPortraitFacts } from "./portrait-extraction";
import { claimPortraitBatch, deferPortraitBatch, finishPortraitBatch, portraitHistoryDays, renewPortraitBatch } from "./portrait-store";

@Injectable()
export class TelegramPortraitWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(TelegramPortraitWorker.name);
  private readonly stop = new AbortController();
  private readonly model = process.env.TELEGRAM_PORTRAIT_MODEL?.trim() || "google/gemini-3.8-flash";
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;

  constructor(private readonly db: DatabaseService, private readonly llm: OpenRouterService) {}

  onApplicationBootstrap() {
    if (!this.llm.isConfigured() || process.env.TELEGRAM_PORTRAIT_ENABLED === "false") return;
    portraitHistoryDays();
    const interval = Number(process.env.TELEGRAM_PORTRAIT_POLL_MS ?? 10_000);
    if (!Number.isSafeInteger(interval) || interval < 1000 || interval > 3_600_000) {
      throw new Error("TELEGRAM_PORTRAIT_POLL_MS must be between 1000 and 3600000");
    }
    this.timer = setInterval(() => {
      if (this.active || this.stop.signal.aborted) return;
      this.active = this.runOnce().then(() => {}).catch(() => this.logger.warn("Telegram portrait queue will retry"))
        .finally(() => { this.active = undefined; });
    }, interval);
    this.timer.unref();
  }

  async runOnce(): Promise<boolean> {
    if (this.stop.signal.aborted || !this.llm.isConfigured() || process.env.TELEGRAM_PORTRAIT_ENABLED === "false") return false;
    const batch = await claimPortraitBatch(this.db);
    if (!batch) return false;
    try {
      const facts = await extractPortraitFacts({
        completeJson: async (prompt, input, options, signal) => {
          if (!await renewPortraitBatch(this.db, batch)) throw new Error("Telegram portrait grant or inputs changed");
          signal.throwIfAborted();
          return this.llm.completeJson(prompt, input, options, AbortSignal.any([signal, AbortSignal.timeout(600_000)]));
        },
      }, this.model, batch.messages, this.stop.signal);
      this.stop.signal.throwIfAborted();
      if (await renewPortraitBatch(this.db, batch)) await finishPortraitBatch(this.db, batch, facts);
      else await deferPortraitBatch(this.db, batch);
    } catch {
      await deferPortraitBatch(this.db, batch);
      if (!this.stop.signal.aborted) this.logger.warn("Telegram portrait batch deferred");
    }
    return true;
  }

  async onModuleDestroy() {
    this.stop.abort();
    clearInterval(this.timer);
    await this.active;
  }
}
