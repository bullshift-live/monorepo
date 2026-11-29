import type { SqlExecutor } from "../database/database.service";

export type ParticipantNote = { person_id: string; person_name: string; notes: string };

const MAX_NOTE_CHARS = 2000;
const PROMPT_NOTE_BUDGET = 4000;

// Return null when external reads raced with a new or invalidated briefing.
// The roster, note text and allowed participants come from one database snapshot.
export async function readParticipantNotes(db: SqlExecutor, userId: string, meetingId: string,
  briefingId: string | null): Promise<ParticipantNote[] | null> {
  const { rows } = await db.query<{ notes: ParticipantNote[] }>(`
    SELECT COALESCE((
      SELECT jsonb_agg(jsonb_build_object('person_id', p.id, 'person_name', p.name,
          'notes', right(btrim(p.notes), $4::int)) ORDER BY roster.position, p.id)
      FROM (SELECT m.person_id AS id, -1 AS position
        UNION ALL SELECT extra.person_id, extra.position FROM meeting_participants extra
        WHERE extra.meeting_id = m.id) roster
      JOIN people p ON p.id = roster.id AND p.user_id = m.user_id
      WHERE btrim(p.notes) <> '' AND (
        (b.calendar_scope->'people') ? p.id::text OR (b.calendar_scope IS NULL
          AND m.preparation_scope IS NULL AND COALESCE(m.origin_key, '') NOT LIKE 'google:%'
          AND NOT EXISTS (SELECT 1 FROM auto_preparations j WHERE j.meeting_id=m.id)
          AND NOT EXISTS (SELECT 1 FROM calendar_publications c WHERE c.meeting_id=m.id)))
    ), '[]'::jsonb) AS notes
    FROM meetings m LEFT JOIN meeting_briefings b ON b.meeting_id=m.id
    WHERE m.id=$2::uuid AND m.user_id=$1::uuid AND b.id IS NOT DISTINCT FROM $3::uuid
  `, [userId, meetingId, briefingId, MAX_NOTE_CHARS]);
  if (!rows.length) return null;
  const notes = rows[0].notes.filter(note => note.notes.trim());
  const limit = Math.min(MAX_NOTE_CHARS, Math.floor(PROMPT_NOTE_BUDGET / Math.max(1, notes.length)));
  // New observations are appended to a person's card.
  return notes.map(note => ({ ...note, notes: note.notes.slice(-limit) }));
}
