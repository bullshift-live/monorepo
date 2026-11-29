ALTER TABLE telegram_context_cursors
  ADD COLUMN webhook_generation bigint NOT NULL DEFAULT 0,
  ADD COLUMN last_webhook_at timestamptz;
