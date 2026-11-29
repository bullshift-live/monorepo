import { Counter, Histogram, Registry } from "prom-client";

export type Stage = "elevenlabs_realtime" | "elevenlabs_batch" | "elevenlabs_speaker_recheck"
  | "short_context_resolution" | "telegram_credential_read" | "meeting_guest_reference" | "telegram_group_voice_enrollment" | "scribe_reference" | "live_audio_test_write" | "live_speaker_match" | "short_owner_resolution" | "owner_voice_profile_save" | "telegram_notification_generation" | "telegram_group_notification" | "telegram_voice_transcription" | "account_preference_defaults" | "transcript_annotation" | "voice_calibration" | "telegram_voice_enrollment" | "telegram_api_admission" | "telegram_integration_read" | "transcription" | "telegram_notification_options" | "telegram_notification_reply"
  | "briefing_generation" | "meeting_hint_generation" | "meeting_report_generation" | "meeting_follow_up_generation";
export type StageOutcome = "ok" | "retry" | "skipped" | "error" | "timeout";

// Register only this service's instruments. A future exporter can scrape this registry.
export const backendRegistry = new Registry();
const attempts = new Counter({
  name: "voice_backend_stage_attempts_total",
  help: "Completed backend stage attempts by outcome",
  labelNames: ["stage", "outcome"] as const,
  registers: [backendRegistry],
});
const duration = new Histogram({
  name: "voice_backend_stage_duration_seconds",
  help: "Elapsed time per backend stage attempt",
  labelNames: ["stage"] as const,
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 120, 300, 600],
  registers: [backendRegistry],
});

export function observeStage(stage: Stage, outcome: StageOutcome, elapsedMs?: number) {
  attempts.inc({stage, outcome});
  if (elapsedMs !== undefined && Number.isFinite(elapsedMs)) duration.observe({stage}, Math.max(0, elapsedMs) / 1000);
}
