import { participantMail } from "./meeting-correspondence";
import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { DatabaseService } from "../database/database.service";
import { MaterialEmbeddingsService } from "../meetings/material-embeddings.service";

type Passage = { item_id: string; ordinal: number; text: string };
type Match = { origin_key?: string; title:string; revision:string | null; item_id: string; text: string; location: string | null };

@Injectable()
export class KnowledgeEmbeddingsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(KnowledgeEmbeddingsService.name);
  private readonly shutdown = new AbortController();
  private timer?: NodeJS.Timeout;
  private maintenanceAfter = 0;
  private active?: Promise<void>;

  constructor(private readonly db: DatabaseService, private readonly embeddings: MaterialEmbeddingsService) {}

  onModuleInit() {
    if (!this.embeddings.isConfigured()) return;
    this.timer = setInterval(() => {
      if (!this.active) this.active = this.indexBatch()
        .catch(() => { if (!this.shutdown.signal.aborted) this.logger.warn("Knowledge embedding batch deferred"); })
        .finally(() => { this.active = undefined; });
    }, 2000);
    this.timer.unref();
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    this.shutdown.abort();
    await this.active;
  }

  async indexBatch() {
    const model = this.embeddings.model;
    const dimensions = this.embeddings.dimensions;
    if (Date.now() >= this.maintenanceAfter) {
      // Reset a bounded batch after an embedding model change. Normal idle polls use the partial queue index.
      this.maintenanceAfter = Date.now() + 60_000;
      await this.db.$executeRaw`
        WITH stale AS (
          SELECT item_id,ordinal FROM knowledge_passages WHERE embedding IS NOT NULL
          AND (embedding_model IS DISTINCT FROM ${model} OR embedding_dimensions IS DISTINCT FROM ${dimensions})
          LIMIT 240 FOR UPDATE SKIP LOCKED
        ) UPDATE knowledge_passages p SET embedding=NULL,embedding_retry_at=NULL
          FROM stale WHERE p.item_id=stale.item_id AND p.ordinal=stale.ordinal`;
    }
    // Lease each batch in a short transaction. Another worker can retry after failure or shutdown.
    const rows = await this.db.$queryRaw<Passage[]>`
      WITH batch AS (
        SELECT item_id,ordinal FROM knowledge_passages
        WHERE embedding IS NULL
          AND (embedding_retry_at IS NULL OR embedding_retry_at <= now())
        ORDER BY item_id,ordinal LIMIT 24 FOR UPDATE SKIP LOCKED
      )
      UPDATE knowledge_passages p SET embedding_retry_at = now() + interval '2 minutes'
      FROM batch b WHERE p.item_id=b.item_id AND p.ordinal=b.ordinal
      RETURNING p.item_id,p.ordinal,p.text`;
    if (!rows.length) return;
    const vectors = await this.embeddings.embed(rows.map(row => row.text), this.shutdown.signal);
    const values = rows.map((row, i) => Prisma.sql`(${row.item_id}::uuid,${row.ordinal}::integer,${row.text},${JSON.stringify(vectors[i])}::vector)`);
    // A simultaneous Drive reimport can replace the same ordinal with different content.
    await this.db.$executeRaw`
      UPDATE knowledge_passages p SET embedding=v.embedding, embedding_model=${model}, embedding_dimensions=${dimensions}, embedding_retry_at=NULL
      FROM (VALUES ${Prisma.join(values)}) AS v(item_id,ordinal,source_text,embedding)
      WHERE p.item_id=v.item_id AND p.ordinal=v.ordinal AND p.text=v.source_text`;
  }

  async search(ids: string[], query: string, signal: AbortSignal): Promise<Match[]> {
    if (!ids.length) return [];
    return this.searchScope(Prisma.sql`item_id IN (${Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`))})`, query, signal);
  }

  searchMailbox(userId:string, meetingId:string, query:string, signal:AbortSignal) {
    const scope = Prisma.sql`item_id IN (SELECT k.id FROM knowledge_items k JOIN meetings m ON m.user_id=k.user_id
      WHERE (k.gmail_mailbox_id IS NOT NULL OR k.origin_key LIKE 'notion:%') AND k.enabled AND k.status='ready' AND k.user_id=${userId}::uuid AND m.id=${meetingId}::uuid)`;
    return this.searchScope(scope, query, signal, participantMail(userId,meetingId,Prisma.sql`location`));
  }

  private async searchScope(scope:Prisma.Sql, query:string, signal:AbortSignal, preferred = Prisma.sql`false`):Promise<Match[]> {
    if (!query.trim() || !this.embeddings.isConfigured() || signal.aborted) return [];
    const filter = Prisma.sql`${scope} AND embedding_model=${this.embeddings.model}
      AND embedding_dimensions=${this.embeddings.dimensions} AND embedding IS NOT NULL`;
    try {
      const [row] = await this.db.$queryRaw<{available: boolean}[]>`SELECT EXISTS(SELECT 1 FROM knowledge_passages WHERE ${filter}) AS available`;
      if (!row.available) return [];
      const [vector] = await this.embeddings.embed([query.slice(0, 4000)], AbortSignal.any([signal, AbortSignal.timeout(1800)]));
      return await this.db.$transaction(async tx => {
        await tx.$executeRaw`SET LOCAL statement_timeout = '700ms'`;
        const matches = await tx.$queryRaw<Match[]>`
          WITH nearest AS (
            SELECT item_id,ordinal, ${preferred} AS preferred, embedding <=> ${JSON.stringify(vector)}::vector AS distance
            FROM knowledge_passages WHERE ${filter}
          ) SELECT p.item_id,p.text,p.location,k.title,k.origin_key,k.content_digest AS revision FROM nearest n
            JOIN knowledge_passages p USING(item_id,ordinal) JOIN knowledge_items k ON k.id=p.item_id
            WHERE n.distance <= 0.75 ORDER BY n.distance - CASE WHEN n.preferred THEN 0.1 ELSE 0 END,n.item_id,n.ordinal LIMIT 5`;
        return matches;
      });
    } catch { return []; }
  }
}
