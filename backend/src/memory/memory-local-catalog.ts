import { isConversationTurn } from "../assistant/report-retention";

// Search and replay use the same source permissions. Report-saved moments have a separate
// identity from their live transcript event: report retention preserves selected excerpts.
export const scope = `
  WITH roster AS (
    SELECT m.* FROM meetings m WHERE m.user_id=$1::uuid AND ($2::uuid IS NULL OR
      EXISTS (SELECT FROM people p WHERE p.user_id=m.user_id AND p.id=$2::uuid
        AND (m.person_id=p.id OR EXISTS (SELECT FROM meeting_participants mp
          WHERE mp.meeting_id=m.id AND mp.person_id=p.id))))
  ), contacts AS (
    SELECT * FROM people WHERE user_id=$1::uuid AND ($2::uuid IS NULL OR id=$2::uuid)
  ), library AS (
    SELECT k.* FROM knowledge_items k WHERE k.user_id=$1::uuid AND k.enabled AND k.status='ready'
    AND ($2::uuid IS NULL OR k.person_id IN (SELECT id FROM contacts)
      OR (k.kind IN ('document','gbrain') AND (
        EXISTS (SELECT FROM meeting_knowledge_sources s JOIN roster m ON m.id=s.meeting_id
          WHERE s.user_id=k.user_id AND s.item_id=k.id)
        OR EXISTS (SELECT FROM knowledge_items d JOIN contacts p ON p.id=d.person_id
          WHERE d.user_id=k.user_id AND d.enabled AND d.status='ready' AND d.source_id=k.id AND d.kind='decision'))))
  ), grants AS (
    SELECT g.* FROM telegram_portrait_grants g JOIN telegram_context_cursors c ON c.grant_id=g.grant_id
    WHERE g.user_id=$1::uuid AND c.checked AND c.fresh_until>statement_timestamp()
      AND ($2::uuid IS NULL OR g.person_id IN (SELECT id FROM contacts))
  ), materials AS (
    SELECT f.* FROM meeting_materials f JOIN roster m ON m.id=f.meeting_id
    LEFT JOIN meeting_briefings b ON b.meeting_id=m.id WHERE f.status='ready'
    AND (coalesce(f.origin_key,'') NOT LIKE 'telegram:%' OR EXISTS (
      SELECT FROM grants g WHERE g.grant_id=f.telegram_grant_id
      AND f.origin_key='telegram:'||g.person_id::text||':'||g.chat_id
      AND (m.person_id=g.person_id OR EXISTS (SELECT FROM meeting_participants mp
        WHERE mp.meeting_id=m.id AND mp.person_id=g.person_id))
      AND (m.preparation_scope IS NULL OR
        ((m.preparation_scope->'telegram') ? f.origin_key AND (m.preparation_scope->'people') ? g.person_id::text))
      AND (b.calendar_scope IS NULL OR
        ((b.calendar_scope->'telegram') ? f.origin_key AND (b.calendar_scope->'people') ? g.person_id::text))
      AND (b.calendar_scope IS NOT NULL OR m.preparation_scope IS NOT NULL OR
        (coalesce(m.origin_key,'') NOT LIKE 'google:%'
        AND NOT EXISTS (SELECT FROM auto_preparations ap WHERE ap.meeting_id=m.id)
        AND NOT EXISTS (SELECT FROM calendar_publications cp WHERE cp.meeting_id=m.id)))))
  ), chats AS NOT MATERIALIZED (
    SELECT e.* FROM knowledge_telegram_evidence e WHERE e.user_id=$1::uuid
      AND ($2::uuid IS NULL OR e.person_id IN (SELECT id FROM contacts))
  ), reports AS (
    SELECT r.*, m.title, m.person_id, coalesce(r.reviewed_payload,r.payload) AS draft
    FROM meeting_reports r JOIN roster m ON m.id=r.meeting_id WHERE r.status='ready'
  )`;

const meetingSources = `
  SELECT 'meeting:'||id AS key, 'meeting' AS kind, title,
    concat_ws(E'\\n',title, (SELECT string_agg(g->>'text', E'\\n') FROM jsonb_array_elements(goals) g),
      nullif(instructions,'')) AS body,
    '/meetings/'||id AS href, scheduled_at AS stamp FROM roster
  UNION ALL
  SELECT 'note:'||id, 'contact_note', name, notes, '/people/'||id, updated_at FROM contacts WHERE btrim(notes)<>''
  UNION ALL
  SELECT 'report:'||r.id||':'||part.name, 'report', r.title||' · '||part.name,
    part.body, '/meetings/'||r.meeting_id||'/report', r.updated_at
  FROM reports r CROSS JOIN LATERAL (VALUES
    ('summary',draft->>'summary'), ('performance review',draft->>'performance_review'),
    ('observations',draft->>'counterparty_behavior_observations'),
    ('follow-up draft',draft->>'follow_up_draft'),
    ('disputed points',(SELECT string_agg(x->>'text', E'\\n') FROM jsonb_array_elements(draft->'disputed_points') x)),
    ('commitments',(SELECT string_agg(concat_ws(' · ',x->>'who',x->>'what',x->>'due_date'), E'\\n')
      FROM jsonb_array_elements(draft->'commitments') x))
  ) part(name,body) WHERE btrim(part.body)<>''
  UNION ALL
  SELECT 'saved:'||r.id||':'||moment.ordinal, 'moment',r.title||' · #'||(moment.data->>'target_event_id'),
    moment.data->>'transcript','/meetings/'||r.meeting_id||'/report', r.updated_at
  FROM reports r, jsonb_array_elements(r.draft->'important_moments') WITH ORDINALITY moment(data,ordinal)
  WHERE btrim(moment.data->>'transcript')<>''
  UNION ALL
  SELECT 'commitment:'||c.id,'commitment',p.name,
    concat_ws(' · ',c.what,c.who,c.status,to_char(c.due_date,'YYYY-MM-DD')),
    '/people/'||p.id,c.updated_at
  FROM commitments c JOIN reports r ON r.id=c.report_id AND r.confirmed_at IS NOT NULL
    JOIN contacts p ON p.id=c.person_id AND (p.id=r.person_id OR EXISTS (
      SELECT FROM meeting_participants mp WHERE mp.meeting_id=r.meeting_id AND mp.person_id=p.id))
  UNION ALL
  SELECT 'chat-action:'||a.id, 'commitment',p.name||' · Telegram',
    concat_ws(' · ',a.text,a.actor,a.status,to_char(a.due_date,'YYYY-MM-DD')),
    '/people/'||p.id,a.updated_at
  FROM telegram_chat_actions a JOIN contacts p ON p.id=a.person_id AND p.user_id=a.user_id
    JOIN grants g ON g.grant_id=a.grant_id AND g.person_id=a.person_id
  WHERE a.kind='commitment'
  UNION ALL
  SELECT 'material:'||m.id||':'||coalesce(c.ordinal,-1),
    CASE WHEN m.origin_key LIKE 'drive:%' THEN 'drive' WHEN m.origin_key LIKE 'telegram:%' THEN 'telegram'
      ELSE 'material' END, m.title,
    coalesce(c.content,m.content), '/meetings/'||m.meeting_id,m.created_at
  FROM materials m LEFT JOIN material_chunks c ON c.material_id=m.id AND m.index_status='ready'
  UNION ALL
  SELECT 'telegram:'||e.grant_id||':'||e.message_id, 'telegram', e.title, e.body,
    '/people/'||e.person_id,e.occurred_at FROM chats e`;

const transcripts = `
  SELECT 'turn:'||e.id||':'||coalesce(turn.ordinal,0),
    CASE WHEN EXISTS (SELECT FROM assistant_events mark WHERE mark.session_id=s.id
      AND mark.payload->>'type'='meeting.action_result' AND mark.payload->>'action'='mark_moment'
      AND mark.payload->>'target_event_id'=e.id::text) OR EXISTS (
      SELECT FROM reports r, jsonb_array_elements(r.draft->'important_moments') moment
      WHERE r.meeting_id=m.id AND moment->>'target_event_id'=e.id::text)
    THEN 'moment' ELSE 'transcript' END,
    m.title||' · '||CASE WHEN coalesce(turn.data,e.payload)->>'speaker'='user' THEN 'Вы'
      WHEN turn.data->>'speaker'='other' AND turn.data->>'person_id' IS NOT NULL
        THEN coalesce(nullif(turn.data->>'person_name',''),'Говорящий не установлен')
      ELSE 'Говорящий не установлен' END,
    coalesce(turn.data->>'transcript',e.payload->>'transcript'), '/meetings/'||m.id||'/report',m.scheduled_at
  FROM roster m JOIN assistant_sessions s ON s.meeting_id=m.id AND s.user_id=m.user_id
    JOIN assistant_events e ON e.session_id=s.id
    LEFT JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(e.payload->'segments')='array'
      THEN e.payload->'segments' ELSE '[]'::jsonb END) WITH ORDINALITY turn(data,ordinal)
      ON btrim(turn.data->>'transcript')<>''
  WHERE m.retain_transcript AND m.status='ended'
    AND EXISTS (SELECT FROM reports r WHERE r.meeting_id=m.id)
    AND e.payload->>'redacted' IS DISTINCT FROM 'true'
    AND (e.payload->>'type'='transcript.final' OR (e.payload->>'type'='response' AND NOT EXISTS (
      SELECT FROM assistant_events original WHERE original.session_id=s.id AND original.payload->>'type'='transcript.final'
        AND original.payload->>'request_id'=e.payload->>'request_id')))
    AND btrim(e.payload->>'transcript')<>'' AND ${isConversationTurn}`;

// A decision is cited through its underlying document passage, utterance or Telegram message.
// FK deletion can null a reference, so a decision without a readable source is omitted.
const librarySources = `
  SELECT 'rule:'||id, 'rule', title, title, '/knowledge?item='||id,created_at FROM library WHERE kind='rule'
  UNION ALL
  SELECT 'document:'||k.id||':'||p.ordinal, CASE WHEN k.gmail_mailbox_id IS NOT NULL THEN 'gmail' WHEN k.origin_key LIKE 'notion:%' THEN 'notion' WHEN k.origin_key LIKE 'drive:%' THEN 'drive' ELSE 'document' END,
    concat_ws(' · ',k.title,p.location),p.text,'/knowledge?item='||k.id,k.created_at
  FROM library k JOIN knowledge_passages p ON p.item_id=k.id WHERE k.kind='document'
  UNION ALL
  SELECT 'decision:'||d.id||':'||k.id||':'||p.ordinal, 'decision',concat_ws(' · ',d.title,k.title,p.location),
    p.text,'/knowledge?item='||d.id,d.date::timestamptz
  FROM library d JOIN library k ON d.source_id=k.id AND k.kind='document'
    JOIN knowledge_passages p ON p.item_id=k.id WHERE d.kind='decision'
  UNION ALL
  SELECT 'decision:'||d.id||':turn:'||e.event_id, 'decision',concat_ws(' · ',d.title,e.title), e.body,
    '/knowledge?item='||d.id,d.date::timestamptz FROM library d JOIN knowledge_call_evidence e
    ON e.user_id=d.user_id AND e.person_id=d.person_id AND d.call_event_id=e.event_id
    JOIN assistant_events original ON original.id=e.event_id AND original.payload->>'redacted' IS DISTINCT FROM 'true'
    WHERE d.kind='decision' AND EXISTS (SELECT FROM reports r WHERE r.meeting_id=e.meeting_id)
  UNION ALL
  SELECT 'decision:'||d.id||':chat:'||e.grant_id||':'||e.message_id, 'decision',concat_ws(' · ',d.title,e.title),
    e.body,'/knowledge?item='||d.id,d.date::timestamptz FROM library d JOIN chats e
    ON e.user_id=d.user_id AND e.person_id=d.person_id AND d.telegram_grant_id=e.grant_id
    AND d.telegram_message_id=e.message_id WHERE d.kind='decision'
  UNION ALL
  SELECT 'decision-page:'||d.id||':'||k.id,'decision', d.title, k.title,
    '/knowledge?item='||d.id,d.date::timestamptz
  FROM library d JOIN library k ON k.id=d.source_id AND k.kind='gbrain'
    JOIN mcp_connections c ON c.id=k.connection_id AND c.user_id=d.user_id AND c.status='connected'
  WHERE d.kind='decision' AND k.page_ref IS NOT NULL`;

export const catalog = scope + ', sources(key,kind,title,body,href,stamp) AS NOT MATERIALIZED (' +
  [meetingSources, transcripts, librarySources].join(' UNION ALL ') + ')';

// Use the same authorized, evidence-backed portrait view as the People screen.
export const catalogWithPortraits = catalog + `, overview_sources AS (
  SELECT * FROM sources
  UNION ALL
  SELECT 'contact:'||p.id,'contact',p.name,p.name,'/people/'||p.id,NULL::timestamptz FROM contacts p
  UNION ALL
  SELECT 'portrait:'||f.grant_id||':'||f.message_id||':'||md5(jsonb_build_array(f.kind,f.topic_key)::text),
    'telegram',p.name||' · '||f.kind,
    concat_ws(E'\\n',f.text,(SELECT string_agg(e->>'quote',E'\\n' ORDER BY ord)
      FROM jsonb_array_elements(f.evidence) WITH ORDINALITY items(e,ord))),
    '/people/'||p.id, f.sent_at
  FROM telegram_person_portrait_facts f JOIN contacts p ON p.id=f.person_id AND p.user_id=f.user_id
  WHERE f.kind IN ('behavior','hypothesis')
)`;
