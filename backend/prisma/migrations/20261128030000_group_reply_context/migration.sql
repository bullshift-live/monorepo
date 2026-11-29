ALTER TABLE telegram_group_notification_messages
  ADD COLUMN reply_to_id integer,
  ADD COLUMN link_preview text;
