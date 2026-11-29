import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { record, stringField, uuidField } from "../common/validation";
import type { SqlExecutor } from "../database/database.service";
import type { SpokenSegment } from "./live-speakers";
import { refreshDraftSpeakerSources } from "../meetings/report-speaker-sources";

// The caller holds both the meeting and the session lock. A repeat can only resolve
// a card previously created for this same guest; names are not identity keys.
async function newGuestParticipant(tx: SqlExecutor, userId: string, meetingId: string, sessionId: string,
  primaryPersonId: string | null, segment: SpokenSegment, name: string) {
  if (segment.person_id) {
    const original = await tx.query(`SELECT 1 FROM assistant_events WHERE session_id=$1::uuid
      AND payload->>'type'='speaker.labeled' AND payload->>'guest_tag'=$2::int::text
      AND payload->>'person_id'=$3 AND payload->>'person_name'=$4 AND payload->>'person_created'='true' LIMIT 1`,
    [sessionId, segment.guest_tag, segment.person_id, name]);
    if (!original.rows.length) throw new ConflictException("Guest already has a participant; use person_id to change the assignment");
    return { id: segment.person_id, created: false };
  }
  const [participants] = (await tx.query<{ count: number; next_position: number }>(`
    SELECT count(*)::int AS count,COALESCE(max(position)+1,0) AS next_position
    FROM meeting_participants WHERE meeting_id=$1::uuid`, [meetingId])).rows;
  if (participants.count + (primaryPersonId ? 1 : 0) >= 20) throw new ConflictException("Meeting already has 20 participants");
  const id = randomUUID();
  await tx.query("INSERT INTO people (id,user_id,name) VALUES ($1::uuid,$2::uuid,$3)", [id,userId,name]);
  if (!primaryPersonId && !participants.count) {
    await tx.query("UPDATE meetings SET person_id=$2::uuid,updated_at=clock_timestamp() WHERE id=$1::uuid", [meetingId,id]);
  } else {
    await tx.query("INSERT INTO meeting_participants (meeting_id,person_id,position) VALUES ($1::uuid,$2::uuid,$3)",
      [meetingId,id,participants.next_position]);
    await tx.query("UPDATE meetings SET updated_at=clock_timestamp() WHERE id=$1::uuid", [meetingId]);
  }
  await tx.query("DELETE FROM meeting_briefings WHERE meeting_id=$1::uuid", [meetingId]);
  return { id, created: true };
}

export async function labelMeetingSpeaker(tx: SqlExecutor, userId: string, meetingId: string, sessionId: string, input: unknown) {
  const body = record(input);
  const byGuest = body.guest_tag !== undefined;
  const newName = body.new_person_name === undefined ? undefined : stringField(body.new_person_name, "new_person_name", 200);
  if (newName !== undefined && (!byGuest || body.person_id !== undefined || body.expected_person_id != null)) {
    throw new BadRequestException("To create a participant provide guest_tag and new_person_name for an unassigned guest");
  }
  let personId = newName === undefined ? uuidField(body.person_id, "person_id") : undefined;
  const expected = body.expected_person_id == null ? body.expected_person_id
    : uuidField(body.expected_person_id, "expected_person_id").toLowerCase();
  if (byGuest) {
    if (body.event_id !== undefined || body.segment_index !== undefined || typeof body.guest_tag !== "number" ||
        !Number.isSafeInteger(body.guest_tag) || body.guest_tag < 1 || body.guest_tag > 2147483647) {
      throw new BadRequestException("Provide a positive guest_tag on its own");
    }
  } else if (typeof body.event_id !== "number" || !Number.isSafeInteger(body.event_id) || body.event_id < 1 ||
      typeof body.segment_index !== "number" || !Number.isSafeInteger(body.segment_index) || body.segment_index < 0 ||
      body.segment_index > 2147483647) {
    throw new BadRequestException("Invalid event or segment");
  }
  const meeting = await tx.query<{ person_id: string | null }>(
    "SELECT person_id FROM meetings WHERE id=$1::uuid AND user_id=$2::uuid FOR UPDATE", [meetingId, userId]);
  const session = await tx.query(`SELECT id FROM assistant_sessions WHERE id=$1::uuid AND user_id=$2::uuid
    AND meeting_id=$3::uuid AND expires_at>now() FOR UPDATE`, [sessionId, userId, meetingId]);
  if (!meeting.rows.length || !session.rows.length) throw new NotFoundException("Meeting session not found");
  const report = await tx.query<{ status: string; confirmed_at: Date | null }>(
    "SELECT status,confirmed_at FROM meeting_reports WHERE meeting_id=$1::uuid", [meetingId]);
  if (report.rows[0]?.confirmed_at || ["queued", "processing"].includes(report.rows[0]?.status)) {
    throw new ConflictException("Speaker labels can be edited before report confirmation, outside report generation");
  }
  const [target] = (await tx.query<{ id: bigint; request_id: string; segment_index: number; segment: SpokenSegment }>(`
    SELECT e.id, e.payload->>'request_id' AS request_id, (s.pos-1)::int AS segment_index, s.segment
    FROM assistant_events e CROSS JOIN LATERAL jsonb_array_elements(e.payload->'segments')
      WITH ORDINALITY AS s(segment,pos)
    WHERE e.session_id=$1::uuid AND e.payload->>'type'='transcript.final'
      AND ((e.id=$2::bigint AND s.pos-1=$3::int) OR s.segment->>'guest_tag'=$4::int::text)
    ORDER BY e.id,s.pos LIMIT 1`, [sessionId, body.event_id ?? null, body.segment_index ?? null, body.guest_tag ?? null])).rows;
  if (!target) throw new NotFoundException(byGuest ? "Guest not found in this session" : "Transcript segment not found");
  const eventId = Number(target.id);
  const index = target.segment_index;
  const segment = target.segment;
  let personCreated = false;
  if (newName !== undefined) {
    const participant = await newGuestParticipant(tx, userId, meetingId, sessionId, meeting.rows[0].person_id, segment, newName);
    personCreated = participant.created;
    personId = participant.id;
  }
  const [person] = (await tx.query<{ id: string; name: string }>(`
    SELECT p.id,p.name FROM meetings m JOIN people p ON p.user_id=m.user_id
    WHERE m.id=$1::uuid AND m.user_id=$2::uuid AND p.id=$3::uuid AND
    (m.person_id=p.id OR EXISTS(SELECT 1 FROM meeting_participants mp WHERE mp.meeting_id=m.id AND mp.person_id=p.id)) FOR KEY SHARE OF p`,
  [meetingId, userId, personId])).rows;
  if (!person) throw new NotFoundException("Meeting participant not found");
  if (expected !== undefined && (segment.person_id ?? null) !== expected && segment.person_id !== person.id) {
    throw new ConflictException("Speaker label changed. Refresh the transcript before correcting it");
  }
  const tag = segment.guest_tag;
  const patch = { speaker: "other" as const, person_id: person.id, person_name: person.name };
  // Relabel both event types in one update, even if a guest spoke hundreds of times.
  const rows = (await tx.query<{ id: bigint }>(`
    WITH affected AS (
      SELECT id,payload->>'request_id' AS request_id,payload->'segments' AS segments FROM assistant_events
      WHERE session_id=$1::uuid AND payload->>'type' IN ('transcript.final','response') AND payload ? 'segments'
      AND (payload->>'request_id'=$2 OR ($3::int IS NOT NULL AND payload->'segments' @> jsonb_build_array(jsonb_build_object('guest_tag',$3::int))))
    ), updated AS (
      SELECT a.id, jsonb_agg(CASE WHEN (a.request_id=$2 AND part.pos-1=$4::int) OR part.segment->>'guest_tag'=$3::int::text
        THEN part.segment || $5::jsonb ELSE part.segment END ORDER BY part.pos) AS segments
      FROM affected a CROSS JOIN LATERAL jsonb_array_elements(a.segments) WITH ORDINALITY AS part(segment,pos) GROUP BY a.id
    )
    UPDATE assistant_events e SET payload=e.payload || jsonb_build_object('segments',u.segments,'speaker',
      CASE WHEN jsonb_array_length(u.segments)=1 THEN u.segments->0->>'speaker' ELSE 'unknown' END)
    FROM updated u WHERE e.id=u.id RETURNING e.id`,
    [sessionId, target.request_id, tag ?? null, index, JSON.stringify(patch)])).rows;
  await refreshDraftSpeakerSources(tx, meetingId, rows.map(row => Number(row.id)));
  // An explicit label can enroll a person who has no sample for this model. Preserve an uploaded sample.
  const enrollment = JSON.stringify(tag ? { session_id: sessionId, guest_tag: tag }
    : { session_id: sessionId, request_id: target.request_id, segment_index: index });
  // Editing a label withdraws only the sample learned from that assignment, including across guest turns.
  await tx.query(`UPDATE people p SET speaker_profiles=p.speaker_profiles - t.model
    FROM assistant_turn_embeddings t WHERE t.session_id=$1::uuid AND t.request_id=$2
    AND p.user_id=$3::uuid AND p.id<>$4::uuid AND p.speaker_profiles->t.model->'enrollment'=$5::jsonb`,
  [sessionId, target.request_id, userId, person.id, enrollment]);
  const profile = await tx.query(`UPDATE people p SET speaker_profiles=p.speaker_profiles ||
    jsonb_build_object(t.model,jsonb_build_object('model',t.model,'embedding',v->'embedding','enrollment',$6::jsonb))
    FROM assistant_turn_embeddings t CROSS JOIN LATERAL jsonb_array_elements(t.embedding) v
    WHERE p.id=$1::uuid AND p.user_id=$2::uuid AND t.session_id=$3::uuid AND t.request_id=$4
    AND (v->>'index')::int=$5 AND NOT (p.speaker_profiles ? t.model) RETURNING p.id`,
    [person.id, userId, sessionId, target.request_id, index, enrollment]);
  return { type: "speaker.labeled", request_id: target.request_id, target_event_id: eventId, segment_index: index,
    person_id: person.id, person_name: person.name, ...(tag && { guest_tag: tag }),
    ...(newName !== undefined && { person_created: personCreated }), profile_added: profile.rows.length > 0 };
}
