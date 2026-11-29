import { cleanTranscript } from "./clean-transcript";
import { Injectable } from "@nestjs/common";
import { AppConfigService } from "../config/app-config.service";
import { TranscriptionUnavailableError, type AudioInput } from "./audio.types";

@Injectable()
export class WhisperService {
  constructor(private readonly config: AppConfigService) {}

  async transcribe(audio: AudioInput, signal: AbortSignal): Promise<string> {
    const form = new FormData();
    form.append(
      "file",
      new Blob([new Uint8Array(audio.buffer)], {
        type: audio.mimeType || "audio/webm",
      }),
      audio.fileName || "recording.webm"
    );
    if (audio.language) form.append("language", audio.language);
    form.append("model", this.config.whisperModel);

    let response: globalThis.Response;
    try {
      response = await fetch(
        `${this.config.whisperBaseUrl}/audio/transcriptions`,
        {
          method: "POST",
          body: form,
          signal: AbortSignal.any([
            signal,
            AbortSignal.timeout(this.config.requestTimeoutMs),
          ]),
        }
      );
    } catch (error) {
      if (signal.aborted) throw error;
      const message = error instanceof Error ? error.message : "network error";
      throw new TranscriptionUnavailableError(`Failed to reach local Whisper: ${message}`);
    }
    if (!response.ok) {
      if (response.status === 429 || response.status >= 500) {
        await response.body?.cancel().catch(() => {});
        throw new TranscriptionUnavailableError(`Whisper returned HTTP ${response.status}`);
      }
      const detail = (await response.text()).slice(0, 600);
      throw new Error(`Whisper returned ${response.status}: ${detail}`);
    }
    const result: unknown = await response.json();
    if (
      !result ||
      typeof result !== "object" ||
      !("text" in result) ||
      typeof result.text !== "string"
    )
      throw new Error("Local Whisper response is missing the text field");
    return cleanTranscript(result.text);
  }
}
