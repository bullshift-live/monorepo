BEGIN;

CREATE TABLE "commitments" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  "person_id" UUID NOT NULL REFERENCES "people"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "report_id" UUID NOT NULL REFERENCES "meeting_reports"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "source_key" TEXT NOT NULL,
  "who" TEXT,
  "what" TEXT NOT NULL,
  "due_date" DATE,
  "status" TEXT NOT NULL DEFAULT 'open' CHECK ("status" IN ('open','done','cancelled')),
  "event_ids" JSONB NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "commitments_report_source_key" UNIQUE ("report_id", "source_key")
);

CREATE INDEX "commitments_person_status_due_idx" ON "commitments"("person_id", "status", "due_date");

CREATE VIEW "confirmed_report_commitment_items" AS
SELECT DISTINCT ON (r."id", item."source_key")
  r."id" AS "report_id", p."id" AS "person_id", item."source_key",
  item."entry"->>'who' AS "who", item."entry"->>'what' AS "what",
  NULLIF(item."entry"->>'due_date', '')::date AS "due_date",
  COALESCE(item."entry"->'event_ids', '[]'::jsonb) AS "event_ids"
FROM "meeting_reports" r
JOIN "meetings" m ON m."id" = r."meeting_id"
JOIN "people" p ON p."id" = m."person_id" AND p."user_id" = m."user_id"
CROSS JOIN LATERAL (
  SELECT e."entry", e."ordinality", encode(sha256(convert_to(jsonb_build_array(
    e."entry"->'who', e."entry"->'what', e."entry"->'due_date'
  )::text, 'UTF8')), 'hex') AS "source_key"
  FROM jsonb_array_elements(CASE
    WHEN jsonb_typeof(COALESCE(r."reviewed_payload", r."payload")->'commitments') = 'array'
    THEN COALESCE(r."reviewed_payload", r."payload")->'commitments' ELSE '[]'::jsonb
  END) WITH ORDINALITY AS e("entry", "ordinality")
  WHERE jsonb_typeof(e."entry"->'what') = 'string' AND btrim(e."entry"->>'what') <> ''
) item
WHERE r."status" = 'ready' AND r."confirmed_at" IS NOT NULL
ORDER BY r."id", item."source_key", item."ordinality";

INSERT INTO "commitments" ("report_id","person_id","source_key","who","what","due_date","event_ids")
SELECT "report_id","person_id","source_key","who","what","due_date","event_ids"
FROM "confirmed_report_commitment_items";

COMMIT;
