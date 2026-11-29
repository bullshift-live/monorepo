import { Module } from "@nestjs/common";
import { WhisperRealtimeClient } from "./whisper-realtime.client";
import { WhisperService } from "./whisper.service";

@Module({
  providers: [WhisperService, WhisperRealtimeClient],
  exports: [WhisperService, WhisperRealtimeClient],
})
export class TranscriptionModule {}
