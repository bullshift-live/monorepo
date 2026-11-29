import { LiveAudioTest } from "./live-audio-test";
import { ReportHistoryService } from "./report-history.service";
import { ReportHistoryController } from "./report-history.controller";
import { KnowledgeModule } from "../knowledge/knowledge.module";
import { AppConfigService } from "../config/app-config.service";
import { ElevenLabsRealtime } from "../transcription/elevenlabs-realtime";
import { Module } from "@nestjs/common";
import { TranscriptionModule } from "../transcription/transcription.module";
import { OpenRouterModule } from "../llm/openrouter.module";
import { MeetingsModule } from "../meetings/meetings.module";
import { McpModule } from "../mcp/mcp.module";
import { SpeakerModule } from "./speaker.module";
import { AssistantService } from "./assistant.service";
import { AssistantSocket } from "./assistant.socket";
import { AssistantController, MeetingLiveController } from "./assistant.controller";
@Module({imports:[KnowledgeModule,TranscriptionModule,OpenRouterModule,MeetingsModule,McpModule,SpeakerModule],providers:[LiveAudioTest,ReportHistoryService,AssistantService,AssistantSocket,{
  provide:ElevenLabsRealtime, inject:[AppConfigService],
  useFactory:(config:AppConfigService) => new ElevenLabsRealtime(config.elevenLabsKey),
}],controllers:[ReportHistoryController,AssistantController,MeetingLiveController],exports:[AssistantSocket,AssistantService]})
export class AssistantModule{}
