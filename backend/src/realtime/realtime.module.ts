import { Module } from "@nestjs/common";
import { AssistantModule } from "../assistant/assistant.module";
import { TranscriptionModule } from "../transcription/transcription.module";
import { TelegramModule } from "../telegram/telegram.module";
import { VoiceModule } from "../voice/voice.module";
import { RealtimeGateway } from "./realtime.gateway";
import { RealtimeSession } from "./realtime-session";
import { TurnResponder } from "./turn-responder";
import { DirectAudioSession } from "./direct-audio-session";

@Module({
  imports: [VoiceModule, TranscriptionModule, TelegramModule, AssistantModule],
  providers: [RealtimeGateway, RealtimeSession, TurnResponder, DirectAudioSession],
  exports: [RealtimeGateway],
})
export class RealtimeModule {}
