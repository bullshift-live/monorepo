import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { operationLogFields, runWithOperation } from "../common/operation-context";
import { DatabaseService } from "../database/database.service";
import { chunkMaterial } from "./material-chunks";
import { searchTelegramArchive } from "./telegram-archive-search";
import { MaterialEmbeddingsService } from "./material-embeddings.service";

const BATCH_SIZE = 24;
const LEASE_MS = 180_000;
const MAX_INDEX_FAILURES = 5;
const INDEX_ERROR = "Failed to index the material. Retry indexing.";
const MAX_RESULTS = 5;
const MIN_SCORE = 0.25;

type IndexJob = { id: string; content: string; meeting_id: string; origin_key: string | null; index_failures: number };

export type MaterialHit = {
  material_id: string;
  title: string;
  filename: string | null;
  url: string | null;
  ordinal: number;
  start_offset: number;
  end_offset: number;
  excerpt: string;
  score: number;
  telegram_message_id?: number;
  telegram_sent_at?: string;
};

export type MaterialSearch = {
  status: "ready" | "empty" | "unavailable";
  hits: MaterialHit[];
};

@Injectable()
export class MaterialIndexService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MaterialIndexService.name);
  private readonly shutdown = new AbortController();
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;

  constructor(private readonly database: DatabaseService, private readonly embeddings: MaterialEmbeddingsService) {}

  onModuleInit() {
    if (!this.embeddings.isConfigured()) return;
    this.timer = setInterval(() => this.wake(), 1_000);
    this.timer.unref();
    this.wake();
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    this.shutdown.abort();
    await this.active;
  }

  async search(userId: string, meetingId: string, query: string, signal: AbortSignal, telegramOrigins?: string[]): Promise<MaterialSearch> {
    const imported = await this.searchImported(userId, meetingId, query, signal, telegramOrigins);
    if (!query.trim() || signal.aborted || telegramOrigins?.length === 0) return imported;
    // Read the archive after potentially slow embeddings so scope and grant checks are current.
    const archive = await searchTelegramArchive(this.database, userId, meetingId, query, telegramOrigins, MAX_RESULTS, signal)
      .catch(() => []);
    if (!archive.length || signal.aborted) return imported;
    const hits: MaterialHit[] = [];
    for (const hit of [archive[0], ...imported.hits, ...archive.slice(1)]) {
      if (!hits.some(existing => existing.material_id === hit.material_id &&
        (existing.excerpt.includes(hit.excerpt) || hit.excerpt.includes(existing.excerpt)))) hits.push(hit);
      if (hits.length === MAX_RESULTS) break;
    }
    return { status: "ready", hits };
  }

  private async searchImported(userId: string, meetingId: string, query: string, signal: AbortSignal, telegramOrigins?: string[]): Promise<MaterialSearch> {
    if (!query.trim()) return { status: "empty", hits: [] };
    const permission = telegramOrigins === undefined ? Prisma.empty : Prisma.sql`AND
      (m.origin_key IS NULL OR m.origin_key NOT LIKE 'telegram:%' OR m.origin_key = ANY(${telegramOrigins}::text[]))`;
    const indexed = await this.indexedSearch(userId, meetingId, query, signal, permission);
    if (signal.aborted || indexed.hits.length >= MAX_RESULTS) return indexed;
    try {
      // Imported sources are already approved for this meeting. Preparation can run before the index worker.
      const imports = await this.database.$queryRaw<{ id: string; title: string; filename: string | null;
        source_url: string | null; content: string; is_chat: boolean }[]>`
        SELECT m.id,m.title,m.filename,m.source_url,left(m.content,20000) AS content,m.origin_key LIKE 'telegram:%' AS is_chat
        FROM meeting_materials m JOIN meetings t ON t.id=m.meeting_id
        WHERE t.id=${meetingId}::uuid AND t.user_id=${userId}::uuid AND m.status='ready' AND m.content IS NOT NULL
          AND (m.origin_key LIKE 'telegram:%' OR m.origin_key LIKE 'drive:%') ${permission}
          AND (m.index_status<>'ready' OR ${!indexed.hits.length})
        ORDER BY m.updated_at DESC,m.id LIMIT ${MAX_RESULTS}`;
      const words = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu))].slice(0, 24);
      const hits = [...indexed.hits];
      for (const item of imports) {
        if (hits.length >= MAX_RESULTS || signal.aborted) break;
        const chunks = chunkMaterial(item.content);
        if (item.is_chat) chunks.reverse(); // Prefer the latest exchange for a tie.
        let best: (typeof chunks)[number] | undefined;
        let bestScore = -1;
        for (const chunk of chunks) {
          const lower = chunk.content.toLowerCase();
          const score = words.filter(word => lower.includes(word)).length;
          if (score > bestScore) { best = chunk; bestScore = score; }
        }
        if (best) hits.push({ material_id: item.id, title: item.title, filename: item.filename, url: item.source_url,
          ordinal: best.ordinal, start_offset: best.startOffset, end_offset: best.endOffset, excerpt: best.content, score: 0 });
      }
      return hits.length ? { status: "ready", hits } : indexed;
    } catch { return indexed; }
  }

  private async indexedSearch(userId: string, meetingId: string, query: string, signal: AbortSignal, permission: Prisma.Sql): Promise<MaterialSearch> {
    const filter = Prisma.sql`
      FROM "material_chunks" AS c
      JOIN "meeting_materials" AS m ON m."id" = c."material_id"
      JOIN "meetings" AS meeting ON meeting."id" = m."meeting_id"
      WHERE meeting."id" = ${meetingId}::uuid AND meeting."user_id" = ${userId}::uuid
        ${permission} AND m."status" = 'ready' AND m."index_status" = 'ready'
        AND c."embedding_model" = ${this.embeddings.model} AND c."dimensions" = ${this.embeddings.dimensions}
    `;
    try {
      const rows = await this.database.$queryRaw<{ available: boolean }[]>`
        SELECT EXISTS (SELECT 1 ${filter}) AS available
      `;
      if (!rows[0]?.available) return { status: "empty", hits: [] };
      if (!this.embeddings.isConfigured()) return { status: "unavailable", hits: [] };
      const [embedding] = await this.embeddings.embed([query.slice(0, 4000)], signal);
      signal.throwIfAborted();
      const hits = await this.database.$queryRaw<MaterialHit[]>`
        WITH candidates AS MATERIALIZED (
          SELECT c."material_id", m."title", m."filename", m."source_url" AS url, c."ordinal",
            c."start_offset", c."end_offset", c."content" AS excerpt, c."embedding"
          ${filter}
        ), ranked AS (
          SELECT "material_id", "title", "filename", url, "ordinal", "start_offset", "end_offset", excerpt,
            1 - ("embedding" <=> ${vector(embedding)}::vector) AS score
          FROM candidates
        )
        SELECT * FROM ranked WHERE score >= ${MIN_SCORE}
        ORDER BY score DESC, "material_id", "ordinal" LIMIT ${MAX_RESULTS}
      `;
      return { status: hits.length ? "ready" : "empty", hits };
    } catch {
      return { status: "unavailable", hits: [] };
    }
  }

  private wake() {
    if (this.active || this.shutdown.signal.aborted) return;
    this.active = this.runOne()
      .catch(() => this.logger.warn("Failed to process material indexing queue"))
      .finally(() => { this.active = undefined; });
  }

  private async runOne() {
    const attemptId = randomUUID();
    const [job] = await this.database.$queryRaw<IndexJob[]>`
      UPDATE "meeting_materials"
      SET "index_status" = 'processing', "index_attempt_id" = ${attemptId}::uuid,
          "index_started_at" = clock_timestamp(), "updated_at" = clock_timestamp()
      WHERE "id" = (
        SELECT "id" FROM "meeting_materials"
        WHERE "status" = 'ready' AND "content" IS NOT NULL AND (
          (index_status = 'pending' AND (index_retry_at IS NULL OR index_retry_at <= now())) OR
          (index_status = 'processing' AND index_started_at <= now() - ${LEASE_MS} * interval '1 millisecond')
        )
        ORDER BY "updated_at", "id" LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      RETURNING "id", "content", "meeting_id", "origin_key", index_failures
    `;
    if (!job) return;
    await runWithOperation({ operationId: attemptId, meetingId: job.meeting_id }, () => this.processJob(job, attemptId));
  }

  private async processJob(job: IndexJob, attemptId: string) {
    const where = { id: job.id, indexStatus: "processing", indexAttemptId: attemptId };
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(120_000)]);
    const startedAt = Date.now();
    let chunkMs = 0;
    let embedMs = 0;
    try {
      const chunkStart = Date.now();
      const chunks = chunkMaterial(job.content);
      chunkMs = Date.now() - chunkStart;
      if (!chunks.length) throw new Error("Empty material");
      const rows: Prisma.Sql[] = [];
      for (let offset = 0; offset < chunks.length; offset += BATCH_SIZE) {
        const batch = chunks.slice(offset, offset + BATCH_SIZE);
        const embedStart = Date.now();
        const embeddings = await this.embeddings.embed(batch.map((chunk) => chunk.content), signal);
        embedMs += Date.now() - embedStart;
        for (const [index, chunk] of batch.entries()) {
          rows.push(Prisma.sql`(${job.id}::uuid, ${chunk.ordinal}, ${chunk.content}, ${chunk.startOffset},
            ${chunk.endOffset}, ${this.embeddings.model}, ${this.embeddings.dimensions}, ${vector(embeddings[index])}::vector)`);
        }
      }
      signal.throwIfAborted();
      const storeStart = Date.now();
      await this.database.$transaction(async (tx) => {
        const previouslySearchable = job.origin_key?.startsWith("telegram:") || job.origin_key?.startsWith("drive:");
        if (!previouslySearchable) await tx.$queryRaw`SELECT id FROM meetings WHERE id=${job.meeting_id}::uuid FOR UPDATE`;
        const owned = await tx.meetingMaterial.updateMany({
          where,
          data: { indexStatus: "ready", indexFailures: 0, indexRetryAt: null, indexError: null, indexAttemptId: null, indexStartedAt: null },
        });
        if (!owned.count) return;
        await tx.$executeRaw`DELETE FROM "material_chunks" WHERE "material_id" = ${job.id}::uuid`;
        await tx.$executeRaw`
          INSERT INTO "material_chunks" ("material_id", "ordinal", "content", "start_offset", "end_offset",
            "embedding_model", "dimensions", "embedding") VALUES ${Prisma.join(rows)}
        `;
        if (!previouslySearchable) {
          // Keep an in-flight calendar preparation alive when a previously unavailable source finishes indexing.
          await tx.meetingBriefing.updateMany({
            where: { meetingId: job.meeting_id, calendarScope: { not: Prisma.DbNull } },
            data: { id: randomUUID(), status: "queued", payload: Prisma.DbNull, error: null },
          });
        }
      });
      const storeMs = Date.now() - storeStart;
      this.logger.log({
        event: "material_index_timed",
        material_id: job.id,
        chunks: rows.length,
        chunk_ms: chunkMs,
        embed_ms: embedMs,
        store_ms: storeMs,
        total_ms: Date.now() - startedAt,
        ...operationLogFields(),
      });
    } catch {
      if (!this.shutdown.signal.aborted) this.logger.warn({ event: "material_index_failed", ...operationLogFields() });
      // Shutdown and expired leases do not consume the provider failure budget.
      const failures = job.index_failures + (this.shutdown.signal.aborted ? 0 : 1);
      const retry = failures < MAX_INDEX_FAILURES;
      const backoff = this.shutdown.signal.aborted ? 0 : 5_000 * 2 ** (failures - 1);
      await this.database.meetingMaterial.updateMany({ where, data: {
        indexStatus: retry ? "pending" : "failed", indexError: retry ? null : INDEX_ERROR,
        indexFailures: failures, indexRetryAt: retry && backoff ? new Date(Date.now() + backoff) : null,
        indexAttemptId: null, indexStartedAt: null,
      } });
    }
  }
}

function vector(embedding: number[]) {
  return `[${embedding.join(",")}]`;
}
