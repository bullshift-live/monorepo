import { Module } from "@nestjs/common";
import { AgentModule } from "../agent/agent.module";
import { TranscriptionModule } from "../transcription/transcription.module";
import { VoiceController } from "./voice.controller";
import { VoiceService } from "./voice.service";
import { OpenRouterModule } from "../llm/openrouter.module";

@Module({
  imports: [TranscriptionModule, AgentModule, OpenRouterModule],
  controllers: [VoiceController],
  providers: [VoiceService],
  exports: [VoiceService],
})
export class VoiceModule {}
