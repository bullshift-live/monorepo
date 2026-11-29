import { Injectable } from "@nestjs/common";

function positiveInt(name: string, fallback: number, maximum = Number.MAX_SAFE_INTEGER, minimum = 1): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1)
    throw new Error(`${name} must be a positive integer`);
  if (value > maximum) throw new Error(`${name} must be at most ${maximum}`);
  if (value < minimum) throw new Error(`${name} must be at least ${minimum}`);
  return value;
}

function baseUrl(name: string, fallback: string): string {
  const value = (process.env[name]?.trim() || fallback).replace(/\/$/, "");
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) throw new Error();
  } catch {
    throw new Error(`${name} must be an HTTP or HTTPS URL`);
  }
  return value;
}

export const MAX_AUDIO_BYTES = positiveInt("MAX_AUDIO_MB", 25) * 1024 * 1024;

@Injectable()
export class AppConfigService {
  readonly host = process.env.HOST?.trim() || "0.0.0.0";
  readonly port = positiveInt("PORT", 8000);
  readonly corsOrigins = (
    process.env.CORS_ORIGINS ||
    "http://localhost:5173,http://127.0.0.1:5173"
  )
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  // Development WebView origins are API clients, not OAuth return destinations.
  readonly apiCorsOrigins = process.env.NODE_ENV === "development"
    ? [...this.corsOrigins, ...(process.env.EVEN_HUB_DEV_ORIGINS || "").split(",").map(item => item.trim()).filter(item => {
      try {
        const url = new URL(item);
        return ["http:", "https:"].includes(url.protocol) && url.origin === item;
      } catch { return false; }
    })]
    : this.corsOrigins;
  private readonly allowAllApiOrigins = process.env.CORS_ALLOW_ALL_ORIGINS === "true";
  httpCorsOrigin(requestPath: string): true | string[] {
    const path = requestPath.toLowerCase().replace(/\/+$/, "");
    // Browser-bound OAuth uses ambient cookies, including on its return and result routes.
    const cookieFlow = path.startsWith("/api/auth/google/") || path.startsWith("/api/auth/oauth/")
      || path.startsWith("/api/integrations/google-calendar/connect") || path.endsWith("/oauth/callback");
    return this.allowAllApiOrigins && path.startsWith("/api/") && !cookieFlow ? true : this.apiCorsOrigins;
  }

  readonly maxAudioBytes = MAX_AUDIO_BYTES;
  readonly audioBackend = this.audioMode();
  readonly elevenLabsKey = process.env.ELEVENLABS_API_KEY?.trim() || "";
  readonly liveElevenLabsStt = process.env.LIVE_ELEVENLABS_STT_ENABLED === "true";
  readonly liveElevenLabsSpeakerRecheck = process.env.LIVE_ELEVENLABS_SPEAKER_RECHECK_ENABLED === "true";
  readonly voiceDiagnosticsEnabled = process.env.VOICE_DIAGNOSTICS_ENABLED === "true";

  readonly openRouterKey = process.env.OPENROUTER_API_KEY?.trim() || "";
  readonly openRouterRps = positiveInt("OPENROUTER_RPS", 100, 1000);
  readonly openRouter429BackoffMs = positiveInt("OPENROUTER_429_BACKOFF_MS", 1000, 2_147_483_647);
  readonly openRouterBaseUrl = baseUrl(
    "OPENROUTER_BASE_URL",
    "https://openrouter.ai/api/v1"
  );
  readonly openRouterModel =
    process.env.OPENROUTER_MODEL?.trim() || "openai/gpt-4o-mini";
  readonly openRouterSttModel =
    process.env.OPENROUTER_STT_MODEL?.trim() || "openai/whisper-1";
  readonly telegramInvitationMode = this.invitationMode();
  readonly telegramInvitationModel = process.env.TELEGRAM_INVITATION_MODEL?.trim() || "google/gemini-2.5-flash-lite";
  readonly telegramInvitationVoiceTimeoutMs = positiveInt("TELEGRAM_INVITATION_VOICE_TIMEOUT_MS", 15000, 60000);
  readonly telegramInvitationContextMessages = positiveInt("TELEGRAM_INVITATION_CONTEXT_MESSAGES", 8, 24);
  readonly telegramInvitationContextMinutes = positiveInt("TELEGRAM_INVITATION_CONTEXT_MINUTES", 30, 1440);
  readonly telegramInvitationTimeoutMs = positiveInt("TELEGRAM_INVITATION_TIMEOUT_MS", 4000, 15000);
  readonly telegramContextPollMs = positiveInt("TELEGRAM_CONTEXT_POLL_MS", 5000, 600000, 100);
  readonly telegramContextHeadMs = positiveInt("TELEGRAM_CONTEXT_HEAD_MS", 10000, 86400000, 1000);
  readonly telegramContextRefreshMs = positiveInt("TELEGRAM_CONTEXT_REFRESH_MS", 300000, 86400000, 1000);
  readonly telegramContextPageSize = positiveInt("TELEGRAM_CONTEXT_PAGE_SIZE", 100, 100);
  readonly telegramContextLeaseMs = positiveInt("TELEGRAM_CONTEXT_LEASE_MS", 120000, 900000, 1000);
  readonly telegramEnrollmentRescanMs = positiveInt("TELEGRAM_ENROLLMENT_RESCAN_MS", 86400000, 604800000, 1000);
  readonly telegramContextConcurrency = positiveInt("TELEGRAM_CONTEXT_CONCURRENCY", 2, 100);
  readonly contextRefreshSeconds = positiveInt("CONTEXT_REFRESH_SECONDS", 300, 86400, 5);
  readonly assistantWorkerConcurrency = positiveInt("ASSISTANT_WORKER_CONCURRENCY", 4, 64);
  readonly assistantRequestLeaseMs = positiveInt("ASSISTANT_REQUEST_LEASE_MS", 15000, 300000, 1500);
  readonly speakerEncoderWorkers = positiveInt("SPEAKER_ENCODER_WORKERS", 1, 8);
  readonly speakerEncoderQueueSize = positiveInt("SPEAKER_ENCODER_QUEUE_SIZE", 16, 256, 2);
  readonly assistantHandshakePeerLimit = positiveInt("ASSISTANT_HANDSHAKE_PEER_LIMIT", 6000);
  readonly assistantEventPollMs = positiveInt("ASSISTANT_EVENT_POLL_MS", 30000, 30000, 100);
  readonly autoPreparationEnabled = (process.env.AUTO_PREPARATION_ENABLED ?? "true") === "true";
  readonly autoPreparationLookaheadMinutes = positiveInt("AUTO_PREPARATION_LOOKAHEAD_MINUTES", 30, 1440);
  readonly autoPreparationScanSeconds = positiveInt("AUTO_PREPARATION_SCAN_SECONDS", 60, 3600, 5);
  readonly meetingSuggestionsPollMs = positiveInt("MEETING_SUGGESTIONS_POLL_MS", 30000, 30000, 500);
  readonly telegramSuggestionHistoryTimeoutMs = positiveInt("TELEGRAM_SUGGESTION_HISTORY_TIMEOUT_MS", 6000, 30000);

  readonly whisperBaseUrl = baseUrl(
    "WHISPER_BASE_URL",
    "http://127.0.0.1:8001/v1"
  );
  readonly whisperModel =
    process.env.WHISPER_MODEL_ID?.trim() ||
    "Systran/faster-whisper-small";
  readonly requestTimeoutMs = positiveInt("UPSTREAM_TIMEOUT_MS", 180_000);
  readonly whisperHandshakeTimeoutMs = positiveInt(
    "WHISPER_HANDSHAKE_TIMEOUT_MS",
    120_000
  );

  private audioMode(): "openrouter" | "whisper" {
    const value = process.env.AUDIO_BACKEND?.trim() || "whisper";
    if (value !== "openrouter" && value !== "whisper")
      throw new Error("AUDIO_BACKEND must be openrouter or whisper");
    return value;
  }

  private invitationMode(): "rules" | "llm" {
    const value = process.env.TELEGRAM_INVITATION_MODE?.trim() || "llm";
    if (value !== "rules" && value !== "llm") throw new Error("TELEGRAM_INVITATION_MODE must be rules or llm");
    return value;
  }
}
