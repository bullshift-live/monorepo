import { Injectable, Optional, ServiceUnavailableException } from "@nestjs/common";
import type {
  ChatMessage,
  CompletionOptions,
  StreamEvent,
} from "../llm/chat.types";
import { AppConfigService } from "../config/app-config.service";
import type { AudioInput } from "../transcription/audio.types";
import { WhisperService } from "../transcription/whisper.service";
import { AgentService } from "../agent/agent.service";
import type { AgentContext } from "../agent/agent.types";
import { OpenRouterService } from "../llm/openrouter.service";

const DEFAULT_SYSTEM_PROMPT =
  "Отвечай на языке пользователя. Будь полезным и кратким.";

@Injectable()
export class VoiceService {
  constructor(
    private readonly whisper: WhisperService,
    private readonly agent: AgentService,
    private readonly config: AppConfigService,
    @Optional() private readonly audioModel?: OpenRouterService
  ) {}

  health() {
    return {
      status: "ok",
      openrouterConfigured: this.agent.isConfigured(),
      audioBackend: this.config.audioBackend,
      whisperEndpoint: this.config.audioBackend === "whisper" ? this.config.whisperBaseUrl : null,
      defaultModel: this.config.openRouterModel,
      transcriptionModel: this.config.audioBackend === "openrouter" ? this.config.openRouterSttModel : this.config.whisperModel,
    };
  }

  isConfigured() {
    return this.agent.isConfigured();
  }

  transcribe(audio: AudioInput, signal: AbortSignal): Promise<string> {
    return this.whisper.transcribe(audio, signal);
  }

  answer(
    prompt: string,
    options: Partial<CompletionOptions> = {},
    signal: AbortSignal,
    context: AgentContext = {}
  ): AsyncGenerator<StreamEvent> {
    if (!this.agent.isConfigured())
      throw new ServiceUnavailableException(
        "Set OPENROUTER_API_KEY in .env"
      );
    return this.agent.run(
      prompt,
      {
        model: options.model || this.config.openRouterModel,
        systemPrompt: options.systemPrompt || DEFAULT_SYSTEM_PROMPT,
        conversation: options.conversation || [],
      },
      signal,
      context
    );
  }

  async *respond(
    audio: AudioInput,
    options: Partial<CompletionOptions> = {},
    signal: AbortSignal
  ): AsyncGenerator<
    StreamEvent | { event: "transcript"; data: { text: string } }
  > {
    if (!this.agent.isConfigured())
      throw new ServiceUnavailableException(
        "Set OPENROUTER_API_KEY in .env"
      );
    if (this.config.audioBackend === "openrouter") {
      if (!this.audioModel) throw new ServiceUnavailableException("Audio model is unavailable");
      const transcript = await this.audioModel.transcribeAudio(audio, signal);
      yield { event: "transcript", data: { text: transcript } };
      yield* this.answer(transcript, options, signal);
      return;
    }
    const transcript = await this.transcribe(audio, signal);
    if (!transcript) {
      yield { event: "error", data: { message: "Whisper did not recognize speech" } };
      return;
    }
    yield { event: "transcript", data: { text: transcript } };
    yield* this.answer(transcript, options, signal);
  }
}
