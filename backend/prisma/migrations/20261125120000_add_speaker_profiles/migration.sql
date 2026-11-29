-- Add speaker_profiles column to people table
ALTER TABLE "people" ADD COLUMN "speaker_profiles" jsonb NOT NULL DEFAULT '{}';

-- Create assistant_turn_embeddings table
CREATE TABLE "assistant_turn_embeddings" (
  "session_id" uuid NOT NULL REFERENCES "assistant_sessions"("id") ON DELETE CASCADE,
  "request_id" text NOT NULL,
  "model" text NOT NULL,
  "embedding" jsonb NOT NULL,
  "created_at" timestamptz(6) NOT NULL DEFAULT now(),
  PRIMARY KEY ("session_id", "request_id")
);

-- Index for cleanup queries
CREATE INDEX "assistant_turn_embeddings_session_idx" ON "assistant_turn_embeddings"("session_id");
