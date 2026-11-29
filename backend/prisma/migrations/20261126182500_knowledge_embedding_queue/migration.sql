ALTER TABLE knowledge_passages ADD COLUMN embedding_dimensions integer;
CREATE INDEX knowledge_embedding_queue ON knowledge_passages(item_id,ordinal) WHERE embedding IS NULL;
