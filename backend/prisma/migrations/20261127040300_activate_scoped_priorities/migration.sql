BEGIN;

CREATE INDEX telegram_portrait_due_with_review
  ON telegram_context_cursors(coalesce(portrait_due_v3, priority_review_due), grant_id)
  WHERE coalesce(portrait_due_v3, priority_review_due) IS NOT NULL;

CREATE OR REPLACE VIEW telegram_person_portrait_facts AS
SELECT g.user_id,g.person_id,g.grant_id,g.chat_id,m.message_id,m.sent_at,
  f->>'kind' AS kind,f->>'text' AS text,
  coalesce(nullif(lower(btrim(f->>'topic_key')),''),lower(btrim(f->>'text'))) AS topic_key
FROM telegram_portrait_grants g JOIN telegram_context_messages m USING(user_id,session_id,chat_id)
CROSS JOIN LATERAL jsonb_array_elements(m.portrait_facts) f
WHERE m.portrait_version=3 AND m.portrait_person_id=g.person_id AND m.portrait_source_verified AND m.invitation_eligible AND NOT m.outgoing AND m.portrait_facts <> '[]'::jsonb
  AND (f->>'kind'<>'priority' OR f @> '{"priority_version":1}'::jsonb);

UPDATE telegram_context_cursors c SET priority_review_due=statement_timestamp()
  WHERE EXISTS (SELECT 1 FROM telegram_context_messages m
    WHERE (m.user_id,m.session_id,m.chat_id)=(c.user_id,c.session_id,c.chat_id)
      AND m.portrait_version=3 AND NOT m.outgoing AND m.portrait_source_verified AND m.invitation_eligible
      AND portrait_has_unscoped_priority(m.portrait_facts) AND (c.portrait_since IS NULL OR m.sent_at>=c.portrait_since));

COMMIT;
