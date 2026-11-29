ALTER TABLE telegram_context_cursors ADD COLUMN relation_review_due timestamptz;

CREATE FUNCTION portrait_fact_is_grounded(fact jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT CASE fact->>'kind'
    WHEN 'priority' THEN fact @> '{"priority_version":2}'::jsonb
    WHEN 'agreement' THEN fact @> '{"relation_version":1}'::jsonb
    WHEN 'shared_goal' THEN fact @> '{"relation_version":1}'::jsonb
    WHEN 'shared_context' THEN fact @> '{"relation_version":1}'::jsonb
    ELSE true END
$$;

CREATE FUNCTION portrait_needs_relation_review(facts jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN EXISTS (SELECT 1 FROM jsonb_array_elements(facts) f WHERE NOT portrait_fact_is_grounded(f));

-- Only the previous binary calls this predicate. Teach it to leave future
-- priority markers alone before the new writer can publish its first v2 fact.
CREATE OR REPLACE FUNCTION portrait_has_unscoped_priority(facts jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT EXISTS (SELECT 1 FROM jsonb_array_elements(facts) f WHERE f->>'kind'='priority'
    AND NOT (f @> '{"priority_version":1}'::jsonb OR f @> '{"priority_version":2}'::jsonb))
$$;
