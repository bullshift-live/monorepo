import { Injectable } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { isLiveOperation } from "../common/operation-context";
import { setTimeout as sleep } from "node:timers/promises";
import { AppConfigService } from "../config/app-config.service";
import { DatabaseService } from "../database/database.service";

/** Only the head of each local lane contends for a slot in PostgreSQL. */
@Injectable()
export class OpenRouterTransport {
  private tails = { live: Promise.resolve(), background: Promise.resolve() };

  constructor(private readonly db: DatabaseService, private readonly config: AppConfigService) {}

  async fetch(url: string, options: RequestInit & { signal: AbortSignal }): Promise<Response> {
    const { signal } = options;
    signal.throwIfAborted();
    const live = isLiveOperation();
    const lane = live ? "live" : "background";
    const admission = this.tails[lane].then(() => this.acquire(live, signal));
    this.tails[lane] = admission.catch(() => {});
    await untilAborted(admission, signal);
    signal.throwIfAborted();
    const response = await fetch(url, { ...options, redirect: "error" });
    if (response.status === 429) {
      const delay = retryDelay(response.headers, this.config.openRouter429BackoffMs);
      // Write even if the original caller disconnected after receiving headers.
      const cooldown = this.db.query(`UPDATE openrouter_limit
        SET next_at = GREATEST(next_at, clock_timestamp() + $1::float8 * interval '1 millisecond')
        WHERE id = 1 RETURNING id`, [delay]).then(({ rowCount }) => {
        if (!rowCount) throw new Error("OpenRouter limit row is missing");
      });
      try {
        await untilAborted(cooldown, signal);
      } catch (error) {
        await response.body?.cancel().catch(() => {});
        throw error;
      }
    }
    return response;
  }

  private async acquire(live: boolean, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const id = randomUUID();
    const spacingMs = 1000 / this.config.openRouterRps;
    let refreshAt = 0;
    try {
      for (;;) {
        signal.throwIfAborted();
        if (performance.now() >= refreshAt) {
          // A replica that missed its lease rejoins at the back of its lane.
          await this.db.query(`INSERT INTO openrouter_waiters (id, live, expires_at)
            VALUES ($1::uuid, $2, clock_timestamp() + interval '5 seconds')
            ON CONFLICT (id) DO UPDATE SET expires_at = EXCLUDED.expires_at,
              joined_at = CASE WHEN openrouter_waiters.expires_at <= clock_timestamp()
                THEN clock_timestamp() ELSE openrouter_waiters.joined_at END`, [id, live]);
          // Reclaim abandoned tickets separately from renewal. Concurrent replicas
          // can sweep without waiting for rows another replica is renewing or deleting.
          await this.db.query(`DELETE FROM openrouter_waiters WHERE id IN (
            SELECT id FROM openrouter_waiters WHERE expires_at <= clock_timestamp()
            FOR UPDATE SKIP LOCKED
          )`);
          refreshAt = performance.now() + 2000;
          signal.throwIfAborted();
        }
        // All replicas use the same admission order. After three live grants
        // prefer a background waiter. Within each lane the oldest ticket wins.
        const { rows } = await this.db.query<{ wait_ms: number }>(`WITH permit AS (
          UPDATE openrouter_limit AS quota SET
            next_at = clock_timestamp() + $3::float8 * interval '1 millisecond',
            live_streak = CASE WHEN $2 THEN LEAST(3, live_streak + 1) ELSE 0 END
          WHERE quota.id = 1 AND next_at <= clock_timestamp() AND $1::uuid = (
            SELECT id FROM openrouter_waiters WHERE expires_at > clock_timestamp()
            ORDER BY (live = (quota.live_streak < 3)) DESC, joined_at, id LIMIT 1
          ) RETURNING id
        ), departed AS (
          DELETE FROM openrouter_waiters WHERE id = $1::uuid AND EXISTS (SELECT 1 FROM permit)
        )
        SELECT CASE WHEN EXISTS (SELECT 1 FROM permit) THEN 0 ELSE
          GREATEST(1, CEIL(1000 * EXTRACT(EPOCH FROM next_at - clock_timestamp())))::float8 END AS wait_ms
        FROM openrouter_limit WHERE id = 1`, [id, live, spacingMs]);
        if (!rows.length) throw new Error("OpenRouter limit row is missing");
        if (rows[0].wait_ms === 0) return;
        const wait = Math.max(Math.min(25, spacingMs), rows[0].wait_ms);
        await sleep(Math.min(2000, wait), undefined, { signal });
      }
    } catch (error) {
      // The lease also handles failure of this best-effort cleanup.
      await this.db.query("DELETE FROM openrouter_waiters WHERE id = $1::uuid", [id]).catch(() => {});
      throw error;
    }
  }
}

function retryDelay(headers: Headers, fallback: number): number {
  const value = headers.get("retry-after")?.trim();
  if (!value) return fallback;
  const serverTime = Date.parse(headers.get("date") ?? "");
  const ms = /^\d+$/.test(value) ? Number(value) * 1000
    : /^[a-z]/i.test(value) ? Date.parse(value) - (Number.isFinite(serverTime) ? serverTime : Date.now()) : NaN;
  // Keep malformed or extremely large provider values in PostgreSQL's timestamp range.
  return Number.isNaN(ms) ? fallback : Math.max(0, Math.min(ms, 8.64e15));
}

function untilAborted<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
