ALTER TABLE knowledge_passages
  ADD COLUMN embedding vector,
  ADD COLUMN embedding_model text,
  ADD COLUMN embedding_retry_at timestamptz;
