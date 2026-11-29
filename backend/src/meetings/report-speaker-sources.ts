import type { SqlExecutor } from "../database/database.service";
import type { ModelReport } from "./meeting-report-review";

export type SpeakerRef = { event_id: number; segment_index: number };
export type ReportSpeaker = {
  segment_index: number; speaker: "user" | "other" | "unknown";
  person_id?: string; person_name?: string; guest_tag?: number;
};
export type SpeakerSource = { event_id: number; session_id: string; segments: ReportSpeaker[] };

export function reportSegments(value: unknown): (ReportSpeaker & { transcript: string })[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 8).flatMap((segment, segment_index) => {
    if (!segment || typeof segment.transcript !== "string" || !segment.transcript.trim()) return [];
    const speaker = segment.speaker === "user" || segment.speaker === "other" ? segment.speaker : "unknown";
    return [{
      segment_index, speaker, transcript: segment.transcript,
      ...(typeof segment.person_id === "string" && segment.person_id.length <= 36 && typeof segment.person_name === "string" && {
        person_id: segment.person_id, person_name: segment.person_name.slice(0, 160),
      }),
      ...(Number.isSafeInteger(segment.guest_tag) && segment.guest_tag > 0 && { guest_tag: segment.guest_tag }),
    }];
  });
}

// The caller holds the meeting lock while updating both copies of the live event.
export async function refreshDraftSpeakerSources(tx: SqlExecutor, meetingId: string, affectedEventIds: number[]) {
  if (!affectedEventIds.length) return;
  const [row] = (await tx.query<{ draft: ModelReport }>(`
    SELECT COALESCE(reviewed_payload, payload) AS draft FROM meeting_reports
    WHERE meeting_id=$1::uuid AND status='ready' AND confirmed_at IS NULL FOR UPDATE`, [meetingId])).rows;
  if (!row?.draft?.speaker_sources?.length) return;
  const affected = new Set(affectedEventIds);
  const ids = row.draft.speaker_sources.map(s => s.event_id).filter(id => affected.has(id));
  if (!ids.length) return;
  const events = await tx.query<{ id: bigint; segments: unknown }>(`
    SELECT e.id,e.payload->'segments' AS segments FROM assistant_events e
    JOIN assistant_sessions s ON s.id=e.session_id WHERE s.meeting_id=$1::uuid
    AND e.id IN (SELECT value::bigint FROM jsonb_array_elements_text($2::jsonb))`, [meetingId, JSON.stringify(ids)]);
  const replacements = new Map(events.rows.map(({ id, segments }) => [Number(id), reportSegments(segments)]));
  for (const source of row.draft.speaker_sources) {
    const updated = replacements.get(source.event_id);
    if (!updated) continue;
    source.segments = source.segments.map(previous => {
      const segment = updated.find(s => s.segment_index === previous.segment_index);
      if (!segment) return previous;
      const { transcript, ...label } = segment;
      return label;
    });
  }
  for (const observation of row.draft.participant_observations ?? []) {
    if (observation.evidence.some(ref => {
      if (!affected.has(ref.event_id)) return false;
      const segment = replacements.get(ref.event_id)?.find(s => s.segment_index === ref.segment_index);
      return segment?.speaker !== "other" || segment.person_id !== observation.person_id
        || !segment.transcript.startsWith(ref.transcript);
    })) observation.stale = true;
  }
  for (const commitment of row.draft.commitments) {
    const ref = commitment.speaker_ref;
    const segment = ref && replacements.get(ref.event_id)?.find(s => s.segment_index === ref.segment_index);
    if (segment?.person_name) commitment.who = segment.person_name;
  }
  await tx.query("UPDATE meeting_reports SET reviewed_payload=$2::jsonb, updated_at=clock_timestamp() WHERE meeting_id=$1::uuid AND confirmed_at IS NULL",
    [meetingId, JSON.stringify(row.draft)]);
}
