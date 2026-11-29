import {
  BadRequestException, Body, Controller, ForbiddenException, Get, Header, Headers, HttpCode, Post, Query, Req, UseGuards,
} from "@nestjs/common";
import { AuthGuard } from "../auth/auth.guard";
import type { PrincipalRequest } from "../auth/auth.types";
import { RateLimitService } from "../common/rate-limit.service";
import { record, uuidField } from "../common/validation";
import { SpeakerProfileService } from "../people/speaker-profile.service";
import { TelegramClientService } from "./telegram-client.service";
import { TelegramSessionStore } from "./telegram-session.store";

@Controller("api/telegram/voice-samples")
@UseGuards(AuthGuard)
export class TelegramVoiceController {
  constructor(
    private readonly sessions: TelegramSessionStore,
    private readonly telegram: TelegramClientService,
    private readonly profiles: SpeakerProfileService,
    private readonly limits: RateLimitService,
  ) {}

  @Get()
  @Header("Cache-Control", "no-store")
  async list(@Req() req: PrincipalRequest, @Headers("x-telegram-session") token?: string, @Query("chat_id") chatId?: string,
    @Query("before") before?: string, @Query("paged") paged?: string, @Query("dialog_cursor") cursor?: string) {
    const userId = req.auth.userId;
    this.limits.check(`telegram-voice-list:${userId}`, 30, 60_000);
    const sessionId = await this.sessions.requireLinkedSession(userId, token);
    if (before !== undefined && (!/^[1-9]\d{0,9}$/.test(before) || Number(before) > 2_147_483_647)) {
      throw new BadRequestException("Invalid before message id");
    }
    return this.telegram.listVoiceSamples(sessionId, chatId === undefined ? undefined : chatField(chatId),
      before === undefined ? undefined : Number(before), paged === "1" || before !== undefined, cursor);
  }

  @Post("import")
  @Header("Cache-Control", "no-store")
  @HttpCode(200)
  async importSample(@Req() req: PrincipalRequest, @Headers("x-telegram-session") token: string | undefined, @Body() body: unknown) {
    const userId = req.auth.userId;
    this.limits.check(`telegram-voice-import:${userId}`, 5, 60_000);
    const sessionId = await this.sessions.requireLinkedSession(userId, token);
    const data = record(body);
    const chatId = chatField(data.chat_id);
    const id = data.message_id;
    if (typeof id !== "number" || !Number.isInteger(id) || id <= 0 || id > 2_147_483_647) {
      throw new BadRequestException("Invalid field message_id");
    }
    const personId = data.person_id === undefined ? null : uuidField(data.person_id, "person_id");
    if (personId) await this.profiles.status(userId, personId);
    const audio = await this.telegram.downloadVoiceSample(sessionId, chatId, id);
    await this.sessions.requireLinkedSession(userId, token);
    if (!(await this.sessions.getSelectedChatIds(sessionId)).includes(chatId)) throw new ForbiddenException("Chat selection was withdrawn");
    return this.profiles.saveAudio(userId, personId, audio);
  }
}

function chatField(value: unknown): string {
  if (typeof value !== "string" || !/^-?[1-9]\d{0,19}$/.test(value)) throw new BadRequestException("Invalid field chat_id");
  return value;
}
