import { isCalendarDate, parseDateTime, timeZoneField } from "../common/date-time";
import { BadRequestException, ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { stringField } from "../common/validation";
import { DatabaseService } from "../database/database.service";
import { acceptsCalendarRead, GoogleProviderService } from "./google-provider.service";
import { GoogleTokenCipher } from "./google-token-cipher";
import { calendarParticipants, knownCalendarPeople, readSelection, saveCalendarMeeting } from "./google-calendar-selection";

const DAY_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_WINDOW_MS = 7 * DAY_MS;
const MAX_WINDOW_MS = 90 * DAY_MS;

type CalendarRequest = {
  time_min?: unknown;
  time_max?: unknown;
  time_zone?: unknown;
  limit?: unknown;
  page_token?: unknown;
};

export type GoogleCalendarEvent = {
  id: string;
  title: string | null;
  start: string;
  end: string;
  all_day: boolean;
  time_zone: string | null;
  status: "confirmed" | "tentative";
  updated_at: string | null;
  organizer_email: string | null;
  attendee_emails: string[];
  participants: { email: string; person_id: string | null }[];
};

export type AutoCalendarWindow = { googleSub: string; from: Date; to: Date };

type CalendarResult = {
  status: "ready" | "not_connected" | "reauthorization_required" | "unavailable";
  events: GoogleCalendarEvent[];
  next_page_token: string | null;
  time_min: string;
  time_max: string;
  time_zone: string | null;
};

@Injectable()
export class GoogleCalendarService {
  private readonly cipher = new GoogleTokenCipher();

  constructor(private readonly database: DatabaseService, private readonly provider: GoogleProviderService) {}

  async listEvents(userId: string, input: CalendarRequest = {}, forPreparation = false): Promise<CalendarResult> {
    const { timeMin, timeMax, timeZone, pageToken, limit } = parseQuery(input);
    const result = { events: [], next_page_token: null, time_min: timeMin, time_max: timeMax, time_zone: timeZone };
    const access = await this.calendarAccess(userId);
    if (access.status !== "ready") return { ...result, status: access.status };

    const query = new URLSearchParams({ timeMin, timeMax, maxResults: String(limit) });
    if (timeZone) query.set("timeZone", timeZone);
    if (pageToken) query.set("pageToken", pageToken);
    const response = await this.calendarRequest(userId, access.connection.googleSub,
      () => this.provider.listPrimaryCalendarEvents(access.value, query));
    if (response.status === "invalid_page_token") throw new BadRequestException("Invalid or expired page_token. Request the first page again.");
    if (response.status !== "ready") return { ...result, status: response.status };

    const payload = asObject(response.value);
    if (!payload || (payload.items !== undefined && !Array.isArray(payload.items))) return { ...result, status: "unavailable" };
    const resolvedTimeZone = timeZone ?? optionalString(payload.timeZone);
    let events = (payload.items ?? []).flatMap((item: unknown) => {
      if (forPreparation && ownerDeclined(item, access.connection.email)) return [];
      const event = parseEvent(item, resolvedTimeZone, access.connection.email);
      return event ? [event] : [];
    });
    if (forPreparation && access.connection.livePreferenceSet && events.length) {
      // Once the user chooses a live mode, discovery owns draft creation. Briefings prepare existing meetings.
      const prefix = `google:${access.connection.googleSub}:`;
      const ids = events.map(event => event.id);
      const [imports, publications] = await Promise.all([
        this.database.meeting.findMany({ where: { userId, status: "draft", originKey: { in: ids.map(id => prefix + id) } },
          select: { originKey: true } }),
        this.database.calendarPublication.findMany({ where: { userId, googleSub: access.connection.googleSub, eventId: { in: ids } },
          select: { eventId: true } }),
      ]);
      const existing = new Set([...imports.map(m => m.originKey!.slice(prefix.length)), ...publications.map(p => p.eventId)]);
      events = events.filter(event => existing.has(event.id));
    }
    const people = await knownCalendarPeople(this.database, userId,
      [...new Set(events.flatMap((event) => event.participants.map(({ email }) => email)))]);
    for (const event of events) {
      for (const participant of event.participants) participant.person_id = people.get(participant.email) ?? null;
    }
    return {
      ...result,
      status: "ready",
      events,
      next_page_token: optionalString(payload.nextPageToken),
      time_zone: resolvedTimeZone,
    };
  }

  async calendarAccess(userId: string) {
    const connection = await this.database.googleConnection.findUnique({ where: { userId },
      select: { scopes: true, refreshToken: true, googleSub: true, email: true, livePreferenceSet: true } });
    if (!connection) return { status: "not_connected" } as const;
    if (!acceptsCalendarRead(connection.scopes))
      return { status: "reauthorization_required" } as const;
    let refreshToken: string;
    try { refreshToken = this.cipher.decrypt(connection.refreshToken); }
    catch { return { status: "unavailable" } as const; }
    const access = await this.calendarRequest(userId, connection.googleSub,
      () => this.provider.refreshCalendarAccess(refreshToken));
    if (access.status === "reauthorization_required") {
      await this.database.googleConnection.updateMany({ where: { userId, refreshToken: connection.refreshToken },
        data: { syncStatus: access.status } });
    }
    return access.status === "ready" ? { ...access, connection } : access;
  }

  // Each outbound read, including follow-up pages and reconciliation by event ID,
  // observes delays reported by either worker. In-flight requests may finish normally.
  async calendarRequest<T extends { status: string; retryAfterMs?: number }>(
    userId: string, googleSub: string, request: () => Promise<T>,
  ): Promise<T | { status: "unavailable"; retryAfterMs?: number }> {
    const permitted = await this.database.$queryRaw<{ok: number}[]>`SELECT 1 AS ok FROM google_connections
      WHERE user_id=${userId}::uuid AND google_sub=${googleSub}
      AND (calendar_not_before IS NULL OR calendar_not_before<=clock_timestamp())`;
    if (!permitted.length) return { status: "unavailable" };
    const response = await request();
    if (response.status === "unavailable" && response.retryAfterMs && response.retryAfterMs > 0) {
      await this.database.$executeRaw`UPDATE google_connections SET calendar_not_before=
        greatest(calendar_not_before,clock_timestamp()+${response.retryAfterMs} * interval '1 millisecond')
        WHERE user_id=${userId}::uuid AND google_sub=${googleSub}`;
    }
    return response;
  }

  async select(userId: string, input: unknown) {
    const selection = readSelection(input);
    const { event, connection, publishedMeetingId } = await this.fetchEvent(userId, selection);
    return this.database.$transaction(tx => saveCalendarMeeting(tx, userId, connection, event, selection, publishedMeetingId));
  }

  async selectForPreparation(userId: string, input: unknown, window?: AutoCalendarWindow) {
    const selection = readSelection(input);
    if (selection.expectedScheduledAt !== undefined) throw new BadRequestException("refresh_schedule is not supported for preparation");
    const { event, connection, publishedMeetingId } = await this.fetchEvent(userId, selection, window);
    const emails = event.participants.map(p => p.email);
    if (selection.assignments && [...selection.assignments.keys()].some(email => !emails.includes(email))) {
      throw new BadRequestException("One or more assignments are not eligible participants of this event");
    }
    return this.database.$transaction(async tx => {
      const { meeting_id: meetingId } = await saveCalendarMeeting(tx, userId, connection, event, selection, publishedMeetingId, { prepareExisting: Boolean(window) });
      const known = await knownCalendarPeople(tx, userId, emails);
      const participants = [...known].filter(([email,id]) => !selection.assignments || selection.assignments.get(email) === id);
      const meeting = await tx.meeting.findFirst({ where: { userId, id: meetingId }, select: {
        status: true, personId: true, additionalParticipants: { select: { personId: true } },
      } });
      if (meeting?.status !== "draft") throw new ConflictException("Only a draft meeting can be prepared from Calendar");
      if (selection.assignments) {
        const roster = new Set([meeting.personId, ...meeting.additionalParticipants.map(p => p.personId)]);
        if ([...selection.assignments].some(([email,id]) => known.get(email) !== id || !roster.has(id))) {
          throw new ConflictException("Selected participants must match the draft roster and their confirmed email identities");
        }
      }
      return { eventId: event.id, userId, connection, meetingId, participants, publishedMeetingId, window };
    });
  }

  async recheckPreparation(source: CalendarPreparationSource): Promise<CalendarPreparationSource> {
    const { event, connection, publishedMeetingId } = await this.fetchEvent(source.userId, { eventId: source.eventId }, source.window);
    if (connection.googleSub !== source.connection.googleSub || connection.refreshToken !== source.connection.refreshToken ||
        publishedMeetingId !== source.publishedMeetingId) throw new ConflictException("Calendar source changed during preparation");
    const eligible = new Set(event.participants.map(p => p.email));
    return { ...source, participants: source.participants.filter(([email]) => eligible.has(email)) };
  }

  private async fetchEvent(userId: string, selection: { eventId: string; expectedScheduledAt?: number | null }, window?: AutoCalendarWindow) {
    const { eventId } = selection;
    const access = await this.calendarAccess(userId);
    if (access.status === "unavailable") throw new ServiceUnavailableException("Google Calendar is unavailable");
    if (access.status !== "ready") throw new ConflictException("Connect Google Calendar to select an event");
    if (window && access.connection.googleSub !== window.googleSub) throw new ConflictException("Calendar account changed");
    const fetched = await this.calendarRequest(userId, access.connection.googleSub,
      () => this.provider.getPrimaryCalendarEvent(access.value, eventId));
    if (fetched.status === "not_found" || (fetched.status === "ready" && fetched.value.status === "cancelled")) {
      throw new NotFoundException("Calendar event was removed or cancelled");
    }
    if (fetched.status === "reauthorization_required") throw new ConflictException("Reconnect Google Calendar");
    if (fetched.status !== "ready") throw new ServiceUnavailableException("Could not read the calendar event");
    const event = parseEvent(fetched.value, null, access.connection.email, selection.expectedScheduledAt !== undefined);
    if (!event || event.id !== eventId) throw new ServiceUnavailableException("Google returned an invalid calendar event");
    if (window) {
      const start = Date.parse(event.start);
      if (event.all_day || event.status !== "confirmed" || ownerDeclined(fetched.value, access.connection.email) ||
          start < Math.max(Date.now(), window.from.getTime()) || start >= window.to.getTime()) {
        throw new ConflictException("Calendar event is no longer due for preparation");
      }
    }
    const properties = asObject(asObject(fetched.value.extendedProperties)?.private);
    return { event, connection: access.connection, publishedMeetingId: properties?.voiceMeetingId };
  }
}

function parseQuery(input: CalendarRequest) {
  const pageToken = input.page_token === undefined ? null : stringField(input.page_token, "page_token", 4_096);
  if (pageToken && (input.time_min === undefined || input.time_max === undefined))
    throw new BadRequestException("For page_token, pass time_min and time_max of the first page");
  const min = parseQueryTime(input.time_min, "time_min");
  const max = parseQueryTime(input.time_max, "time_max");
  const timeMin = min ?? (max === undefined ? Math.floor(Date.now() / 1_000) * 1_000 : max - DEFAULT_WINDOW_MS);
  const timeMax = max ?? timeMin + DEFAULT_WINDOW_MS;
  if (timeMin >= timeMax || timeMax - timeMin > MAX_WINDOW_MS)
    throw new BadRequestException("time_max must be later than time_min. Maximum range is 90 days.");

  const timeZone = input.time_zone === undefined ? null : timeZoneField(input.time_zone);

  const parsedLimit = typeof input.limit === "string" && /^\d{1,3}$/.test(input.limit) ? Number(input.limit) : input.limit;
  const limit = parsedLimit === undefined ? 30 : parsedLimit;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new BadRequestException("limit must be an integer from 1 to 100");

  return { timeMin: new Date(timeMin).toISOString(), timeMax: new Date(timeMax).toISOString(), timeZone, pageToken, limit };
}

function parseQueryTime(value: unknown, field: string) {
  if (value === undefined) return undefined;
  const milliseconds = parseDateTime(stringField(value, field, 45));
  if (milliseconds === null) throw new BadRequestException(`Invalid field ${field}. Expected an RFC 3339 date with a time zone.`);
  return Math.floor(milliseconds / 1_000) * 1_000;
}

function formatDateTime(value: unknown): string | null {
  const milliseconds = parseDateTime(value);
  return milliseconds === null ? null : new Date(milliseconds).toISOString();
}

export function ownerDeclined(value: unknown, email: string | null) {
  const attendees = asObject(value)?.attendees;
  if (!Array.isArray(attendees)) return false;
  const ownEmail = email?.trim().toLowerCase();
  return attendees.some(value => {
    const attendee = asObject(value);
    return attendee?.responseStatus === "declined" && (attendee.self === true ||
      (ownEmail && optionalString(attendee.email)?.trim().toLowerCase() === ownEmail));
  });
}

export function parseEvent(value: unknown, calendarTimeZone: string | null, ownEmail: string | null,
  validateInterval = false): GoogleCalendarEvent | null {
  const item = asObject(value);
  if (!item || typeof item.id !== "string" || (item.status !== "confirmed" && item.status !== "tentative")) return null;
  const start = asObject(item.start);
  const end = asObject(item.end);
  if (!start || !end) return null;

  const startDate = isCalendarDate(start.date) ? start.date : null;
  const endDate = isCalendarDate(end.date) ? end.date : null;
  const from = startDate ?? formatDateTime(start.dateTime);
  const to = startDate ? endDate : formatDateTime(end.dateTime);
  if (!from || !to) return null;
  if (validateInterval) {
    if (startDate) {
      if (start.dateTime !== undefined || end.dateTime !== undefined || from >= to) return null;
    } else if (start.date !== undefined || end.date !== undefined || Date.parse(from) > Date.parse(to)) return null;
  }

  const attendees = Array.isArray(item.attendees) ? item.attendees : [];
  return {
    id: item.id,
    title: optionalString(item.summary),
    start: from,
    end: to,
    all_day: startDate !== null,
    time_zone: startDate ? null : optionalString(start.timeZone) ?? calendarTimeZone,
    status: item.status,
    updated_at: formatDateTime(item.updated),
    organizer_email: optionalString(asObject(item.organizer)?.email),
    participants: calendarParticipants(item, ownEmail).map((email) => ({ email, person_id: null })),
    attendee_emails: [...new Set(attendees.flatMap((attendee: unknown) => {
      const email = optionalString(asObject(attendee)?.email);
      return email ? [email] : [];
    }))],
  };
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

export type CalendarPreparationSource = Awaited<ReturnType<GoogleCalendarService["selectForPreparation"]>>;
