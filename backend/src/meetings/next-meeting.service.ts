import { BadRequestException, Injectable } from "@nestjs/common";
import { record, stringField } from "../common/validation";
import { GoogleCalendarService } from "../google/google-calendar.service";
import { CommitmentsService } from "../people/commitments.service";
import { PeopleService } from "../people/people.service";
import { MeetingsService } from "./meetings.service";

@Injectable()
export class NextMeetingService {
  constructor(
    private readonly meetings: MeetingsService,
    private readonly people: PeopleService,
    private readonly commitments: CommitmentsService,
    private readonly calendar: GoogleCalendarService,
  ) {}

  async draft(userId: string, meetingId: string, input: unknown) {
    const body = record(input ?? {});
    if (Object.keys(body).some((key) => !["calendar", "calendar_event_id"].includes(key))) {
      throw new BadRequestException("Provide calendar or calendar_event_id");
    }
    const calendarQuery = body.calendar === undefined ? undefined : record(body.calendar);
    if (calendarQuery && Object.keys(calendarQuery).some((key) => !["time_min", "time_max", "time_zone", "limit", "page_token"].includes(key))) {
      throw new BadRequestException("Invalid calendar fields");
    }
    const eventId = body.calendar_event_id === undefined ? undefined : stringField(body.calendar_event_id, "calendar_event_id", 1024);
    if (eventId && !calendarQuery) throw new BadRequestException("Provide calendar for calendar_event_id");
    const meeting = await this.meetings.get(userId, meetingId);
    const personId = meeting.person_ids[0] ?? null;
    const [reports, commitments, calendar] = await Promise.all([
      personId ? this.people.recentReports(userId, personId) : [],
      personId ? this.commitments.listForPerson(userId, personId, "open", undefined, "10") : [],
      calendarQuery ? this.calendar.listEvents(userId, calendarQuery) : null,
    ]);
    const selected = eventId ? calendar?.events.find((event) => event.id === eventId) : undefined;
    if (eventId && calendar?.status === "ready" && !selected) {
      throw new BadRequestException("calendar_event_id is not present on the selected page");
    }
    const proposedGoals = commitments.map(({ what }) => (
      (meeting.language === "en" ? "Follow up: " : "Обсудить договорённость: ") + what
    ).slice(0, 1000));
    const unfinishedGoals = meeting.goals.filter(({ status }) => status !== "achieved").map(({ text }) => text);
    const goals = [...new Set([...proposedGoals, ...unfinishedGoals])].slice(0, 3);
    return {
      draft: {
        title: selected?.title?.slice(0, 200).trim() || meeting.title,
        type: meeting.type,
        person_ids: personId ? [personId] : [],
        goals: goals.length ? goals : [meeting.language === "en" ? "Review previous outcomes and agree on next steps" : "Сверить предыдущие итоги и согласовать следующие шаги"],
        user_role: meeting.user_role,
        instructions: "",
        scheduled_at: selected && !selected.all_day ? selected.start : null,
        language: meeting.language,
        hint_frequency: meeting.hint_frequency,
        hint_types: meeting.hint_types,
      },
      history: { reports: reports.slice(0, 5), open_commitments: commitments },
      calendar: calendar && {
        ...calendar,
        events: calendar.events.map(({ id, title, start, end, all_day, time_zone }) => ({ id, title, start, end, all_day, time_zone })),
      },
    };
  }
}
