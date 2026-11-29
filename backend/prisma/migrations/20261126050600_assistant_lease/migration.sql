ALTER TABLE assistant_requests ADD COLUMN lease_token uuid, ADD COLUMN lease_until timestamptz;
CREATE INDEX assistant_requests_pending ON assistant_requests(session_id, created_at, request_id)
  WHERE status IN ('queued', 'processing');
