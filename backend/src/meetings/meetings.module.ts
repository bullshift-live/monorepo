import { AutomaticPreparationWorker } from "./automatic-preparation.worker";
import { AutoPreparationSources } from "./auto-preparation-sources";
import { CalendarPreparationController } from "./calendar-preparation.controller";
import { TelegramModule } from "../telegram/telegram.module";
import { MeetingSuggestionsStreamController } from "./meeting-suggestions-stream.controller";
import { BusinessWebhookController, MeetingSuggestionsController } from "./meeting-suggestions.controller";
import { MeetingSuggestionsService } from "./meeting-suggestions.service";
import { BusinessWebhookService } from "../telegram/business-webhook";
import { KnowledgeModule } from "../knowledge/knowledge.module";
import { Module } from "@nestjs/common";
import { GoogleModule } from "../google/google.module";
import { NextMeetingService } from "./next-meeting.service";
import { McpModule } from "../mcp/mcp.module";
import { OpenRouterModule } from "../llm/openrouter.module";
import { MeetingReportService } from "./meeting-report.service";
import { MeetingBriefingService } from "./meeting-briefing.service";
import { PersonMemoryService } from "./person-memory.service";
import { PeopleModule } from "../people/people.module";
import { MeetingMaterialsController } from "./meeting-materials.controller";
import { MaterialIndexService } from "./material-index.service";
import { MeetingMaterialsService } from "./meeting-materials.service";
import { MeetingsController } from "./meetings.controller";
import { MeetingsService } from "./meetings.service";

@Module({ imports: [KnowledgeModule, TelegramModule, PeopleModule, GoogleModule, McpModule, OpenRouterModule], controllers: [CalendarPreparationController, MeetingSuggestionsStreamController, BusinessWebhookController, MeetingSuggestionsController, MeetingsController, MeetingMaterialsController], providers: [AutomaticPreparationWorker, AutoPreparationSources, BusinessWebhookService, MeetingSuggestionsService, MeetingsService, NextMeetingService, MeetingBriefingService, MeetingReportService, MeetingMaterialsService, MaterialIndexService, PersonMemoryService], exports: [MeetingsService, MaterialIndexService, PersonMemoryService] })
export class MeetingsModule {}
