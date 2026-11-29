import type { Prisma } from "@prisma/client";

export async function syncReportCommitments(tx: Prisma.TransactionClient, reportId: string) {
  // Called in the same transaction that confirms the report. Matching rows preserve manual tracking changes.
  await tx.$executeRaw`
    WITH desired AS MATERIALIZED (
      SELECT * FROM "confirmed_report_commitment_items" WHERE "report_id"=${reportId}::uuid
    ), removed AS (
      DELETE FROM "commitments" c WHERE c."report_id"=${reportId}::uuid
        AND NOT EXISTS (SELECT 1 FROM desired d WHERE d."source_key"=c."source_key")
    )
    INSERT INTO "commitments" AS c ("report_id","person_id","source_key","who","what","due_date","event_ids")
    SELECT "report_id","person_id","source_key","who","what","due_date","event_ids" FROM desired
    ON CONFLICT ("report_id","source_key") DO UPDATE
    SET "event_ids"=EXCLUDED."event_ids", "updated_at"=clock_timestamp()
    WHERE c."event_ids" IS DISTINCT FROM EXCLUDED."event_ids"
  `;
}
