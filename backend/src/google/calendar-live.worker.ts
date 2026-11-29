import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import type { GoogleConnection, Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { DatabaseService } from "../database/database.service";
import { GoogleCalendarService, ownerDeclined, parseEvent } from "./google-calendar.service";
import { saveCalendarMeeting } from "./google-calendar-selection";
import { GoogleProviderService } from "./google-provider.service";

const day = 86_400_000;
const horizon = 90 * day;
type Row = Record<string, unknown>;
function object(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
}

function liveEvent(item: Row, email: string | null) {
  const event = parseEvent(item, null, email, true);
  if (!event || event.all_day || ownerDeclined(item, email)) return null;
  const solution = object(object(object(item.conferenceData).conferenceSolution).key);
  const meet = solution.type === "hangoutsMeet" ||
    (typeof item.hangoutLink === "string" && /^https:\/\/meet\.google\.com\//i.test(item.hangoutLink));
  const people = new Set(event.participants.map(p => p.email));
  const attendees = Array.isArray(item.attendees) ? item.attendees.map(object) : [];
  const invited = attendees.some(a => typeof a.email === "string" && people.has(a.email.trim().toLowerCase()));
  const incoming = people.size > 0 && attendees.some(a => a.self === true ||
    (email && typeof a.email === "string" && a.email.trim().toLowerCase() === email.trim().toLowerCase()));
  return meet || invited || incoming ? event : null;
}

@Injectable()
export class CalendarLiveWorker implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(CalendarLiveWorker.name);
  private timer?: NodeJS.Timeout;
  private readonly active = new Set<Promise<void>>();
  private claiming?: Promise<Promise<void>[]>;
  private refillRequested = false;

  constructor(private readonly db: DatabaseService, private readonly calendar: GoogleCalendarService,
    private readonly provider: GoogleProviderService) {}

  onModuleInit() {
    this.timer = setInterval(() => this.wake(), 3000);
    this.timer.unref();
    this.wake();
  }

  private wake() {
    if (this.timer) void this.tick().catch(() => this.log.warn("Calendar live import will retry"));
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.claiming?.catch(() => {});
    await Promise.all(this.active);
  }

  async tick() {
    if (this.claiming) {
      this.refillRequested = true;
      return;
    }
    this.claiming = this.startAvailable();
    let started: Promise<void>[];
    try {
      started = await this.claiming;
    } finally {
      this.claiming = undefined;
      if (this.refillRequested) {
        this.refillRequested = false;
        this.wake();
      }
    }
    await Promise.all(started);
  }

  private async startAvailable() {
    const available = 4 - this.active.size;
    if (!available) return [];
    const claim = randomUUID();
    const accounts = await this.db.$queryRaw<{ user_id: string }[]>`
      UPDATE google_connections SET live_claim=${claim}::uuid, live_due=now()+interval '2 minutes'
      WHERE user_id IN (SELECT user_id FROM google_connections WHERE live_enabled AND live_due<=now()
        AND (calendar_not_before IS NULL OR calendar_not_before<=now())
        ORDER BY live_due,user_id LIMIT ${available} FOR UPDATE SKIP LOCKED) RETURNING user_id`;
    return accounts.map(({ user_id }) => {
      const work = this.runPage(user_id, claim).catch(() => this.log.warn("Calendar live import will retry"))
        .finally(() => {
          this.active.delete(work);
          this.wake();
        });
      this.active.add(work);
      return work;
    });
  }

  private async runPage(userId: string, claim: string) {
    const account = await this.db.googleConnection.findFirst({ where: { userId, liveClaim: claim } });
    if (!account) return;
    try { await this.page(account); }
    catch { await this.defer(account, "unavailable"); }
  }

  private async defer(account: GoogleConnection, status: "unavailable" | "reauthorization_required", retryAfterMs = 0) {
    const delay = status === "unavailable" ? Math.max(30_000, retryAfterMs) : 3600_000;
    await this.db.googleConnection.updateMany({ where: { userId: account.userId, liveClaim: account.liveClaim },
      data: { syncStatus: status, liveClaim: null, liveDue: new Date(Date.now() + delay) } });
  }

  private async page(account: GoogleConnection) {
    const { userId, googleSub, liveClaim } = account;
    const access = await this.calendar.calendarAccess(userId);
    if (access.status !== "ready") return this.defer(account,
      access.status === "reauthorization_required" ? access.status : "unavailable",
      access.status === "unavailable" && "retryAfterMs" in access ? access.retryAfterMs : undefined);
    if (access.connection.googleSub !== googleSub) return;
    const now = Date.now();
    // Rebase daily to discover unchanged events entering the rolling recurrence window.
    const rebase = !account.liveReconciling && !account.livePage && account.liveWindow && now - account.liveWindow.getTime() >= day;
    const window = (!rebase && account.liveWindow) || new Date(now);
    const cursor = rebase ? null : account.liveCursor;
    let nextPage: string | null = null;
    let nextCursor = cursor;
    let reconciling = false;
    let items: Row[];
    if (account.liveReconciling) {
      // A full list can omit deleted instances and meetings moved outside the window. Verify each by ID.
      const prefix = `google:${googleSub}:`;
      const missing = await this.db.meeting.findMany({ where: {
        userId, status: "draft", originKey: { startsWith: prefix },
        AND: [{ OR: [{ calendarSyncIssue: null }, { calendarSyncIssue: { not: "cancelled" } }] },
          { OR: [{ calendarSeenAt: null }, { calendarSeenAt: { lt: window } }] },
          { OR: [{ scheduledAt: { gte: window } }, { calendarScheduledAt: { gte: window } }] }],
      }, select: { originKey: true }, orderBy: { id: "asc" }, take: 8 });
      items = [];
      for (const row of missing) {
        const id = row.originKey!.slice(prefix.length);
        const response = await this.calendar.calendarRequest(userId, googleSub,
          () => this.provider.getPrimaryCalendarEvent(access.value, id));
        if (response.status === "not_found") items.push({ id, status: "cancelled" });
        else if (response.status === "ready" && response.value.id === id) items.push(response.value);
        else return this.defer(account, response.status === "reauthorization_required" ? response.status : "unavailable",
          response.status === "unavailable" ? response.retryAfterMs : undefined);
      }
      reconciling = missing.length === 8;
    } else {
      const query = cursor ? new URLSearchParams({ syncToken: cursor }) :
        new URLSearchParams({ timeMin: window.toISOString(), timeMax: new Date(window.getTime() + horizon).toISOString() });
      if (account.livePage) query.set("pageToken", account.livePage);
      const page = await this.calendar.calendarRequest(userId, googleSub,
        () => this.provider.syncPrimaryCalendar(access.value, query));
      if (page.status === "invalid_page_token") {
        await this.db.googleConnection.updateMany({ where: { userId, liveClaim }, data: {
          livePage: null, liveCursor: null, liveWindow: null, liveReconciling: false, liveClaim: null,
          // A provider repeatedly issuing invalid page tokens must not spin on the same first page.
          liveDue: new Date(Date.now() + (account.livePage ? 30_000 : 0)),
        } });
        return;
      }
      if (page.status !== "ready") return this.defer(account,
        page.status === "reauthorization_required" ? page.status : "unavailable",
        page.status === "unavailable" ? page.retryAfterMs : undefined);
      const payload = page.value;
      if (payload.items !== undefined && !Array.isArray(payload.items)) return this.defer(account, "unavailable");
      items = (payload.items ?? []).map(object);
      nextPage = typeof payload.nextPageToken === "string" ? payload.nextPageToken : null;
      if (nextPage === account.livePage && nextPage) return this.defer(account, "unavailable");
      if (!nextPage) {
        if (typeof payload.nextSyncToken !== "string" || !payload.nextSyncToken) return this.defer(account, "unavailable");
        nextCursor = payload.nextSyncToken;
        reconciling = !cursor;
      }
    }
    await this.db.$transaction(async tx => {
      const locked = await tx.$queryRaw<{ user_id: string }[]>`SELECT user_id FROM google_connections WHERE user_id=${userId}::uuid
        AND live_enabled AND live_claim=${liveClaim}::uuid AND google_sub=${googleSub}
        AND refresh_token=${access.connection.refreshToken} FOR UPDATE`;
      if (!locked.length) return;
      for (const item of items) await this.apply(tx, account, item, window);
      const complete = !nextPage && !reconciling;
      await tx.googleConnection.update({ where: { userId }, data: {
        liveWindow: window, livePage: nextPage, liveCursor: nextCursor, liveReconciling: reconciling, liveClaim: null,
        ...(complete && { lastSyncedAt: new Date(), syncStatus: "ready" }), liveDue: new Date(Date.now() + (complete ? 60_000 : 0)),
      } });
    }, { timeout: 30_000 });
  }

  private async apply(tx: Prisma.TransactionClient, account: GoogleConnection, item: Row, window: Date) {
    if (typeof item.id !== "string" || !item.id) return;
    const { userId, googleSub } = account;
    const origin = `google:${googleSub}:${item.id}`;
    const where = { userId, originKey: origin, status: "draft" };
    if (item.status === "cancelled") {
      await tx.meeting.updateMany({ where, data: { calendarSyncIssue: "cancelled", calendarSeenAt: window } });
      return;
    }
    const event = liveEvent(item, account.email);
    if (!event) {
      await tx.meeting.updateMany({ where, data: { calendarSeenAt: window } });
      return;
    }
    const start = new Date(event.start);
    // Incremental pages can contain changes outside the initial bounded query.
    // Follow known drafts wherever they move, but only discover new ones within its window.
    const outsideDiscovery = start.getTime() < Date.now() || start.getTime() >= window.getTime() + horizon;
    if (outsideDiscovery && !await tx.meeting.count({ where })) return;
    // Published events already refer to an owner-managed meeting. Never duplicate or overwrite it.
    if (object(object(item.extendedProperties).private).voiceMeetingId ||
      await tx.calendarPublication.count({ where: { userId, googleSub, eventId: item.id } })) {
      await tx.meeting.updateMany({ where, data: { calendarSeenAt: window } });
      return;
    }
    await saveCalendarMeeting(tx, userId, account, event, { eventId: item.id, assignments: undefined }, undefined, { automatic: true });
    const [draft] = await tx.$queryRaw<{
      id: string; scheduled_at: Date | null; calendar_scheduled_at: Date | null; calendar_sync_issue: string | null;
    }[]>`SELECT id,scheduled_at,calendar_scheduled_at,calendar_sync_issue FROM meetings
      WHERE user_id=${userId}::uuid AND origin_key=${origin} AND status='draft' FOR UPDATE`;
    if (!draft) return;
    const local = draft.scheduled_at?.getTime();
    const baseline = draft.calendar_scheduled_at?.getTime();
    const remote = start.getTime();
    const canMove = local !== remote && baseline !== undefined && local === baseline && !await tx.assistantSession.count({
      where: { meetingId: draft.id, status: { not: "closed" }, expiresAt: { gt: new Date() } },
    });
    const conflict = local !== remote && !canMove && (baseline !== remote || draft.calendar_sync_issue === "schedule_conflict");
    const issue = conflict ? "schedule_conflict" : null;
    await tx.meeting.update({ where: { id: draft.id }, data: {
      calendarSeenAt: window, calendarScheduledAt: start, calendarSyncIssue: issue,
      ...(canMove && { scheduledAt: start }),
      ...((baseline !== remote || issue !== draft.calendar_sync_issue) && { updatedAt: new Date() }),
    } });
  }
}
