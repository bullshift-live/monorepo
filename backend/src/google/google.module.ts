import { TelegramInvitationClassifier } from "../telegram/telegram-invitation-classifier";
import { GmailMeetingSuggestions } from "./gmail-meeting-suggestions";
import { GmailKnowledgeWorker } from "./gmail-knowledge.worker";
import { OpenRouterModule } from "../llm/openrouter.module";
import { GmailController, GmailLabelsController } from "./gmail.controller";
import { GmailApi } from "./gmail-api.service";
import { GmailSync } from "./gmail-sync.service";
import { GmailReader } from "./gmail-reader.service";
import { CalendarLiveWorker } from "./calendar-live.worker";
import { Module } from "@nestjs/common";
import { GoogleCalendarPublishController } from "./google-calendar-publish.controller";
import { GoogleCalendarPublishService } from "./google-calendar-publish.service";
import { GoogleCalendarService } from "./google-calendar.service";
import { GoogleController } from "./google.controller";
import { GoogleOAuthService } from "./google-oauth.service";
import { GoogleProviderService } from "./google-provider.service";
import { GoogleDriveController } from "./google-drive.controller";
import { GoogleDriveService } from "./google-drive.service";

@Module({
  imports:[OpenRouterModule],
  controllers: [GmailController, GmailLabelsController, GoogleController, GoogleCalendarPublishController, GoogleDriveController],
  providers: [TelegramInvitationClassifier, GmailMeetingSuggestions, GmailKnowledgeWorker, GmailApi, GmailSync, GmailReader, CalendarLiveWorker, GoogleOAuthService, GoogleProviderService, GoogleCalendarService, GoogleCalendarPublishService, GoogleDriveService],
  exports: [GoogleOAuthService, GoogleCalendarService, GoogleDriveService],
})
export class GoogleModule {}
