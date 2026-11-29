import { Injectable } from "@nestjs/common";
import { wavFromPcm } from "../assistant/packet";
import { AppConfigService } from "../config/app-config.service";
import { NoSpeechRecognizedError, OpenRouterService } from "../llm/openrouter.service";
import { decodeSpeakerAudio, MAX_SAMPLE_SECONDS, SPEAKER_SAMPLE_RATE, SPEAKER_UPLOAD_BYTES } from "../people/audio-decode";
import { WhisperService } from "../transcription/whisper.service";

export const TELEGRAM_INVITATION_VOICE_MAX_SECONDS = MAX_SAMPLE_SECONDS;
export const TELEGRAM_INVITATION_VOICE_MAX_BYTES = SPEAKER_UPLOAD_BYTES;

@Injectable()
export class TelegramInvitationVoiceService {
  constructor(
    private readonly config: AppConfigService,
    private readonly router: OpenRouterService,
    private readonly whisper: WhisperService,
  ) {}

  async transcribe(audio: Buffer): Promise<string> {
    const pcm = await decodeSpeakerAudio(audio);
    const input = { buffer: wavFromPcm(pcm, SPEAKER_SAMPLE_RATE), mimeType: "audio/wav", fileName: "voice.wav" };
    const signal = AbortSignal.timeout(this.config.telegramInvitationVoiceTimeoutMs);
    try {
      const text = this.config.audioBackend === "openrouter"
        ? await this.router.transcribeAudio(input, signal)
        : await this.whisper.transcribe(input, signal);
      return text.trim();
    } catch (error) {
      if (error instanceof NoSpeechRecognizedError) return "";
      throw error;
    }
  }
}
