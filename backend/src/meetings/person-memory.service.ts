import { randomUUID } from "node:crypto";
import { operationLogFields, runWithOperation } from "../common/operation-context";
import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { DatabaseService } from "../database/database.service";
import { MaterialEmbeddingsService } from "./material-embeddings.service";

type Item = {
  source_id: string;
  person_id: string;
  meeting_id: string;
  report_id: string;
  commitment_id: string | null;
  kind: "report" | "commitment";
  content: string;
  content_hash: string;
};
export type MemoryHit = Omit<Item, "content" | "content_hash"> & { person_name: string; excerpt: string };

@Injectable()
export class PersonMemoryService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PersonMemoryService.name);
  private readonly shutdown = new AbortController();
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;
  private retryAt = 0;

  constructor(private readonly database: DatabaseService, private readonly embeddings: MaterialEmbeddingsService) {}

  onModuleInit() {
    this.timer = setInterval(() => this.wake(), 5000);
    this.timer.unref();
    this.wake();
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    this.shutdown.abort();
    await this.active;
  }

  async search(userId: string, personId: string | string[], query: string, signal: AbortSignal): Promise<MemoryHit[]> {
    const ids = Array.isArray(personId) ? personId : [personId];
    if (!ids.length || !this.embeddings.isConfigured() || !query.trim() || signal.aborted) return [];
    const scope = Prisma.sql`
      FROM "person_memory_items" i JOIN "person_memory_vectors" v ON v."source_id"=i."source_id"
      JOIN people p ON p.id=i."person_id" AND p.user_id=i."user_id"
      WHERE i."user_id"=${userId}::uuid AND i."person_id"=ANY(${ids}::uuid[])
        AND v."content_hash"=i."content_hash" AND v."model"=${this.embeddings.model}
        AND v."dimensions"=${this.embeddings.dimensions}
    `;
    try {
      const [available] = await this.database.$queryRaw<{ found: boolean }[]>`SELECT EXISTS(SELECT 1 ${scope}) AS found`;
      if (!available?.found) return [];
      signal.throwIfAborted();
      const [embedding] = await this.embeddings.embed([query.slice(0, 1200)], signal);
      const vector = `[${embedding.join(",")}]`;
      signal.throwIfAborted();
      return await this.database.$queryRaw<MemoryHit[]>`
        WITH scoped AS MATERIALIZED (
          SELECT i."source_id", i."person_id", p.name AS person_name, i."meeting_id", i."report_id", i."commitment_id", i."kind",
            left(i."content", 900) AS excerpt, v."embedding"
          ${scope}
        ), ranked AS (
          SELECT "source_id","person_id",person_name,"meeting_id","report_id","commitment_id","kind",excerpt,
            "embedding" <=> ${vector}::vector AS distance
          FROM scoped
        )
        SELECT "source_id","person_id",person_name,"meeting_id","report_id","commitment_id","kind",excerpt
        FROM ranked WHERE distance <= 0.75 ORDER BY distance, "source_id" LIMIT 4
      `;
    } catch { return []; }
  }

  private wake() {
    if (this.active || this.shutdown.signal.aborted || Date.now() < this.retryAt) return;
    this.active = this.refresh().catch(() => {
      this.retryAt = Date.now() + 30_000;
      this.logger.warn("Failed to update person memory index");
    }).finally(() => { this.active = undefined; });
  }

  private async refresh() {
    await this.database.$executeRaw`
      DELETE FROM "person_memory_vectors" v WHERE NOT EXISTS (
        SELECT 1 FROM "person_memory_items" i WHERE i."source_id"=v."source_id" AND i."content_hash"=v."content_hash"
      )
    `;
    if (!this.embeddings.isConfigured()) return;
    const items = await this.database.$queryRaw<Item[]>`
      SELECT i."source_id",i."person_id",i."meeting_id",i."report_id",i."commitment_id",i."kind",i."content",i."content_hash"
      FROM "person_memory_items" i WHERE NOT EXISTS (
        SELECT 1 FROM "person_memory_vectors" v WHERE v."source_id"=i."source_id"
          AND v."content_hash"=i."content_hash" AND v."model"=${this.embeddings.model}
          AND v."dimensions"=${this.embeddings.dimensions}
      )
      ORDER BY i."confirmed_at", i."source_id" LIMIT 12
    `;
    if (!items.length) return;
    const vectors = await runWithOperation({ operationId: randomUUID() }, async () => {
      try {
        return await this.embeddings.embed(items.map(({ content }) => content), this.shutdown.signal);
      } catch (error) {
        if (!this.shutdown.signal.aborted) this.logger.warn({ event: "person_memory_embedding_failed", ...operationLogFields() });
        throw error;
      }
    });
    for (const [index, item] of items.entries()) {
      const vector = `[${vectors[index].join(",")}]`;
      await this.database.$executeRaw`
        INSERT INTO "person_memory_vectors" ("source_id","person_id","report_id","commitment_id","content_hash","model","dimensions","embedding")
        SELECT i."source_id",i."person_id",i."report_id",i."commitment_id",i."content_hash",
          ${this.embeddings.model},${this.embeddings.dimensions},${vector}::vector FROM "person_memory_items" i
        WHERE i."source_id"=${item.source_id}::uuid AND i."content_hash"=${item.content_hash}
        ON CONFLICT ("source_id") DO UPDATE SET "content_hash"=EXCLUDED."content_hash","model"=EXCLUDED."model",
          "dimensions"=EXCLUDED."dimensions","embedding"=EXCLUDED."embedding"
      `;
    }
  }
}
