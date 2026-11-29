import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { record, uuidField } from "../common/validation";
import { DatabaseService } from "../database/database.service";
import { isConversationTurn, transcriptPayload } from "./report-retention";
import { refreshDraftSpeakerSources } from "../meetings/report-speaker-sources";

@Injectable()
export class ReportHistoryService {
  constructor(private readonly db: DatabaseService) {}

  async sessions(userId: string, meetingId: string) {
    uuidField(meetingId, "meeting_id");
    const meeting = await this.db.meeting.findFirst({
      where: { id: meetingId, userId, report: { status: "ready" } },
      select: { assistantSessions: { where: { userId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { id: true, createdAt: true } } },
    });
    if (!meeting) throw new NotFoundException("Meeting report not found");
    return { sessions: meeting.assistantSessions.map(row => ({ session_id: row.id, created_at: row.createdAt })) };
  }

  async events(userId: string, meetingId: string, sessionId: string, after: number) {
    uuidField(meetingId, "meeting_id");
    uuidField(sessionId, "session_id");
    if (!Number.isSafeInteger(after) || after < 0) throw new BadRequestException("Invalid cursor");
    const session = await this.db.assistantSession.findFirst({
      where: { id: sessionId, userId, meetingId, meeting: { userId, report: { status: "ready" } } }, select: { id: true },
    });
    if (!session) throw new NotFoundException("Meeting report session not found");
    const events = await this.db.query<{id: bigint; payload: Record<string,unknown>}>(`
      SELECT e.id,(CASE WHEN m.retain_transcript AND e.payload->>'redacted' IS DISTINCT FROM 'true' AND ${isConversationTurn}
        THEN ${transcriptPayload} ELSE jsonb_build_object('type',e.payload->'type','request_id',e.payload->'request_id') END)
        || CASE WHEN s.expires_at>now() THEN jsonb_strip_nulls(jsonb_build_object('text',e.payload->'text','hint',e.payload->'hint'))
             ELSE '{}'::jsonb END AS payload
      FROM assistant_events e JOIN assistant_sessions s ON s.id=e.session_id
      JOIN meetings m ON m.id=s.meeting_id AND m.user_id=s.user_id JOIN meeting_reports r ON r.meeting_id=m.id
      WHERE s.id=$1::uuid AND m.id=$2::uuid AND m.user_id=$3::uuid AND r.status='ready'
        AND e.id>$4 AND e.payload->>'type' IN ('transcript.final','response') ORDER BY e.id LIMIT 200`,
    [sessionId,meetingId,userId,after]);
    return events.rows.map(row => ({ ...row.payload, event_id: Number(row.id) }) as Record<string,unknown>);
  }

  async assign(userId: string, meetingId: string, sessionId: string, input: unknown) {
    uuidField(meetingId, "meeting_id");
    uuidField(sessionId, "session_id");
    const body = record(input);
    const personId = uuidField(body.person_id, "person_id");
    const expected = body.expected_person_id === null ? null : uuidField(body.expected_person_id, "expected_person_id");
    const scope = body.scope ?? "segment";
    const index = body.segment_index;
    if ((scope !== "segment" && scope !== "guest") || typeof index !== "number" || !Number.isSafeInteger(index) ||
        index < 0 || index > 2147483647 || typeof body.event_id !== "number" || !Number.isSafeInteger(body.event_id) ||
        body.event_id < 1 || (scope === "guest" && (typeof body.expected_count !== "number" ||
          !Number.isSafeInteger(body.expected_count) || body.expected_count < 2))) {
      throw new BadRequestException("Invalid speaker correction");
    }
    return this.db.transaction(async tx => {
      const [report] = (await tx.query<{ status: string; confirmed_at: Date | null; retain_transcript: boolean }>(`
        SELECT r.status,r.confirmed_at,m.retain_transcript FROM meetings m JOIN meeting_reports r ON r.meeting_id=m.id
        JOIN assistant_sessions s ON s.meeting_id=m.id AND s.user_id=m.user_id
        WHERE m.id=$1::uuid AND m.user_id=$2::uuid AND s.id=$3::uuid FOR UPDATE OF m,r,s`, [meetingId,userId,sessionId])).rows;
      if (!report) throw new NotFoundException("Meeting report session not found");
      if (report.status !== "ready" || report.confirmed_at || !report.retain_transcript) {
        throw new ConflictException("Speaker review requires an editable report and retained transcript");
      }
      const [person] = (await tx.query<{name:string}>(`
        SELECT p.name FROM people p JOIN meetings m ON m.user_id=p.user_id
        WHERE m.id=$1::uuid AND p.id=$2::uuid AND (m.person_id=p.id OR EXISTS
          (SELECT 1 FROM meeting_participants mp WHERE mp.meeting_id=m.id AND mp.person_id=p.id)) FOR KEY SHARE OF p`,
      [meetingId,personId])).rows;
      if (!person) throw new NotFoundException("Meeting participant not found");
      const [target] = (await tx.query<{ segment: { guest_tag?: number; speaker_reviewed?: boolean; person_id?: string } }>(`
        SELECT e.payload->'segments'->$3::int AS segment FROM assistant_events e WHERE e.session_id=$1::uuid AND e.id=$2
        AND payload->>'type'='transcript.final' AND payload->>'redacted' IS DISTINCT FROM 'true'
        AND ${isConversationTurn} AND payload->'segments'->$3::int->>'speaker'<>'user'
        AND length(trim(payload->'segments'->$3::int->>'transcript'))>0`, [sessionId,body.event_id,index])).rows;
      if (!target) throw new NotFoundException("Transcript segment not found");
      if ((target.segment.person_id ?? null) !== expected ||
          (scope === "guest" && (!target.segment.guest_tag || target.segment.speaker_reviewed))) {
        throw new ConflictException("Speaker label changed. Refresh the transcript before correcting it");
      }
      // Identify canonical segments first. Only their corresponding response copies may be changed.
      const updated = await tx.query<{id: bigint; count: number}>(`
        WITH targets AS (
          SELECT e.id,e.payload->>'request_id' AS request_id,part.pos FROM assistant_events e
          CROSS JOIN LATERAL jsonb_array_elements(e.payload->'segments') WITH ORDINALITY part(seg,pos)
          WHERE e.session_id=$1::uuid AND e.payload->>'type'='transcript.final'
            AND e.payload->>'redacted' IS DISTINCT FROM 'true' AND ${isConversationTurn} AND
            ((e.id=$2 AND part.pos=$3::int+1) OR ($4::int IS NOT NULL AND part.seg->>'guest_tag'=$4::int::text
              AND part.seg->>'speaker'<>'user' AND length(trim(part.seg->>'transcript'))>0
              AND part.seg->>'person_id' IS NOT DISTINCT FROM $5 AND NOT (part.seg ? 'speaker_reviewed')))
        ), changes AS (
          SELECT e.id,jsonb_agg(CASE WHEN t.id IS NULL THEN part.seg ELSE part.seg || $6::jsonb END ORDER BY part.pos) AS segments
          FROM assistant_events e CROSS JOIN LATERAL jsonb_array_elements(e.payload->'segments') WITH ORDINALITY part(seg,pos)
          LEFT JOIN targets t ON part.pos=t.pos AND (t.id=e.id OR
            (e.payload->>'type'='response' AND e.payload->>'request_id'=t.request_id))
          WHERE e.session_id=$1::uuid AND e.payload->>'redacted' IS DISTINCT FROM 'true' AND e.payload->>'type' IN ('response','transcript.final')
          GROUP BY e.id HAVING count(t.id)>0
        )
        UPDATE assistant_events e SET payload=e.payload || jsonb_build_object('segments',c.segments,'speaker',
          CASE WHEN jsonb_array_length(c.segments)=1 THEN c.segments->0->>'speaker' ELSE 'unknown' END)
          FROM changes c WHERE c.id=e.id RETURNING e.id,(SELECT count(*)::int FROM targets) AS count`,
      [sessionId,body.event_id,index,scope === "guest" ? target.segment.guest_tag : null,expected,
        JSON.stringify({speaker:"other",person_id:personId,person_name:person.name,speaker_reviewed:true})]);
      if (scope === "guest" && updated.rows[0]?.count !== body.expected_count) {
        throw new ConflictException("Speaker group changed. Refresh the transcript before correcting it");
      }
      await refreshDraftSpeakerSources(tx, meetingId, updated.rows.map(row => Number(row.id)));
      return { updated_segments: updated.rows[0].count };
    });
  }
}
