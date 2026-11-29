import {
  BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException,
} from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import { record, uuidField } from "../common/validation";
import { DatabaseService } from "../database/database.service";
import { acceptsCalendarRead, CALENDAR_WRITE_SCOPE, GoogleProviderService } from "./google-provider.service";
import { GoogleTokenCipher } from "./google-token-cipher";

type CalendarConnection = { googleSub: string; refreshToken: string; scopes: Prisma.JsonValue };
type Draft = { title: string; status: string; scheduled_at: Date | null; origin_key: string | null };

@Injectable()
export class GoogleCalendarPublishService {
  private readonly cipher = new GoogleTokenCipher();
  constructor(private readonly db: DatabaseService, private readonly provider: GoogleProviderService) {}

  async publish(userId: string, requestedId: string, input: unknown) {
    const meetingId = uuidField(requestedId, "meeting_id").toLowerCase();
    const data = record(input);
    const minutes = data.duration_minutes;
    const expectedTitle = data.expected_title, expectedDate = data.expected_scheduled_at;
    if (data.confirmed !== true || typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440 ||
      Object.keys(data).some(key => !["confirmed", "duration_minutes", "expected_title", "expected_scheduled_at"].includes(key))) {
      throw new BadRequestException("Confirm publication and provide duration_minutes from 1 to 1440");
    }
    if ((expectedTitle !== undefined || expectedDate !== undefined) && (typeof expectedTitle !== "string" || !expectedTitle ||
      expectedTitle.length > 200 || typeof expectedDate !== "string" || expectedDate.length > 64 || !Number.isFinite(Date.parse(expectedDate)))) {
      throw new BadRequestException("Provide the title and scheduled time shown for confirmation");
    }

    const connection = await this.db.googleConnection.findUnique({ where: { userId },
      select: { googleSub: true, refreshToken: true, scopes: true } });
    if (!connection || !acceptsCalendarRead(connection.scopes)) throw new ForbiddenException("Connect Google Calendar first");
    const draft = await this.db.$transaction(tx => this.lockDraft(tx, userId, meetingId, connection));
    if (typeof expectedDate === "string" && (draft.title !== expectedTitle || draft.scheduled_at!.getTime() !== Date.parse(expectedDate))) {
      throw new ConflictException("Meeting changed. Open the updated meeting and confirm its schedule");
    }
    const original = this.originalEventId(draft.origin_key, connection.googleSub);
    if (!original && !(Array.isArray(connection.scopes) && connection.scopes.includes(CALENDAR_WRITE_SCOPE))) {
      throw new ForbiddenException("Connect Google Calendar with permission to publish events");
    }
    const access = await this.provider.refreshCalendarAccess(this.cipher.decrypt(connection.refreshToken), !original);
    if (access.status !== "ready") this.remoteError(access.status);

    // Commit the ID before the first external write. Retries and reverse selection use the same mapping
    // even if Google accepted the insert before the caller lost its connection.
    if (!original) await this.db.$transaction(async tx => {
      await this.lockDraft(tx, userId, meetingId, connection);
      const prior = await tx.calendarPublication.findUnique({ where: { meetingId } });
      if (prior && prior.googleSub !== connection.googleSub) throw new ConflictException("Meeting belongs to a different Google calendar");
      if (!prior) {
        const eventId = createHash("sha256").update([userId, connection.googleSub, meetingId].join("\0")).digest("hex");
        await tx.calendarPublication.create({ data: { meetingId, userId, googleSub: connection.googleSub, eventId } });
      }
    });

    return this.db.$transaction(async tx => {
      // A bounded network request runs under these locks so that a concurrent disconnect,
      // draft edit or second confirmed publication cannot cross an in-flight insert.
      const current = await this.lockDraft(tx, userId, meetingId, connection);
      if (current.title !== draft.title || current.scheduled_at!.getTime() !== draft.scheduled_at!.getTime()) {
        throw new ConflictException("Meeting changed during publication. Confirm the new schedule");
      }
      const publication = original ? null : await tx.calendarPublication.findUniqueOrThrow({ where: { meetingId } });
      const eventId = original ?? publication!.eventId;
      const found = await this.provider.getPrimaryCalendarEvent(access.value, eventId);
      let remote: Record<string, unknown>;
      if (found.status === "ready") {
        remote = found.value;
      } else if (found.status === "not_found") {
        if (original || publication?.publishedAt) throw new ConflictException("Previously linked Google event is no longer available");
        const inserted = await this.provider.insertPrimaryCalendarEvent(access.value, {
          id: eventId, summary: current.title,
          start: { dateTime: current.scheduled_at!.toISOString() },
          end: { dateTime: new Date(current.scheduled_at!.getTime() + minutes * 60_000).toISOString() },
          extendedProperties: { private: { voiceMeetingId: meetingId } },
        });
        if (inserted.status === "ready") remote = inserted.value;
        else {
          if (inserted.status === "reauthorization_required") this.remoteError(inserted.status);
          const retry = await this.provider.getPrimaryCalendarEvent(access.value, eventId);
          if (retry.status !== "ready") this.remoteError(retry.status);
          remote = retry.value;
        }
      } else this.remoteError(found.status);
      if (remote.id !== eventId || remote.status === "cancelled") throw new ConflictException("Google event is not available");
      if (!original) {
        const properties = remote.extendedProperties as {private?: {voiceMeetingId?: unknown}} | undefined;
        if (properties?.private?.voiceMeetingId !== meetingId) throw new ConflictException("Google event belongs to another meeting");
      }
      const start = (remote.start as {dateTime?: string} | undefined)?.dateTime;
      const end = (remote.end as {dateTime?: string} | undefined)?.dateTime;
      if (remote.summary !== current.title || !start || !end || Date.parse(start) !== current.scheduled_at!.getTime() ||
        Date.parse(end) !== current.scheduled_at!.getTime() + minutes * 60_000) {
        throw new ConflictException("This meeting already has a different event in Google Calendar. Review it there");
      }
      if (publication && !publication.publishedAt) await tx.calendarPublication.update({ where: { meetingId }, data: { publishedAt: new Date() } });
      return { event_id: eventId };
    }, { timeout: 24_000, maxWait: 5_000 });
  }

  private originalEventId(origin: string | null, googleSub: string) {
    if (!origin?.startsWith("google:")) return null;
    const prefix = `google:${googleSub}:`;
    if (!origin.startsWith(prefix)) throw new ConflictException("Meeting belongs to a different Google calendar");
    const id = origin.slice(prefix.length);
    if (!/^[A-Za-z0-9_-]{1,1024}$/.test(id)) throw new ConflictException("Invalid Google event reference");
    return id;
  }

  private async lockDraft(tx: Prisma.TransactionClient, userId: string, meetingId: string, connection: CalendarConnection) {
    const active = await tx.$queryRaw<{user_id: string}[]>`
      SELECT user_id FROM google_connections WHERE user_id = ${userId}::uuid AND google_sub = ${connection.googleSub}
        AND refresh_token = ${connection.refreshToken} AND scopes = ${JSON.stringify(connection.scopes)}::jsonb FOR SHARE
    `;
    if (!active.length) throw new ConflictException("Google Calendar connection changed");
    const [meeting] = await tx.$queryRaw<Draft[]>`
      SELECT title,status,scheduled_at,origin_key FROM meetings WHERE id = ${meetingId}::uuid AND user_id = ${userId}::uuid FOR UPDATE
    `;
    if (!meeting) throw new NotFoundException("Meeting not found");
    if (meeting.status !== "draft" || !meeting.scheduled_at) throw new ConflictException("Schedule a draft meeting before publishing");
    return meeting;
  }

  private remoteError(status: string): never {
    if (status === "reauthorization_required") throw new ForbiddenException("Reconnect Google Calendar");
    throw new ServiceUnavailableException("Google Calendar did not confirm the event. Try again.");
  }
}
