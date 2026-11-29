export function liveRequestError(event: { stage?: string; code?: string; message?: string }) {
  if (event.code === "stt_insufficient_credits" || event.code === "stt_temporarily_unavailable") {
    return "Speech recognition is unavailable. Try recording again later."
  }
  if (event.stage === "stt" || event.message?.startsWith("Failed to recognize speech.")) {
    return "This phrase could not be transcribed. Repeat it when recording."
  }
  if (event.message === "Failed to prepare the hint.") return "Could not prepare this hint. Request another hint."
  return "Could not process this part of the meeting."
}
