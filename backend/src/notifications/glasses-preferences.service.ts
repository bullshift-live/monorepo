import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { record, stringField } from "../common/validation";
import { DatabaseService } from "../database/database.service";

export interface GlassesPreferences {
  enabled: boolean;
  telegramEnabled: boolean;
  telegramChatIds: string[] | null;
  gmailEnabled: boolean;
  gmailFilter: "primary" | "all" | "labels";
  gmailLabelIds: string[];
}

const defaults: GlassesPreferences = {
  enabled: true, telegramEnabled: true, telegramChatIds: null,
  gmailEnabled: true, gmailFilter: "primary", gmailLabelIds: [],
};

type Stored = GlassesPreferences & { telegramAlertsSince: number; gmailAlertsSince: number };
type Row = { value: Partial<Stored> };
function stored(row?: Row): Stored {
  return { ...defaults, telegramAlertsSince: 0, gmailAlertsSince: 0, ...row?.value };
}

export function publicPreferences(value: Stored): GlassesPreferences {
  const {telegramAlertsSince, gmailAlertsSince, ...settings} = value;
  return settings;
}

export function parsePreferences(input: unknown, device = false): Partial<GlassesPreferences> {
  const patch: Partial<GlassesPreferences> = {};
  const entries = Object.entries(record(input));
  if (!entries.length) throw new BadRequestException("Empty preferences update");
  for (const [key, value] of entries) {
    if (device && key !== "enabled") throw new ForbiddenException("Device can only toggle notifications");
    switch (key) {
      case "enabled": case "telegramEnabled": case "gmailEnabled":
        if (typeof value !== "boolean") throw new BadRequestException("Expected boolean for " + key);
        patch[key] = value;
        break;
      case "gmailFilter":
        if (value !== "primary" && value !== "all" && value !== "labels") throw new BadRequestException("Invalid Gmail filter");
        patch[key] = value;
        break;
      case "telegramChatIds": case "gmailLabelIds":
        if (key === "telegramChatIds" && value === null) { patch.telegramChatIds = null; break; }
        if (!Array.isArray(value) || value.length > 200) throw new BadRequestException("Invalid selection for " + key);
        patch[key] = [...new Set(value.map(id => stringField(id, key, 128)))].sort();
        break;
      default: throw new BadRequestException("Unknown preference " + key);
    }
  }
  return patch;
}

export function applyPreferences(current: Stored, patch: Partial<GlassesPreferences>, now: number): Stored {
  const next = {...current, ...patch};
  if (next.enabled !== current.enabled || next.telegramEnabled !== current.telegramEnabled ||
      JSON.stringify(next.telegramChatIds) !== JSON.stringify(current.telegramChatIds)) next.telegramAlertsSince = now;
  if (next.enabled !== current.enabled || next.gmailEnabled !== current.gmailEnabled || next.gmailFilter !== current.gmailFilter ||
      JSON.stringify(next.gmailLabelIds) !== JSON.stringify(current.gmailLabelIds)) next.gmailAlertsSince = now;
  return next;
}

export function telegramAlertEligible(prefs: Stored, chatId: string, sentAt: Date): boolean {
  return prefs.enabled && prefs.telegramEnabled && sentAt.getTime() >= prefs.telegramAlertsSince &&
    (prefs.telegramChatIds === null || prefs.telegramChatIds.includes(chatId));
}

@Injectable()
export class GlassesPreferencesService {
  constructor(private readonly db: DatabaseService) {}

  async get(userId: string): Promise<Stored> {
    const [row] = await this.db.$queryRaw<Row[]>`SELECT glasses_notification_preferences AS value
      FROM app_users WHERE id=${userId}::uuid`;
    return stored(row);
  }

  async update(userId: string, patch: Partial<GlassesPreferences>): Promise<GlassesPreferences> {
    return this.db.$transaction(async tx => {
      const [row] = await tx.$queryRaw<Row[]>`SELECT glasses_notification_preferences AS value
        FROM app_users WHERE id=${userId}::uuid FOR UPDATE`;
      if (!row) throw new NotFoundException("Account unavailable");
      if (patch.telegramChatIds?.length) {
        const grants = await tx.telegramSelectedChat.count({where: {
          session: {ownerId: userId, revokedAt: null, expiresAt: {gt:new Date()}},
          chatId: {in: patch.telegramChatIds},
        }});
        if (grants !== patch.telegramChatIds.length) throw new BadRequestException("Select only authorized Telegram chats");
      }
      const value = applyPreferences(stored(row), patch, Date.now());
      await tx.$executeRaw`UPDATE app_users SET glasses_notification_preferences=${JSON.stringify(value)}::jsonb
        WHERE id=${userId}::uuid`;
      return publicPreferences(value);
    });
  }
}
