CREATE EXTENSION IF NOT EXISTS vector;

ALTER TABLE "meeting_materials"
    ADD COLUMN "index_status" TEXT NOT NULL DEFAULT 'pending',
    ADD COLUMN "index_attempt_id" UUID,
    ADD COLUMN "index_started_at" TIMESTAMPTZ(6),
    ADD COLUMN "index_error" TEXT;

CREATE INDEX "meeting_materials_index_queue_idx" ON "meeting_materials"("index_status", "status", "updated_at");

CREATE TABLE "material_chunks" (
    "material_id" UUID NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "content" TEXT NOT NULL,
    "start_offset" INTEGER NOT NULL,
    "end_offset" INTEGER NOT NULL,
    "embedding_model" TEXT NOT NULL,
    "dimensions" INTEGER NOT NULL,
    "embedding" vector NOT NULL,
    CONSTRAINT "material_chunks_pkey" PRIMARY KEY ("material_id", "ordinal"),
    CONSTRAINT "material_chunks_material_id_fkey" FOREIGN KEY ("material_id") REFERENCES "meeting_materials"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "material_chunks_embedding_dims_check" CHECK ("dimensions" BETWEEN 1 AND 3072 AND vector_dims("embedding") = "dimensions")
);
