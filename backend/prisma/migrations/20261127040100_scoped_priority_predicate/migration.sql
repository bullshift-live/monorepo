ALTER TABLE telegram_context_cursors ADD COLUMN priority_review_due timestamptz;

-- Used by both the pending index and the worker. Scope is attested by the
-- extractor after checking the grounding evidence, never by the SQL migration.
CREATE FUNCTION portrait_has_unscoped_priority(facts jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT EXISTS (SELECT 1 FROM jsonb_array_elements(facts) f
    WHERE f->>'kind'='priority' AND NOT f @> '{"priority_version":1}'::jsonb)
$$;
