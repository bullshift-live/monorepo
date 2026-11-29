import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { Prisma, PrismaClient } from "@prisma/client";

export type QueryResult<T> = { rows: T[]; rowCount: number };
export type SqlExecutor = { query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>> };

/**
 * Shared Prisma/PostgreSQL connection. The query adapter is retained while the
 * existing transactional workflows are migrated to generated Prisma models.
 * New persistence code should use Prisma model delegates directly.
 */
@Injectable()
export class DatabaseService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  readonly ready = Promise.resolve();

  async onModuleInit() { await this.$connect(); }

  async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
    const statement = sql.trimStart();
    if (/^(select|with)\b/i.test(statement) || /\breturning\b/i.test(statement)) {
      const rows = await this.$queryRawUnsafe<T[]>(sql, ...params);
      return { rows, rowCount: rows.length };
    }
    const rowCount = await this.$executeRawUnsafe(sql, ...params);
    return { rows: [], rowCount };
  }

  async transaction<T>(callback: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    return this.$transaction((client) => callback({
      query: async <R = Record<string, unknown>>(sql: string, params: unknown[] = []) => {
        const statement = sql.trimStart();
        if (/^(select|with)\b/i.test(statement) || /\breturning\b/i.test(statement)) {
          const rows = await client.$queryRawUnsafe<R[]>(sql, ...params);
          return { rows, rowCount: rows.length };
        }
        const rowCount = await client.$executeRawUnsafe(sql, ...params);
        return { rows: [], rowCount };
      },
    }), { maxWait: 10_000, timeout: 30_000, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  async onModuleDestroy() { await this.$disconnect(); }
}
