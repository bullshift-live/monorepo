ALTER TABLE "meetings" DROP CONSTRAINT "meetings_status_check";
ALTER TABLE "meetings" ADD CONSTRAINT "meetings_status_check"
  CHECK ("status" IN ('draft', 'ending', 'ended'));

CREATE TABLE "meeting_reports" (
  "id" UUID NOT NULL PRIMARY KEY,
  "meeting_id" UUID NOT NULL UNIQUE REFERENCES "meetings"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "status" TEXT NOT NULL CHECK ("status" IN ('queued', 'processing', 'ready', 'failed')),
  "payload" JSONB,
  "reviewed_payload" JSONB,
  "confirmed_at" TIMESTAMPTZ(6),
  "error" TEXT,
  "updated_at" TIMESTAMPTZ(6) NOT NULL
);
CREATE INDEX "meeting_reports_status_updated_idx" ON "meeting_reports"("status", "updated_at");
