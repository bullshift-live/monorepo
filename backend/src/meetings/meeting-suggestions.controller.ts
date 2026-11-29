import { BadRequestException, Body, Controller, Get, Header, Headers, HttpCode, Param, Post, Req, UseGuards } from "@nestjs/common";
import { AuthGuard } from "../auth/auth.guard";
import type { PrincipalRequest } from "../auth/auth.types";
import { RateLimitService } from "../common/rate-limit.service";
import { record, uuidField } from "../common/validation";
import { parseDateTime } from "../common/date-time";
import { BusinessWebhookService } from "../telegram/business-webhook";
import { MeetingSuggestionsService } from "./meeting-suggestions.service";

function confirmedTime(value: unknown): Date | null | undefined {
  if (value === undefined || value === null) return value;
  const time = parseDateTime(value);
  if (time === null) throw new BadRequestException("confirmed_scheduled_at must be an RFC3339 timestamp with a time zone or null");
  return new Date(time);
}

@Controller("api/telegram/business")
export class BusinessWebhookController {
  constructor(private readonly webhook: BusinessWebhookService) {}

  @Post("webhook") @HttpCode(200)
  receive(@Headers("x-telegram-bot-api-secret-token") secret: string | undefined, @Body() body: unknown) {
    return this.webhook.receive(secret, body);
  }
}

@Controller("api/meeting-suggestions")
@UseGuards(AuthGuard)
export class MeetingSuggestionsController {
  constructor(private readonly suggestions: MeetingSuggestionsService, private readonly limits: RateLimitService) {}

  @Get() @Header("Cache-Control","no-store")
  list(@Req() req: PrincipalRequest) { return this.suggestions.list(req.auth.userId); }

  @Post(":id/accept") @HttpCode(200)
  accept(@Req() req: PrincipalRequest, @Param("id") id: string, @Body() body: unknown) {
    const input = record(body ?? {});
    const person = input.person_id == null ? undefined : uuidField(input.person_id, "person_id").toLowerCase();
    return this.suggestions.accept(req.auth.userId, id, person, confirmedTime(input.confirmed_scheduled_at));
  }

  @Post(":id/prepare") @HttpCode(202) @Header("Cache-Control", "no-store")
  prepare(@Req() req: PrincipalRequest, @Param("id") id: string, @Body() body: unknown,
    @Headers("x-telegram-session") session?: string) {
    const { userId } = req.auth;
    this.limits.check(`briefing:prepare:${userId}`, 10, 60_000);
    const input = record(body ?? {});
    if (Object.keys(input).some(key => key !== "person_id" && key !== "confirmed_scheduled_at")) {
      throw new BadRequestException("Only person_id and confirmed_scheduled_at are supported");
    }
    const personId = input.person_id == null ? undefined : uuidField(input.person_id, "person_id").toLowerCase();
    return this.suggestions.prepare(userId, uuidField(id, "suggestion_id"), personId, session, confirmedTime(input.confirmed_scheduled_at));
  }

  @Post(":id/dismiss") @HttpCode(200)
  dismiss(@Req() req: PrincipalRequest, @Param("id") id: string) { return this.suggestions.dismiss(req.auth.userId,id); }
}
