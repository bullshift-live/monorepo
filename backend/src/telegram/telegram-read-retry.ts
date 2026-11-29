import { HttpException } from "@nestjs/common";

/** Telegram's shared MTProto socket reports contention as 503 and FloodWait in seconds. */
export function telegramReadDelay(error: unknown, attempts = 0): number | undefined {
  const failure = error as { seconds?: unknown; code?: unknown; status?: unknown; statusCode?: unknown; response?: {status?: unknown} };
  const seconds = Number(failure?.seconds);
  const status = error instanceof HttpException ? error.getStatus() : Number(failure?.status ?? failure?.statusCode ?? failure?.response?.status ?? failure?.code);
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(2_147_483_647, Math.ceil(seconds));
  if (![429, 500, 502, 503, 504].includes(status) &&
      !["ETIMEDOUT","ECONNRESET","ECONNREFUSED","EAI_AGAIN"].includes(String(failure?.code))) return;
  return Math.min(300, 5 * 2 ** Math.min(6, attempts));
}
