CREATE TABLE "person_memory_vectors" (
  "source_id" UUID PRIMARY KEY,
  "person_id" UUID NOT NULL REFERENCES "people"("id") ON DELETE CASCADE,
  "report_id" UUID NOT NULL REFERENCES "meeting_reports"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "commitment_id" UUID REFERENCES "commitments"("id") ON DELETE CASCADE,
  "content_hash" TEXT NOT NULL,
  "model" TEXT NOT NULL,
  "dimensions" INTEGER NOT NULL CHECK ("dimensions" BETWEEN 1 AND 3072),
  "embedding" vector NOT NULL CHECK (vector_dims("embedding") = "dimensions")
);
CREATE INDEX "person_memory_vectors_person_idx" ON "person_memory_vectors"("person_id");

CREATE VIEW "person_memory_items" AS
WITH available AS (
  SELECT m."user_id", m."person_id", m."id" AS "meeting_id", r."id" AS "report_id",
    r."confirmed_at", btrim(COALESCE(r."reviewed_payload", r."payload")->>'summary') AS summary
  FROM "meeting_reports" r
  JOIN "meetings" m ON m."id"=r."meeting_id"
  JOIN "people" p ON p."id"=m."person_id" AND p."user_id"=m."user_id"
  WHERE r."status"='ready' AND r."confirmed_at" IS NOT NULL
), items AS (
  SELECT a.*, a."report_id" AS "source_id", NULL::uuid AS "commitment_id", 'report'::text AS "kind",
    left(a.summary, 2500) AS "content"
  FROM available a WHERE a.summary <> ''
  UNION ALL
  SELECT a.*, c."id", c."id", 'commitment'::text,
    concat_ws(' · ', c."what", c."who", to_char(c."due_date", 'YYYY-MM-DD'))
  FROM available a JOIN "commitments" c ON c."report_id"=a."report_id" AND c."person_id"=a."person_id"
  WHERE c."status"='open'
)
SELECT "user_id","person_id","meeting_id","report_id","source_id","commitment_id","kind","content","confirmed_at",
  encode(sha256(convert_to("content",'UTF8')), 'hex') AS "content_hash"
FROM items;
