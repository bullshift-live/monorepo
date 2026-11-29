-- Pending work and its next attempt remain in auto_preparations.
DROP TRIGGER context_preparation_notify ON auto_preparations;
DROP FUNCTION notify_context_preparation();
DROP TABLE context_notifications;
