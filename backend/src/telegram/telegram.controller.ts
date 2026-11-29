import {
  BadGatewayException,
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpException,
  Post,
  Put,
  Query,
  UnauthorizedException,
} from "@nestjs/common";
import { RateLimitService } from "../common/rate-limit.service";
import { TelegramClientService } from "./telegram-client.service";
import { TelegramSessionStore } from "./telegram-session.store";

@Controller("api/telegram")
export class TelegramController {
  constructor(
    private readonly telegram: TelegramClientService,
    private readonly sessions: TelegramSessionStore,
    private readonly limits: RateLimitService,
  ) {}

  @Get("status")
  async status(@Headers("authorization") authorization?: string) {
    const session = await this.optionalSession(authorization);
    return this.telegram.status(session?.sessionId);
  }

  @Post("auth/send-code")
  async sendCode(@Body() body?: Record<string, unknown>) {
    const phone = this.stringField(body?.phone, "phone", 32);
    const result = await this.authRequest(this.telegram.sendCode(phone));
    return {
      status: "code_sent",
      challenge_id: result.challengeId,
      delivery: result.delivery,
    };
  }

  @Post("auth/verify-code")
  async verifyCode(@Body() body?: Record<string, unknown>) {
    const challengeId = this.stringField(body?.challenge_id, "challenge_id", 128);
    const code = this.stringField(body?.code, "code", 16);
    const password = body?.password;
    if (password !== undefined && (typeof password !== "string" || !password.length || password.length > 256)) {
      throw new BadRequestException("Invalid field password");
    }
    const result = await this.authRequest(
      this.telegram.verifyCode(challengeId, code, password)
    );
    if (result.status === "password_required")
      return { status: result.status, challenge_id: challengeId };
    return {
      status: result.status,
      session_token: result.sessionToken,
      user: result.user,
    };
  }

  @Delete("session")
  async disconnect(@Headers("authorization") authorization?: string) {
    const session = await this.requiredSession(authorization);
    await this.telegram.disconnect(session.sessionId);
    return { status: "disconnected" };
  }

  @Get("dialogs")
  async listDialogs(
    @Headers("authorization") authorization?: string,
    @Query("limit") limit?: string,
    @Query("cursor") cursor?: string,
  ) {
    const session = await this.requiredSession(authorization);
    if (cursor !== undefined) {
      this.limits.check(`telegram-dialog-pages:${session.sessionId}`, 30, 60_000);
      return this.apiRequest(this.telegram.listDialogsPage(session.sessionId, cursor));
    }
    return this.apiRequest(
      this.telegram.listDialogs(session.sessionId, this.limit(limit, 100, 200))
    );
  }

  @Get("selected-chats")
  async selectedChats(@Headers("authorization") authorization?: string) {
    const session = await this.requiredSession(authorization);
    return this.apiRequest(this.telegram.selectedDialogs(session.sessionId));
  }

  @Put("selected-chats")
  async updateSelectedChats(@Headers("authorization") authorization?: string, @Body() body?: Record<string, unknown>) {
    const session = await this.requiredSession(authorization);
    const ids = this.chatIds(body?.chat_ids, "chat_ids");
    const expected = body?.expected_chat_ids === undefined ? undefined : this.chatIds(body.expected_chat_ids, "expected_chat_ids");
    return this.apiRequest(this.telegram.updateSelectedDialogs(session.sessionId, ids, expected));
  }

  @Get("search")
  async search(
    @Headers("authorization") authorization?: string,
    @Query("q") query?: string,
    @Query("limit") limit?: string
  ) {
    const session = await this.requiredSession(authorization);
    const term = this.stringField(query, "q", 128);
    if (term.length < 2) throw new BadRequestException("q must be at least 2 characters");
    if (term.length < 2)
      throw new BadRequestException("q must be at least 2 characters");
    return this.apiRequest(
      this.telegram.search(session.sessionId, term, this.limit(limit, 20, 50))
    );
  }

  @Get("messages/recent")
  async recentMessages(
    @Headers("authorization") authorization?: string,
    @Query("chats") chats?: string | string[],
    @Query("limit") limit?: string
  ) {
    const session = await this.requiredSession(authorization);
    const names = (Array.isArray(chats) ? chats : chats ? [chats] : [])
      .flatMap((value) => value.split(","))
      .map((value) => value.trim())
      .filter(Boolean);
    if (names.length < 1 || names.length > 10)
      throw new BadRequestException("Provide 1 to 10 chats");
    return this.apiRequest(
      this.telegram.getRecentMessages(
        session.sessionId,
        names,
        this.limit(limit, 20, 50),
        await this.sessions.getSelectedChatIds(session.sessionId)
      )
    );
  }

  @Post("messages")
  async sendMessage(
    @Headers("authorization") authorization?: string,
    @Body() body?: Record<string, unknown>
  ) {
    const session = await this.requiredSession(authorization);
    if (body?.confirmed !== true)
      throw new BadRequestException("Confirm message sending");
    const recipient = this.stringField(body?.recipient, "recipient", 256);
    const message = this.stringField(body?.message, "message", 4096);
    return this.apiRequest(
      this.telegram.sendMessage(session.sessionId, recipient, message)
    );
  }

  private async optionalSession(authorization?: string) {
    const token = this.bearer(authorization);
    return token ? this.sessions.resolve(token) : undefined;
  }

  private async requiredSession(authorization?: string) {
    const session = await this.optionalSession(authorization);
    if (!session)
      throw new UnauthorizedException("Telegram session token required");
    return session;
  }

  private bearer(authorization?: string) {
    if (authorization === undefined) return undefined;
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization.trim());
    if (!match) throw new UnauthorizedException("Invalid bearer token");
    return match[1];
  }

  private stringField(value: unknown, name: string, maxLength: number): string {
    if (
      typeof value !== "string" ||
      !value.trim() ||
      value.length > maxLength
    )
      throw new BadRequestException(`Invalid field ${name}`);
    return value.trim();
  }

  private chatIds(value: unknown, name: string) {
    if (!Array.isArray(value) || value.length > 200 || value.some(id => typeof id !== "string" || !id.trim())) {
      throw new BadRequestException(`${name} must contain up to 200 chat IDs`);
    }
    return [...new Set((value as string[]).map(id => id.trim()))];
  }

  private limit(value: string | undefined, fallback: number, max: number) {
    if (value === undefined) return fallback;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > max)
      throw new BadRequestException(`limit must be from 1 to ${max}`);
    return parsed;
  }

  private async authRequest<T>(request: Promise<T>): Promise<T> {
    try {
      return await request;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      const message = error instanceof Error ? error.message : "Telegram error";
      throw new BadRequestException(message);
    }
  }

  private async apiRequest<T>(request: Promise<T>): Promise<T> {
    try {
      return await request;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      const message = error instanceof Error ? error.message : "Telegram error";
      throw new BadGatewayException(message);
    }
  }
}
