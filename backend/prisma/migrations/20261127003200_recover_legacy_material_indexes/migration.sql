-- Earlier workers used the same terminal error for an expired lease and provider failures.
-- Give those legacy documents one new, bounded indexing cycle.
UPDATE meeting_materials
SET index_status = 'pending', index_error = NULL, index_attempt_id = NULL,
    index_started_at = NULL, index_failures = 0, index_retry_at = NULL
WHERE status = 'ready' AND content IS NOT NULL AND index_status = 'failed'
  AND index_failures = 0 AND index_error = 'Failed to index the material. Retry indexing.';
