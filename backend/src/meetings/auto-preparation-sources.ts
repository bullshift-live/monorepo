import { Injectable, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { record } from "../common/validation";
import { DatabaseService } from "../database/database.service";
import { GoogleCalendarService, type AutoCalendarWindow } from "../google/google-calendar.service";
import { GoogleDriveService, readCalendarDriveFiles } from "../google/google-drive.service";
import { TelegramMeetingService, type ReadPreparationTargets } from "../telegram/telegram-meeting.service";
import { TelegramSessionStore } from "../telegram/telegram-session.store";
import { MeetingBriefingService } from "./meeting-briefing.service";

@Injectable()
export class AutoPreparationSources {
  constructor(private readonly calendar: GoogleCalendarService, private readonly drive: GoogleDriveService,
    private readonly sessions: TelegramSessionStore, private readonly telegram: TelegramMeetingService,
    private readonly database: DatabaseService, private readonly briefings: MeetingBriefingService) {}

  async selectedCalendar(userId: string, input: unknown, token?: string) {
    const { drive_files, ...selection } = record(input);
    const files = readCalendarDriveFiles(drive_files);
    const sessionId = token === undefined ? null : await this.sessions.requireLinkedSession(userId, token);
    return this.prepareCalendar(userId, selection, sessionId, files);
  }

  async calendarEvent(userId: string, eventId: string, window: AutoCalendarWindow, autoClaim?: string) {
    const sessionId = await this.sessions.latestLinkedSessionId(userId);
    return this.prepareCalendar(userId, { event_id: eventId }, sessionId, [], window, autoClaim);
  }

  private async prepareCalendar(userId: string, selection: unknown, sessionId: string | null,
    files: ReturnType<typeof readCalendarDriveFiles>, window?: AutoCalendarWindow, autoClaim?: string) {
    let source = await this.calendar.selectForPreparation(userId, selection, window);
    const { meetingId } = source;
    const eligible = (tx: Prisma.TransactionClient) => this.telegram.calendarTargets(tx, source, sessionId);
    const initial = await this.database.$transaction(tx => this.telegram.calendarTargets(tx, source, sessionId, !window));
    if (files.length) {
      await this.drive.importSelectedFiles(userId, meetingId, files);
      source = await this.calendar.recheckPreparation(source);
    }
    const histories = await this.telegram.readPreparationHistory(eligible, sessionId, initial);
    if (window || (initial.sessionActive && initial.targets.length)) source = await this.calendar.recheckPreparation(source);
    return this.queue(userId, meetingId, sessionId, eligible, initial, histories, autoClaim);
  }

  async acceptedSuggestion(userId: string, suggestionId: string, autoClaim?: string) {
    const accepted = await this.database.meetingSuggestion.findFirst({
      where: { id: suggestionId, userId, status: "accepted" }, select: { meetingId: true, personalGrant: { select: { sessionId: true } } },
    });
    if (!accepted?.meetingId) throw new NotFoundException("Accepted Telegram invitation not found");
    const sessionId = accepted.personalGrant?.sessionId ?? await this.sessions.latestLinkedSessionId(userId);
    return this.prepareAcceptedSuggestion(userId, suggestionId, accepted.meetingId, sessionId, autoClaim);
  }

  async prepareAcceptedSuggestion(userId: string, suggestionId: string, meetingId: string, sessionId: string | null, autoClaim?: string) {
    const eligible = (tx: Prisma.TransactionClient) =>
      this.telegram.acceptedSuggestionTargets(tx, userId, suggestionId, meetingId, sessionId);
    return this.prepareLinkedMeeting(userId, meetingId, sessionId, eligible, autoClaim);
  }

  async localMeeting(userId: string, meetingId: string, from: Date, to: Date, autoClaim?: string) {
    const sessionId = await this.sessions.latestLinkedSessionId(userId);
    const eligible = (tx: Prisma.TransactionClient) =>
      this.telegram.localMeetingTargets(tx, userId, meetingId, sessionId, from, to);
    return this.prepareLinkedMeeting(userId, meetingId, sessionId, eligible, autoClaim);
  }

  private async prepareLinkedMeeting(userId: string, meetingId: string, sessionId: string | null, eligible: ReadPreparationTargets, autoClaim?: string) {
    const initial = await this.database.$transaction(eligible);
    const histories = await this.telegram.readPreparationHistory(eligible, sessionId, initial);
    return this.queue(userId, meetingId, sessionId, eligible, initial, histories, autoClaim);
  }

  private async queue(userId: string, meetingId: string, sessionId: string | null, eligible: ReadPreparationTargets,
    initial: Awaited<ReturnType<ReadPreparationTargets>>, histories: Map<string,string>, autoClaim?: string) {
    let historyStatus: Awaited<ReturnType<TelegramMeetingService["savePreparationHistory"]>>["status"] = "not_connected";
    const job = await this.briefings.prepare(userId, meetingId, {
      autoClaim,
      calendarScope: async tx => {
        const current = await eligible(tx);
        const saved = await this.telegram.savePreparationHistory(tx, meetingId, sessionId, initial,
          autoClaim && !current.sessionActive ? { ...current, targets: [] } : current, histories);
        historyStatus = saved.status;
        return saved.scope;
      },
    });
    if (!job.briefing_id) throw new Error("Prepared briefing has no ID");
    return { meeting_id: meetingId, briefing_id: job.briefing_id, status: job.status, history_status: historyStatus };
  }
}
