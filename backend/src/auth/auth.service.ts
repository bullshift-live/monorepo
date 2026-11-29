import { BadRequestException, ConflictException, Injectable, Logger, UnauthorizedException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { DatabaseService } from "../database/database.service";
import { record, stringField, uuidField } from "../common/validation";
import { observeStage } from "../common/metrics";
import { operationLogFields } from "../common/operation-context";
import { timeZoneField } from "../common/date-time";
import { verifyTelegramInitData } from "./telegram-init-data";
import { isSupportedLanguage } from "./assistant-language";
import type { Preferences, Principal, VerifiedIdentity } from "./auth.types";

type UserRow = { id: string; email: string | null; name: string; preferences: Prisma.JsonValue };
const defaultPreferences: Preferences = {
  language: "ru", hint_frequency: "rare",
  hint_types: ["fact_check", "question", "goal", "tactic", "progress"], retain_transcript: true,
};
const DEVICE_ACTIVITY_WRITE_INTERVAL_MS = 60_000;

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  private completePreferences(value: Prisma.JsonValue): Preferences {
    const { assistant_language, ...raw } =
      value && typeof value === "object" && !Array.isArray(value) ? value : {};
    const language = raw.language;
    const frequency = raw.hint_frequency;
    const hints = raw.hint_types;
    const validHints = Array.isArray(hints) && hints.every((hint): hint is string =>
      typeof hint === "string" && defaultPreferences.hint_types.includes(hint));
    const validFrequency = frequency === "rare" || frequency === "normal" || frequency === "on_demand";
    const validLanguage = isSupportedLanguage(language);
    if (!validLanguage || !validFrequency || !validHints || typeof raw.retain_transcript !== "boolean") {
      observeStage("account_preference_defaults", "ok");
      this.logger.debug({event:"account_preference_defaults", outcome:"ok", ...operationLogFields()});
    }
    return {
      ...raw,
      language: validLanguage ? language : defaultPreferences.language,
      ...(isSupportedLanguage(assistant_language) ? { assistant_language } : {}),
      hint_frequency: validFrequency ? frequency : defaultPreferences.hint_frequency,
      hint_types: validHints ? hints : [...defaultPreferences.hint_types],
      retain_transcript: typeof raw.retain_transcript === "boolean" ? raw.retain_transcript : defaultPreferences.retain_transcript,
    };
  }

  constructor(private readonly database: DatabaseService) {}

  async telegram(raw: unknown, linkUserId?: string) {
    const body = record(raw);
    const verified = verifyTelegramInitData(body.init_data, process.env.TELEGRAM_BOT_TOKEN?.trim() || "");
    return this.authenticateIdentity({ ...verified, provider: "telegram" }, linkUserId);
  }

  async authenticateIdentity(identity: VerifiedIdentity, linkUserId?: string) {
    const userId = await this.bindIdentity(identity, linkUserId);
    return this.issueSessionForUser(userId);
  }

  async linkIdentity(userId: string, identity: VerifiedIdentity) {
    await this.bindIdentity(identity, userId);
    return this.me(userId);
  }

  async linkIdentityInTransaction(tx: Prisma.TransactionClient, userId: string, identity: VerifiedIdentity) {
    await this.bindIdentity(identity, userId, tx);
  }

  private async bindIdentity(identity: VerifiedIdentity, linkUserId?: string, tx?: Prisma.TransactionClient): Promise<string> {
    if (!["telegram", "google"].includes(identity.provider)) throw new BadRequestException("Unknown provider");
    const provider = identity.provider;
    const subject = stringField(identity.subject, "subject", 256);
    const name = stringField(identity.name, "name", 120);
    const bind = async (tx: Prisma.TransactionClient) => {
      const match = await tx.authIdentity.findUnique({ where: { provider_subject: { provider, subject } } });
      if (match && linkUserId && match.userId !== linkUserId)
        throw new ConflictException("This provider account is already linked to another user");
      if (match) return match.userId;

      const userId = linkUserId || randomUUID();
      if (linkUserId) {
        if (!await tx.appUser.findUnique({ where: { id: linkUserId }, select: { id: true } }))
          throw new UnauthorizedException("Account not found");
        if (await tx.authIdentity.findUnique({ where: { userId_provider: { userId: linkUserId, provider } } }))
          throw new ConflictException("Another account of this provider is already linked to the user");
      } else {
        const preferences = { ...defaultPreferences, ...(identity.language ? { language: identity.language } : {}) };
        await tx.appUser.create({ data: { id: userId, email: identity.email || null, name, preferences } });
      }
      await tx.authIdentity.create({ data: { provider, subject, userId, email: identity.email || null, name } });
      if (identity.email) {
        const existing = await tx.appUser.findUnique({ where: { id: userId }, select: { email: true } });
        if (existing && existing.email === null) await tx.appUser.update({ where: { id: userId }, data: { email: identity.email } });
      }
      return userId;
    };
    if (tx) return bind(tx);
    try {
      return await this.database.$transaction(bind);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        const winner = await this.database.authIdentity.findUnique({ where: { provider_subject: { provider, subject } } });
        if (winner && (!linkUserId || winner.userId === linkUserId)) return winner.userId;
        throw new ConflictException("Provider account is already linked to a user");
      }
      throw error;
    }
  }

  async resolve(authorization: unknown, allowDevice = false, recordDeviceActivity = true): Promise<Principal> {
    if (typeof authorization !== "string") throw new UnauthorizedException("Account bearer token required");
    const match = /^Bearer ((usr|dev)_[A-Za-z0-9_-]{43})$/.exec(authorization);
    if (!match || (match[2] === "dev" && !allowDevice)) throw new UnauthorizedException("Invalid bearer token");
    const tokenHash = createHash("sha256").update(match[1]).digest("hex");
    if (match[2] === "dev") {
      const now = new Date();
      const active = { tokenHash, revokedAt: null, expiresAt: { gt: now } };
      const device = await this.database.device.findFirst({ where: active, select: { id: true, userId: true, lastSeenAt: true } });
      if (!device) throw new UnauthorizedException("Glasses session expired or revoked");

      const writeBefore = new Date(now.getTime() - DEVICE_ACTIVITY_WRITE_INTERVAL_MS);
      if (recordDeviceActivity && device.lastSeenAt <= writeBefore) {
        await this.database.device.updateMany({
          where: { ...active, lastSeenAt: { lte: writeBefore } }, data: { lastSeenAt: now },
        });
      }
      return { userId: device.userId, sessionId: device.id, deviceId: device.id, kind: "device" };
    }
    const session = await this.database.appSession.findFirst({ where: { tokenHash, expiresAt: { gt: new Date() } }, select: { id: true, userId: true } });
    if (!session) throw new UnauthorizedException("Session expired or revoked");
    return { userId: session.userId, sessionId: session.id, kind: "user" };
  }

  async logout(principal: Principal) {
    await this.database.appSession.deleteMany({ where: { id: principal.sessionId, userId: principal.userId } });
    return { status: "logged_out" };
  }

  async me(userId: string) {
    const user = await this.database.appUser.findUnique({ where: { id: userId }, include: { identities: { orderBy: { provider: "asc" } } } });
    if (!user) throw new UnauthorizedException();
    return { ...this.publicUser(user), identities: user.identities.map(({ provider, subject, email }) => ({ provider, subject, email })) };
  }

  async deleteAccount(userId: string) {
    await this.database.appUser.deleteMany({ where: { id: userId } });
  }

  async updatePreferences(userId: string, raw: unknown) {
    const body = record(raw);
    const allowed = ["language", "assistant_language", "hint_frequency", "hint_types", "retain_transcript", "time_zone", "default_meeting_source_ids"];
    if (!Object.keys(body).length || Object.keys(body).some((key) => !allowed.includes(key)))
      throw new BadRequestException("Unknown or missing settings");
    if (body.language !== undefined && !isSupportedLanguage(body.language)) throw new BadRequestException("language: ru or en");
    if (body.assistant_language !== undefined && body.assistant_language !== null && !isSupportedLanguage(body.assistant_language))
      throw new BadRequestException("assistant_language: ru, en or null");
    if (body.hint_frequency !== undefined && !["rare", "normal", "on_demand"].includes(body.hint_frequency as string)) throw new BadRequestException("hint_frequency: rare, normal or on_demand");
    if (body.hint_types !== undefined && (!Array.isArray(body.hint_types) || body.hint_types.length > 5 ||
      body.hint_types.some((type) => !["fact_check", "question", "goal", "tactic", "progress"].includes(type))))
      throw new BadRequestException("Invalid hint_types");
    if (body.retain_transcript !== undefined && typeof body.retain_transcript !== "boolean") throw new BadRequestException("retain_transcript must be a boolean");
    const changes = { ...body };
    if (changes.time_zone !== undefined && changes.time_zone !== null) changes.time_zone = timeZoneField(changes.time_zone);
    if (changes.default_meeting_source_ids !== undefined) {
      const ids = changes.default_meeting_source_ids;
      if (!Array.isArray(ids) || ids.length > 10) throw new BadRequestException("Choose up to ten default meeting sources");
      const selected = ids.map(id => uuidField(id, "connection_id").toLowerCase());
      const count = await this.database.mcpConnection.count({ where: { userId, status: "connected", id: { in: selected } } });
      if (count !== selected.length) throw new BadRequestException("Choose distinct connected sources belonging to your account");
      changes.default_meeting_source_ids = selected;
    }
    const [user] = await this.database.$queryRaw<{ preferences: Prisma.JsonValue }[]>`
      UPDATE app_users SET preferences = ${JSON.stringify(defaultPreferences)}::jsonb
        || (CASE WHEN jsonb_typeof(preferences)='object' THEN preferences ELSE '{}'::jsonb END) || ${JSON.stringify(changes)}::jsonb
      WHERE id = ${userId}::uuid RETURNING preferences`;
    if (!user) throw new UnauthorizedException();
    return this.completePreferences(user.preferences);
  }

  async issueSessionForUser(userId: string) {
    const token = `usr_${randomBytes(32).toString("base64url")}`;
    const session = await this.database.appSession.create({ data: { id: randomUUID(), userId, tokenHash: createHash("sha256").update(token).digest("hex") } });
    return { access_token: token, token_type: "Bearer", expires_at: session.expiresAt, user: await this.me(userId) };
  }

  private publicUser(user: UserRow) {
    return { id: user.id, email: user.email, name: user.name, preferences: this.completePreferences(user.preferences) };
  }
}
