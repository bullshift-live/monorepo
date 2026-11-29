import {
  BadRequestException, Body, Controller, Delete, Get, Header, Headers, HttpCode, Param, Post, Put, Req, UseGuards,
} from "@nestjs/common";
import { AuthGuard } from "../auth/auth.guard";
import type { PrincipalRequest } from "../auth/auth.types";
import { RateLimitService } from "../common/rate-limit.service";
import { record, uuidField } from "../common/validation";
import { TelegramMeetingService } from "./telegram-meeting.service";
import { TelegramSessionStore } from "./telegram-session.store";

@Controller("api")
@UseGuards(AuthGuard)
export class TelegramMeetingController {
  constructor(private readonly meetings: TelegramMeetingService, private readonly sessions: TelegramSessionStore,
    private readonly limits: RateLimitService) {}

  @Get("telegram/contacts")
  @Header("Cache-Control", "no-store")
  async contacts(@Req() req: PrincipalRequest, @Headers("x-telegram-session") token?: string) {
    const { userId } = req.auth;
    this.limits.check(`telegram-contacts:${userId}`, 30, 60_000);
    return this.meetings.contacts(userId, await this.sessions.requireLinkedSession(userId, token));
  }

  @Put("people/:id/telegram-contact")
  async link(@Req() req: PrincipalRequest, @Param("id") id: string, @Body() body: unknown,
    @Headers("x-telegram-session") token?: string) {
    const { userId } = req.auth;
    this.limits.check(`telegram-contact-link:${userId}`, 30, 60_000);
    const personId = uuidField(id, "person_id");
    const contactId = record(body).contact_id;
    if (typeof contactId !== "string" || !/^[1-9]\d{0,18}$/.test(contactId)) throw new BadRequestException("Invalid contact_id");
    return this.meetings.setContact(userId, personId, contactId, await this.sessions.requireLinkedSession(userId, token));
  }

  @Delete("people/:id/telegram-contact")
  async unlink(@Req() req: PrincipalRequest, @Param("id") id: string) {
    return this.meetings.setContact(req.auth.userId, uuidField(id, "person_id"), null);
  }

  @Post("meetings/:id/telegram-history")
  @HttpCode(200)
  async importHistory(@Req() req: PrincipalRequest, @Param("id") id: string, @Body() body: unknown,
    @Headers("x-telegram-session") token?: string) {
    const { userId } = req.auth;
    this.limits.check(`telegram-meeting-history:${userId}`, 10, 60_000);
    const meetingId = uuidField(id, "meeting_id");
    const ids = record(body).person_ids;
    if (!Array.isArray(ids) || !ids.length || ids.length > 20) throw new BadRequestException("Choose 1 to 20 participants");
    const personIds = ids.map(personId => uuidField(personId, "person_id").toLowerCase());
    if (new Set(personIds).size !== ids.length) throw new BadRequestException("Duplicate participant");
    return this.meetings.importHistory(userId, await this.sessions.requireLinkedSession(userId, token), meetingId, personIds);
  }
}
