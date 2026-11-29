import { Body, Controller, Delete, Get, Header, HttpCode, Param, Patch, Post, Put, Query, Req, UseGuards } from "@nestjs/common";
import { AuthGuard, ReadAccessGuard } from "../auth/auth.guard";
import type { PrincipalRequest } from "../auth/auth.types";
import { RateLimitService } from "../common/rate-limit.service";
import { MeetingReportService } from "./meeting-report.service";
import { MeetingBriefingService } from "./meeting-briefing.service";
import { NextMeetingService } from "./next-meeting.service";
import { MeetingsService } from "./meetings.service";

@Controller("api/meetings")
export class MeetingsController {
  constructor(
    private readonly meetings: MeetingsService,
    private readonly briefing: MeetingBriefingService,
    private readonly report: MeetingReportService,
    private readonly limits: RateLimitService,
    private readonly nextMeeting: NextMeetingService,
  ) {}

  @Get()
  @UseGuards(ReadAccessGuard)
  list(@Req() request: PrincipalRequest, @Query("date") date?: string) {
    return this.meetings.list(request.auth.userId,date);
  }

  @Get(":id")
  @UseGuards(ReadAccessGuard)
  get(@Req() request: PrincipalRequest, @Param("id") id: string) {
    return this.meetings.get(request.auth.userId,id);
  }

  @Get(":id/telegram-chats")
  @UseGuards(AuthGuard)
  telegramChats(@Req() req: PrincipalRequest, @Param("id") id: string) {
    return this.meetings.telegramChats(req.auth.userId,id);
  }

  @Put(":id/telegram-chats")
  @UseGuards(AuthGuard)
  saveTelegramChats(@Req() req: PrincipalRequest, @Param("id") id: string, @Body() body: unknown) {
    return this.meetings.saveTelegramChats(req.auth.userId,id,body);
  }

  @Post()
  @UseGuards(AuthGuard)
  create(@Req() request: PrincipalRequest, @Body() body: unknown) {
    return this.meetings.create(request.auth.userId,body);
  }

  @Patch(":id")
  @UseGuards(AuthGuard)
  update(@Req() request: PrincipalRequest, @Param("id") id: string, @Body() body: unknown) {
    return this.meetings.update(request.auth.userId,id,body);
  }

  @Patch(":id/goals/:goalId")
  @UseGuards(AuthGuard)
  updateGoal(@Req() request: PrincipalRequest, @Param("id") id: string, @Param("goalId") goalId: string, @Body() body: unknown) {
    return this.meetings.updateGoal(request.auth.userId,id,goalId,body);
  }

  @Post(":id/prepare")
  @UseGuards(AuthGuard)
  @HttpCode(202)
  @Header("Cache-Control", "no-store")
  prepare(@Req() request: PrincipalRequest, @Param("id") id: string) {
    this.limits.check(`briefing:prepare:${request.auth.userId}`, 10, 60_000);
    return this.briefing.prepare(request.auth.userId, id);
  }

  @Get(":id/briefing")
  @UseGuards(AuthGuard)
  @Header("Cache-Control", "no-store")
  getBriefing(@Req() request: PrincipalRequest, @Param("id") id: string) {
    return this.briefing.get(request.auth.userId, id);
  }

  @Post(":id/next-meeting-draft")
  @UseGuards(AuthGuard)
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  draftNextMeeting(@Req() request: PrincipalRequest, @Param("id") id: string, @Body() body: unknown) {
    this.limits.check(`meeting:draft:${request.auth.userId}`, 20, 60_000);
    return this.nextMeeting.draft(request.auth.userId, id, body);
  }

  @Post(":id/end")
  @UseGuards(AuthGuard)
  @HttpCode(202)
  @Header("Cache-Control", "no-store")
  end(@Req() request: PrincipalRequest, @Param("id") id: string) {
    this.limits.check(`report:end:${request.auth.userId}`, 10, 60_000);
    return this.report.end(request.auth.userId, id);
  }

  @Get(":id/report")
  @UseGuards(AuthGuard)
  @Header("Cache-Control", "no-store")
  getReport(@Req() request: PrincipalRequest, @Param("id") id: string) {
    return this.report.get(request.auth.userId, id);
  }

  @Post(":id/report/retry")
  @UseGuards(AuthGuard)
  @HttpCode(202)
  @Header("Cache-Control", "no-store")
  retryReport(@Req() request: PrincipalRequest, @Param("id") id: string) {
    this.limits.check(`report:retry:${request.auth.userId}`, 10, 60_000);
    return this.report.retry(request.auth.userId, id);
  }

  @Patch(":id/report")
  @UseGuards(AuthGuard)
  @Header("Cache-Control", "no-store")
  reviewReport(@Req() request: PrincipalRequest, @Param("id") id: string, @Body() body: unknown) {
    this.limits.check(`report:review:${request.auth.userId}`, 20, 60_000);
    return this.report.review(request.auth.userId, id, body);
  }

  @Post(":id/follow-up-draft")
  @UseGuards(AuthGuard)
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  followUpDraft(@Req() request: PrincipalRequest, @Param("id") id: string) {
    this.limits.check(`report:follow-up:${request.auth.userId}`, 10, 60_000);
    return this.report.followUp(request.auth.userId, id);
  }

  @Delete(":id")
  @UseGuards(AuthGuard)
  remove(@Req() request: PrincipalRequest, @Param("id") id: string) {
    return this.meetings.remove(request.auth.userId,id);
  }
}
