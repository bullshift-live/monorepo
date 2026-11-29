ALTER TABLE telegram_context_cursors
  ADD COLUMN portrait_due_v3 timestamptz,
  ADD COLUMN portrait_bootstrap_at timestamptz(3) NOT NULL DEFAULT now(),
  ADD COLUMN portrait_since timestamptz(3);
