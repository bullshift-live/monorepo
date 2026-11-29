import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import { AppConfigService } from "../config/app-config.service";
import { TelegramClientService } from "./telegram-client.service";

@Injectable()
export class TelegramReadWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;
  private readonly logger = new Logger(TelegramReadWorker.name);

  constructor(private readonly telegram: TelegramClientService,
    private readonly config: AppConfigService) {}

  onApplicationBootstrap() {
    if (!this.telegram.contextSyncConfigured) return;
    const tick = () => {
      if (this.active) return;
      this.active = this.telegram.retryNextDialogPage().catch(() => this.logger.warn("Telegram reads will retry"))
        .finally(() => { this.active = undefined; });
    };
    this.timer = setInterval(tick,this.config.telegramContextPollMs);
    this.timer.unref();
    tick();
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    await this.active;
  }
}
