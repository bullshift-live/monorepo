import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import { DatabaseService } from "../database/database.service";
import { OpenRouterService } from "../llm/openrouter.service";
import { extractChatActions } from "./chat-action-extraction";
import { claimChatActions, renewChatActions, finishChatActions, deferChatActions } from "./chat-action-store";

@Injectable()
export class TelegramChatActionWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(TelegramChatActionWorker.name);
  private readonly stop = new AbortController();
  private readonly model = process.env.TELEGRAM_PORTRAIT_MODEL?.trim() || "google/gemini-3.8-flash";
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;

  constructor(private readonly db: DatabaseService, private readonly llm: OpenRouterService) {}

  private enabled() {
    return !this.stop.signal.aborted && this.llm.isConfigured() &&
      (process.env.TELEGRAM_CHAT_ACTIONS_ENABLED ?? process.env.TELEGRAM_PORTRAIT_ENABLED) !== "false";
  }

  onApplicationBootstrap() {
    if (!this.enabled()) return;
    const interval = Number(process.env.TELEGRAM_PORTRAIT_POLL_MS ?? 10_000);
    if (!Number.isSafeInteger(interval) || interval < 1000 || interval > 3_600_000)
      throw new Error("TELEGRAM_PORTRAIT_POLL_MS must be between 1000 and 3600000");
    this.timer = setInterval(() => {
      if (this.active) return;
      this.active = this.runOnce().then(() => {}).catch(() => this.logger.warn("Telegram chat action queue will retry"))
        .finally(() => { this.active = undefined; });
    }, interval);
    this.timer.unref();
  }

  async runOnce(): Promise<boolean> {
    if (!this.enabled()) return false;
    const batch = await claimChatActions(this.db);
    if (!batch) return false;
    try {
      if (await renewChatActions(this.db,batch)) {
        const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(90_000)]);
        const updates = await extractChatActions(this.llm, this.model, batch.messages, batch.existing, signal, batch.time_zone);
        signal.throwIfAborted();
        await finishChatActions(this.db,batch,updates);
      } else {
        await deferChatActions(this.db,batch);
      }
    } catch {
      await deferChatActions(this.db,batch);
      if (!this.stop.signal.aborted) this.logger.warn("Telegram chat action batch deferred");
    }
    return true;
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    this.stop.abort();
    await this.active;
  }
}
