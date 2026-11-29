ALTER TABLE app_users ADD COLUMN personal_telegram_enabled boolean,
  ADD COLUMN personal_telegram_generation integer NOT NULL DEFAULT 0;
ALTER TABLE telegram_sessions ADD COLUMN app_owner_id uuid UNIQUE REFERENCES app_users(id) ON DELETE CASCADE;
