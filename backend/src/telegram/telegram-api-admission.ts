import type { DatabaseService } from "../database/database.service";

/** Atomically admit one request across replicas. Zero grants an immediate dispatch;
 * a positive delay asks the caller to wait and compete for admission again. */
export interface TelegramApiAdmission {
  tryAcquire(): Promise<number>;
}

export class PostgresTelegramApiAdmission implements TelegramApiAdmission {
  constructor(private readonly db: DatabaseService) {}

  async tryAcquire(): Promise<number> {
    const [row] = await this.db.$queryRaw<{wait_ms: number}[]>`
      WITH slot AS (
        UPDATE telegram_api_clock SET next_at = clock_timestamp() + interval '50 milliseconds'
        WHERE singleton AND next_at <= clock_timestamp() RETURNING singleton
      )
      SELECT CASE WHEN EXISTS (SELECT FROM slot) THEN 0
        WHEN next_at <= clock_timestamp() THEN 50 -- another replica won against this snapshot
        ELSE greatest(1, least(50, ceil(extract(epoch FROM next_at - clock_timestamp()) * 1000)))::int
      END AS wait_ms FROM telegram_api_clock WHERE singleton`;
    if (!row) throw new Error("Telegram admission clock is missing");
    return row.wait_ms;
  }
}
