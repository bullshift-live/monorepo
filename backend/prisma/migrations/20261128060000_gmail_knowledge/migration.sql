ALTER TABLE "GmailMailbox"
  ADD COLUMN "knowledgeEnabled" boolean NOT NULL DEFAULT false,
  ADD COLUMN "knowledgeDue" timestamptz(6) NOT NULL DEFAULT now(),
  ADD COLUMN "knowledgeClaim" uuid,
  ADD COLUMN "knowledgePage" text,
  ADD COLUMN "knowledgeHistory" text,
  ADD COLUMN "knowledgeBaseline" text,
  ADD COLUMN "knowledgeFailures" integer NOT NULL DEFAULT 0;
CREATE INDEX "GmailMailbox_knowledgeEnabled_knowledgeDue_idx" ON "GmailMailbox" ("knowledgeEnabled","knowledgeDue");
ALTER TABLE knowledge_items ADD COLUMN gmail_mailbox_id uuid REFERENCES "GmailMailbox"(id) ON DELETE CASCADE ON UPDATE CASCADE;
CREATE INDEX knowledge_items_gmail_mailbox_id_idx ON knowledge_items(gmail_mailbox_id);

-- Revoking a grant or disabling indexing invalidates evidence and fences in-flight imports.
CREATE FUNCTION clear_gmail_knowledge() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM knowledge_items WHERE gmail_mailbox_id=NEW.id;
  NEW."knowledgeClaim" := NULL;
  NEW."knowledgeHistory" := NULL;
  NEW."knowledgeBaseline" := NULL;
  NEW."knowledgePage" := NULL;
  NEW."knowledgeFailures" := 0;
  NEW."knowledgeDue" := now();
  RETURN NEW;
END $$;
CREATE TRIGGER gmail_knowledge_revoked BEFORE UPDATE ON "GmailMailbox"
FOR EACH ROW WHEN ((NEW.revoked AND NOT OLD.revoked) OR (OLD."knowledgeEnabled" AND NOT NEW."knowledgeEnabled"))
EXECUTE FUNCTION clear_gmail_knowledge();
