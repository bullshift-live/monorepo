import type { TelegramApiQueue } from "./telegram-api-queue";
import { ServiceUnavailableException } from "@nestjs/common";
import { TELEGRAM_INVITATION_VOICE_MAX_BYTES, TELEGRAM_INVITATION_VOICE_MAX_SECONDS } from "./telegram-invitation-voice.service";

export function businessVoiceFileId(voice: Record<string, unknown>): string | undefined {
  if (typeof voice.file_id !== "string" || !voice.file_id || voice.file_id.length > 512 ||
      typeof voice.duration !== "number" || !Number.isSafeInteger(voice.duration) ||
      voice.duration < 0 || voice.duration > TELEGRAM_INVITATION_VOICE_MAX_SECONDS) return;
  if (voice.file_size !== undefined && (typeof voice.file_size !== "number" || !Number.isSafeInteger(voice.file_size) ||
      voice.file_size < 1 || voice.file_size > TELEGRAM_INVITATION_VOICE_MAX_BYTES)) return;
  return voice.file_id;
}

// Undefined means Telegram no longer has this file or it is too large. Network failures are retryable.
export async function downloadBusinessVoice(fileId: string, queue: TelegramApiQueue): Promise<Buffer | undefined> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new ServiceUnavailableException("Telegram bot token unavailable");

  const file = await queue.run(() => fetch(`https://api.telegram.org/bot${token}/getFile`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ file_id: fileId }), redirect: "error", signal: AbortSignal.timeout(10_000),
  }));
  if (file.status === 400 || file.status === 404) return;
  if (!file.ok) throw new Error("Telegram getFile unavailable");
  const payload = await file.json();
  const path = payload?.result?.file_path;
  if (payload?.ok !== true || typeof path !== "string" || !/^[\w/-]+\.[\w]+$/.test(path)) throw new Error("Invalid Telegram file metadata");
  if (payload.result.file_size > TELEGRAM_INVITATION_VOICE_MAX_BYTES) return;
  const data = await queue.run(() => fetch(`https://api.telegram.org/file/bot${token}/${path}`, { redirect: "error", signal: AbortSignal.timeout(10_000) }));
  if (data.status === 404) return;
  if (!data.ok || !data.body) throw new Error("Telegram file unavailable");
  const reader = data.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return size ? Buffer.concat(chunks, size) : undefined;
      size += value.length;
      if (size > TELEGRAM_INVITATION_VOICE_MAX_BYTES) {
        await reader.cancel();
        return;
      }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
}
