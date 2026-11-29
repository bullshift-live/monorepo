ALTER TABLE knowledge_items
  ADD COLUMN call_event_id bigint REFERENCES assistant_events(id) ON DELETE SET NULL,
  ADD COLUMN telegram_grant_id uuid REFERENCES telegram_context_cursors(grant_id) ON DELETE SET NULL,
  ADD COLUMN telegram_message_id integer,
  ADD CONSTRAINT knowledge_decision_source_exclusive CHECK (
    num_nonnulls(source_id, call_event_id, telegram_message_id) <= 1
    AND (telegram_grant_id IS NULL OR telegram_message_id IS NOT NULL)
    AND (kind='decision' OR num_nonnulls(call_event_id, telegram_message_id)=0)
  );
CREATE INDEX knowledge_decision_call ON knowledge_items(call_event_id) WHERE call_event_id IS NOT NULL;
CREATE INDEX knowledge_decision_telegram ON knowledge_items(telegram_grant_id) WHERE telegram_grant_id IS NOT NULL;

-- Both picker and retrieval read these live views. A citation is one retained utterance or message.
CREATE VIEW knowledge_call_evidence AS
  SELECT t.user_id, participant.person_id, e.id AS event_id, t.title, t.id AS meeting_id,
    e.payload->>'transcript' AS body, t.updated_at AS occurred_at
  FROM meetings t
  CROSS JOIN LATERAL (
    SELECT t.person_id WHERE t.person_id IS NOT NULL
    UNION SELECT mp.person_id FROM meeting_participants mp WHERE mp.meeting_id=t.id
  ) participant
  JOIN assistant_sessions s ON s.meeting_id=t.id AND s.user_id=t.user_id
  JOIN assistant_events e ON e.session_id=s.id
  WHERE t.status='ended' AND t.retain_transcript AND e.payload->>'type'='transcript.final'
    AND jsonb_typeof(e.payload->'transcript')='string' AND btrim(e.payload->>'transcript')<>''
    AND NOT EXISTS (SELECT 1 FROM assistant_events a WHERE a.session_id=s.id
      AND a.payload->>'action'='next_hint' AND a.payload->>'request_id'=e.payload->>'request_id');

CREATE VIEW knowledge_telegram_evidence AS
  SELECT c.user_id, p.id AS person_id, c.grant_id, h.message_id, p.name AS title,
    h.sent_at AS occurred_at, h.body
  FROM telegram_context_cursors c
  JOIN telegram_context_messages h USING(user_id,session_id,chat_id)
  JOIN telegram_selected_chats g USING(session_id,chat_id)
  JOIN telegram_sessions s ON s.id=c.session_id
  JOIN auth_identities a ON a.user_id=c.user_id AND a.provider='telegram' AND a.subject=s.telegram_user->>'id'
  JOIN app_users u ON u.id=c.user_id
  JOIN people_identities i ON i.user_id=c.user_id AND i.provider='telegram' AND i.external_id=c.chat_id
  JOIN people p ON p.id=i.person_id AND p.user_id=c.user_id
  WHERE (u.personal_telegram_enabled IS NULL OR (u.personal_telegram_enabled AND s.app_owner_id=u.id))
    AND s.revoked_at IS NULL AND s.expires_at>statement_timestamp()
    AND c.checked AND c.fresh_until>statement_timestamp() AND btrim(h.body)<>'';
