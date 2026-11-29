-- Both picker and retrieval read these live views. A citation is one retained utterance or message.
CREATE OR REPLACE VIEW knowledge_call_evidence AS
  SELECT t.user_id, participant.person_id, e.id AS event_id,
    t.title || ' · ' || CASE
      WHEN turns.count > 1 THEN 'Несколько реплик'
      WHEN turns.count = 1 THEN turns.single_author
      WHEN e.payload->>'speaker' = 'user' THEN 'Вы'
      ELSE 'Говорящий не установлен'
    END AS title, t.id AS meeting_id,
    CASE WHEN turns.count > 1 THEN turns.labelled_transcript ELSE e.payload->>'transcript' END AS body, t.updated_at AS occurred_at,
    CASE WHEN turns.count > 1 THEN turns.segments END AS segments
  FROM meetings t
  CROSS JOIN LATERAL (
    SELECT t.person_id WHERE t.person_id IS NOT NULL
    UNION SELECT mp.person_id FROM meeting_participants mp WHERE mp.meeting_id=t.id
  ) participant
  JOIN assistant_sessions s ON s.meeting_id=t.id AND s.user_id=t.user_id
  JOIN assistant_events e ON e.session_id=s.id
  -- Every participant can refer to a meeting as evidence. Attribute the words
  -- using the recorded segments rather than the person selected in the picker.
  LEFT JOIN LATERAL (
    SELECT count(*) AS count, min(author.label) AS single_author,
      string_agg(author.label || ': ' || (segment->>'transcript'), E'\n' ORDER BY ordinal) AS labelled_transcript,
      jsonb_agg(jsonb_build_object('author',author.label,'text',segment->>'transcript') ORDER BY ordinal) AS segments
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e.payload->'segments')='array'
      THEN e.payload->'segments' ELSE '[]'::jsonb END) WITH ORDINALITY AS seg(segment,ordinal)
    CROSS JOIN LATERAL (SELECT CASE
      WHEN segment->>'speaker'='user' THEN 'Вы'
      WHEN segment->>'speaker'='other' AND segment->>'person_id' IS NOT NULL AND btrim(segment->>'person_name') <> ''
        THEN left(btrim(segment->>'person_name'),160)
      ELSE 'Говорящий не установлен' END AS label) author
    WHERE jsonb_typeof(segment->'transcript')='string' AND btrim(segment->>'transcript')<>''
  ) turns ON true
  WHERE t.status='ended' AND t.retain_transcript AND e.payload->>'type'='transcript.final'
    AND jsonb_typeof(e.payload->'transcript')='string' AND btrim(e.payload->>'transcript')<>''
    AND NOT EXISTS (SELECT 1 FROM assistant_events a WHERE a.session_id=s.id
      AND a.payload->>'action'='next_hint' AND a.payload->>'request_id'=e.payload->>'request_id');

CREATE OR REPLACE VIEW knowledge_telegram_evidence AS
  SELECT c.user_id, p.id AS person_id, c.grant_id, h.message_id,
    'Чат с ' || p.name || ' · ' || CASE
      WHEN NOT h.invitation_eligible OR NOT h.portrait_source_verified THEN 'Автор не подтверждён'
      WHEN h.outgoing THEN 'Автор: Вы'
      ELSE 'Автор: ' || p.name END AS title,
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
