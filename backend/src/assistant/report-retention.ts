import type { DatabaseService } from "../database/database.service";
import { REPORT_PROCESSING_LEASE_MS } from "../meetings/report-timing";

export const isConversationTurn = `NOT EXISTS (
  SELECT 1 FROM assistant_events hint_action WHERE hint_action.session_id=e.session_id
    AND hint_action.payload->>'action'='next_hint'
    AND hint_action.payload->>'request_id'=e.payload->>'request_id'
)`;

// Both report reads and expiry cleanup use this projection. Preserve the segment
// positions used by report evidence while dropping audio, embeddings and diagnostics.
export const transcriptPayload = `jsonb_strip_nulls(jsonb_build_object(
  'type',e.payload->'type','request_id',e.payload->'request_id','speaker',e.payload->'speaker',
  'transcript',e.payload->'transcript','segments',(
    SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
      'speaker',seg->'speaker','transcript',seg->'transcript','person_id',seg->'person_id',
      'person_name',seg->'person_name','guest_tag',seg->'guest_tag','speaker_reviewed',seg->'speaker_reviewed'
    )) ORDER BY pos) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e.payload->'segments')='array' THEN e.payload->'segments' END) WITH ORDINALITY part(seg,pos)
  )))`;

export async function expireAssistantSessions(db: DatabaseService) {
  // A queued or actively generating report can still consume the projected transcript.
  // Its terminal status determines whether that archive survives subsequent sweeps.
  const keepTranscript = `COALESCE(m.retain_transcript AND (r.status IN ('ready','queued') OR
    (r.status='processing' AND r.updated_at>now()-$1::int * interval '1 millisecond')),false)`;
  return db.transaction(async tx => {
    const rows = await tx.query<{id: string; retain: boolean}>(`
      SELECT s.id,${keepTranscript} AS retain
      FROM assistant_sessions s LEFT JOIN meetings m ON m.id=s.meeting_id AND m.user_id=s.user_id
      LEFT JOIN meeting_reports r ON r.meeting_id=m.id
      WHERE s.expires_at<=now() AND (NOT s.transcript_archived OR NOT ${keepTranscript})
      ORDER BY s.expires_at,s.id LIMIT 250 FOR UPDATE OF s SKIP LOCKED`, [REPORT_PROCESSING_LEASE_MS]);
    const retained = rows.rows.filter(s => s.retain).map(s => s.id);
    const removed = rows.rows.filter(s => !s.retain).map(s => s.id);
    if (removed.length) await tx.query("DELETE FROM assistant_sessions WHERE id=ANY($1::uuid[])", [removed]);
    if (!retained.length) return;
    for (const table of ["assistant_requests","assistant_audio_frames","assistant_audio_buffers","assistant_turn_embeddings"]) {
      await tx.query(`DELETE FROM ${table} WHERE session_id=ANY($1::uuid[])`, [retained]);
    }
    await tx.query(`DELETE FROM assistant_events e WHERE e.session_id=ANY($1::uuid[]) AND (
      payload->>'redacted' IS DISTINCT FROM 'true' AND payload->>'type' IN ('transcript.final','response') AND (payload ? 'segments' OR payload ? 'transcript')
      AND ${isConversationTurn}) IS NOT TRUE`, [retained]);
    await tx.query(`UPDATE assistant_events e SET payload=${transcriptPayload} WHERE session_id=ANY($1::uuid[])`, [retained]);
    await tx.query(`UPDATE assistant_sessions SET status='closed',speaker_calibration=NULL,transcript_archived=true
      WHERE id=ANY($1::uuid[])`, [retained]);
  });
}
