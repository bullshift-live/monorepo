CREATE TABLE "meeting_materials" (
    "id" UUID NOT NULL,
    "meeting_id" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "content" TEXT,
    "filename" TEXT,
    "source_url" TEXT,
    "error" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "meeting_materials_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "meeting_materials_meeting_id_fkey" FOREIGN KEY ("meeting_id") REFERENCES "meetings"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "meeting_materials_meeting_created_idx" ON "meeting_materials"("meeting_id", "created_at");
CREATE INDEX "meeting_materials_status_updated_idx" ON "meeting_materials"("status", "updated_at");
