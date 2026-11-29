import { invalidateCalendarPeople } from "../meetings/calendar-preparation-scope";
import { parseDateTime } from "../common/date-time";
import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { record, stringField, uuidField } from "../common/validation";
import { createImportedMeeting } from "../meetings/create-imported-meeting";
import type { GoogleCalendarEvent } from "./google-calendar.service";
import { CALENDAR_READ_SCOPE, CALENDAR_WRITE_SCOPE } from "./google-provider.service";

function emailAddress(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const email = value.trim().toLowerCase();
  if (email.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(email)) return email;
}

export function calendarParticipants(event: Record<string, unknown>, ownEmail: string | null) {
  const entries = [event.organizer, ...(Array.isArray(event.attendees) ? event.attendees : [])];
  const excluded = new Set([emailAddress(ownEmail)]);
  const invited = new Set<string>();
  for (const item of entries) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    const email = emailAddress(entry.email);
    if (!email) continue;
    if (entry.self === true || entry.resource === true || entry.responseStatus === "declined" || email.endsWith("@resource.calendar.google.com")) {
      excluded.add(email);
    } else invited.add(email);
  }
  return [...invited].filter((email) => !excluded.has(email));
}

export function readSelection(input: unknown) {
  const body = record(input);
  if (Object.keys(body).some((key) => !["event_id", "participants", "refresh_schedule"].includes(key))) {
    throw new BadRequestException("Provide event_id and optionally participants or refresh_schedule");
  }
  const eventId = stringField(body.event_id, "event_id", 1024);
  if (!/^[A-Za-z0-9_-]+$/.test(eventId)) throw new BadRequestException("Invalid Google event_id");
  if (body.refresh_schedule !== undefined) {
    const refresh = record(body.refresh_schedule);
    if (body.participants !== undefined || Object.keys(refresh).length !== 1 || !Object.hasOwn(refresh, "expected_scheduled_at")) {
      throw new BadRequestException("For refresh_schedule provide only expected_scheduled_at and omit participants");
    }
    const value = refresh.expected_scheduled_at;
    if (value === null) return { eventId, expectedScheduledAt: null };
    const time = parseDateTime(value);
    if (time === null) throw new BadRequestException("expected_scheduled_at must be an RFC 3339 timestamp with a time zone or null");
    return { eventId, expectedScheduledAt: time };
  }
  const rows = body.participants === undefined ? [] : body.participants;
  if (!Array.isArray(rows) || rows.length > 20) throw new BadRequestException("Provide up to 20 participant assignments");
  const assignments = new Map<string, string>();
  for (const value of rows) {
    const row = record(value);
    const email = emailAddress(row.email);
    if (!email || assignments.has(email) || Object.keys(row).some((key) => !["email", "person_id"].includes(key))) {
      throw new BadRequestException("Provide one email and person_id per participant");
    }
    assignments.set(email, uuidField(row.person_id, "person_id").toLowerCase());
  }
  return { eventId, assignments: body.participants === undefined ? undefined : assignments };
}

export async function knownCalendarPeople(db: Pick<Prisma.TransactionClient, "$queryRaw">, userId: string, emails: string[]) {
  const people = new Map<string, string>();
  if (!emails.length) return people;
  const rows = await db.$queryRaw<{ external_id: string; person_id: string }[]>`
    SELECT i.external_id, i.person_id FROM people_identities i
    JOIN people p ON p.id = i.person_id AND p.user_id = i.user_id
    WHERE i.user_id = ${userId}::uuid AND i.provider = 'email' AND i.external_id = ANY(${emails}::text[])
  `;
  for (const row of rows) people.set(row.external_id, row.person_id);
  return people;
}

export async function saveCalendarMeeting(tx: Prisma.TransactionClient, userId: string,
  connection: { googleSub: string; refreshToken: string }, event: GoogleCalendarEvent, selection: ReturnType<typeof readSelection>, publishedMeetingId?: unknown, options: { automatic?: boolean; prepareExisting?: boolean } = {}) {
  // The remote request is outside the transaction. Recheck and lock the connection before using its result.
  const [active] = await tx.$queryRaw<{ live_preference_set: boolean }[]>`
    SELECT live_preference_set FROM google_connections WHERE user_id = ${userId}::uuid AND google_sub = ${connection.googleSub}
      AND refresh_token = ${connection.refreshToken} AND (scopes ? ${CALENDAR_READ_SCOPE} OR scopes ? ${CALENDAR_WRITE_SCOPE}) FOR UPDATE
  `;
  if (!active) throw new ConflictException("Calendar connection changed during selection");
  const publication = await tx.calendarPublication.findUnique({ where: {
    userId_googleSub_eventId: { userId, googleSub: connection.googleSub, eventId: event.id },
  }, select: { meetingId: true } });
  const origin = `google:${connection.googleSub}:${event.id}`;
  if (selection.expectedScheduledAt !== undefined) {
    if (publication || publishedMeetingId !== undefined) throw new ConflictException("Only imported Google events can refresh a draft schedule");
    return refreshDraftSchedule(tx, userId, origin, selection.expectedScheduledAt, event);
  }
  if (publication) {
    if (publication.meetingId !== publishedMeetingId) throw new ConflictException("Calendar event does not match the published meeting");
    return { meeting_id: publication.meetingId };
  }
  const { assignments } = selection;
  const emails = event.participants.map(({ email }) => email);
  const eligible = new Set(emails);
  if (assignments && [...assignments.keys()].some((email) => !eligible.has(email))) {
    throw new BadRequestException("One or more assignments are not eligible participants of this event");
  }
  if (assignments?.size) {
    const ids = [...new Set(assignments.values())];
    const people = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM people WHERE user_id = ${userId}::uuid AND id = ANY(${ids}::uuid[]) ORDER BY id FOR KEY SHARE
    `;
    if (people.length !== ids.length) throw new NotFoundException("Participant not found");
  }
  const [existing] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM meetings WHERE user_id = ${userId}::uuid AND origin_key = ${origin}
  `;
  if (existing) return { meeting_id: existing.id };

  if (options.prepareExisting && active.live_preference_set) throw new ConflictException("Calendar discovery has not imported this meeting");

  if (assignments?.size) {
    const previous = await knownCalendarPeople(tx, userId, [...assignments.keys()]);
    const reassigned = [...previous].filter(([email, id]) => assignments.get(email) !== id).map(([, id]) => id);
    await invalidateCalendarPeople(tx, userId, reassigned);
    const values = [...assignments].map(([email, id]) => Prisma.sql`(${userId}::uuid, 'email', ${email}, ${id}::uuid)`);
    await tx.$executeRaw`INSERT INTO people_identities (user_id, provider, external_id, person_id)
      VALUES ${Prisma.join(values)}
      ON CONFLICT (user_id, provider, external_id) DO UPDATE SET person_id = EXCLUDED.person_id`;
  }
  const people = assignments ?? await knownCalendarPeople(tx, userId, emails);
  const participantIds = [...new Set(emails.flatMap((email) => {
    const id = people.get(email);
    return id ? [id] : [];
  }))];
  if (!options.automatic && participantIds.length > 20) throw new BadRequestException("Choose up to 20 participants for this meeting");
  const meetingId = await createImportedMeeting(tx, userId, origin, event.title?.trim().slice(0, 200) ?? "",
    participantIds.slice(0, 20), event.all_day ? null : new Date(event.start));
  await tx.meeting.update({ where: { id: meetingId }, data: { calendarScheduledAt: event.all_day ? null : new Date(event.start) } });
  return { meeting_id: meetingId };
}

async function refreshDraftSchedule(tx: Prisma.TransactionClient, userId: string, origin: string,
  expectedTime: number | null, event: GoogleCalendarEvent) {
  // Live session creation and local edits acquire this same meeting lock.
  const [meeting] = await tx.$queryRaw<{ id: string; status: string; scheduled_at: Date | null }[]>`
    SELECT id,status,scheduled_at FROM meetings WHERE user_id=${userId}::uuid AND origin_key=${origin} FOR UPDATE
  `;
  if (!meeting || meeting.status !== "draft") throw new ConflictException("Select an existing imported draft to refresh its schedule");
  const active = await tx.assistantSession.count({
    where: { meetingId: meeting.id, status: { not: "closed" }, expiresAt: { gt: new Date() } },
  });
  if (active) throw new ConflictException("End the live meeting session before refreshing its schedule");

  const current = meeting.scheduled_at?.getTime() ?? null;
  const start = event.all_day ? null : Date.parse(event.start);
  if (current !== start && current !== expectedTime) throw new ConflictException("Meeting time changed. Refresh the draft before confirming");
  const scheduledAt = start === null ? null : new Date(start);
  await tx.meeting.update({ where: { id: meeting.id }, data: {
    ...(current !== start && { scheduledAt, updatedAt: new Date() }), calendarScheduledAt: scheduledAt, calendarSyncIssue: null,
  } });
  return { meeting_id: meeting.id };
}
