import { ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import { createHmac, timingSafeEqual } from "node:crypto";

export type TelegramMiniAppIdentity = { subject: string; name: string; username?: string; language?: "ru" | "en" };
const MAX_INIT_DATA_BYTES = 16 * 1024;
const MAX_AGE_SECONDS = 300;
const FUTURE_TOLERANCE_SECONDS = 30;

/** Bot-token HMAC signs every field except hash, including signature.
 * https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
 */
export function verifyTelegramInitData(initData: unknown, botToken: string, nowSeconds = Math.floor(Date.now() / 1000)): TelegramMiniAppIdentity {
  if (typeof botToken !== "string" || !botToken.trim()) throw new ServiceUnavailableException("Telegram sign-in is not configured");
  const invalid = () => new UnauthorizedException("Telegram sign-in data is invalid or stale");
  if (typeof initData !== "string" || !initData || Buffer.byteLength(initData, "utf8") > MAX_INIT_DATA_BYTES) throw invalid();
  const fields = new Map<string, string>();
  for (const part of initData.split("&")) {
    const separator = part.indexOf("=");
    if (separator < 1) throw invalid();
    let key: string; let value: string;
    try {
      key = decodeURIComponent(part.slice(0, separator).replace(/\+/g, " "));
      value = decodeURIComponent(part.slice(separator + 1).replace(/\+/g, " "));
    } catch { throw invalid(); }
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key) || fields.has(key)) throw invalid();
    fields.set(key, value);
  }
  const hash = fields.get("hash");
  if (!hash || !/^[0-9a-fA-F]{64}$/.test(hash)) throw invalid();
  fields.delete("hash");
  const dataCheckString = [...fields.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, value]) => `${key}=${value}`).join("\n");
  const secret = createHmac("sha256", "WebAppData").update(botToken.trim()).digest();
  const actual = createHmac("sha256", secret).update(dataCheckString).digest();
  if (!timingSafeEqual(actual, Buffer.from(hash, "hex"))) throw invalid();
  const authDateText = fields.get("auth_date"); const authDate = Number(authDateText);
  if (!authDateText || !/^\d+$/.test(authDateText) || !Number.isSafeInteger(authDate) || authDate <= 0 || nowSeconds - authDate > MAX_AGE_SECONDS || authDate - nowSeconds > FUTURE_TOLERANCE_SECONDS) throw invalid();
  let value: unknown;
  try { value = JSON.parse(fields.get("user") || ""); } catch { throw invalid(); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const user = value as Record<string, unknown>;
  if (typeof user.id !== "number" || !Number.isSafeInteger(user.id) || user.id <= 0 || typeof user.first_name !== "string" || !user.first_name.trim() || user.first_name.length > 256 ||
      (user.last_name !== undefined && (typeof user.last_name !== "string" || user.last_name.length > 256)) ||
      (user.username !== undefined && (typeof user.username !== "string" || !/^[a-zA-Z0-9_]{1,64}$/.test(user.username))) ||
      (user.language_code !== undefined && (typeof user.language_code !== "string" || user.language_code.length > 64))) throw invalid();
  const name = [user.first_name.trim(), (user.last_name as string | undefined)?.trim()].filter(Boolean).join(" ").slice(0, 120);
  const language = (user.language_code as string | undefined)?.toLowerCase().split("-")[0];
  return { subject: String(user.id), name, ...(user.username ? { username: user.username as string } : {}), ...(language === "ru" || language === "en" ? { language } : {}) };
}
