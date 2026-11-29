export type WhisperEvent =
  | { type: "ready" }
  | { type: "speech_started" }
  | { type: "speech_stopped" }
  | { type: "transcript_delta"; itemId?: string; text: string }
  | { type: "transcript_completed"; itemId?: string; text: string }
  | { type: "error"; message: string };
