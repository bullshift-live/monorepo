-- Nullable columns leave the existing archive in place. An unversioned, nonempty
-- extraction will be revisited by the bounded portrait worker after cutover.
ALTER TABLE telegram_context_messages ADD COLUMN portrait_version smallint;
ALTER TABLE telegram_context_cursors ADD COLUMN portrait_due_v2 timestamptz;
