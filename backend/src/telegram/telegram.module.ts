import { TelegramLiveConnections } from "./telegram-live-connections";
import { TelegramLiveInbox } from "./telegram-live-inbox";
import { NotificationReplyWorker } from "./notification-reply-worker";
import { GroupNotificationReplies } from "./group-notification-replies";
import { TelegramReadWorker } from "./telegram-read.worker";
import { TelegramReadQueue } from "./telegram-read-queue";
import { TelegramReplyService } from "./telegram-reply.service";
import { TelegramReplyController } from "./telegram-reply.controller";
import { GlassesNotificationsController } from "./glasses-notifications.controller";
import { TelegramChatActionWorker } from "./chat-action-worker";
import { TelegramPortraitAttachmentWorker } from "./portrait-attachment-worker";
import { TranscriptionModule } from "../transcription/transcription.module";
import { TelegramInvitationVoiceService } from "./telegram-invitation-voice.service";
import { TelegramPortraitWorker } from "./portrait-worker";
import { Module } from "@nestjs/common";
import { PersonalInvitationWorker } from "./personal-invitation.worker";
import { OpenRouterModule } from "../llm/openrouter.module";
import { TelegramInvitationClassifier } from "./telegram-invitation-classifier";
import { AgentModule } from "../agent/agent.module";
import { PeopleModule } from "../people/people.module";
import { SelectedEnrollmentWorker } from "./selected-enrollment.worker";
import { SelectedChatInvitationWorker } from "./selected-chat-invitation.worker";
import { TelegramContextWorker } from "./telegram-context-worker";
import { AccountTelegramController } from "./account-telegram.controller";
import { TelegramController } from "./telegram.controller";
import { TelegramVoiceController } from "./telegram-voice.controller";
import { TelegramMeetingController } from "./telegram-meeting.controller";
import { TelegramMeetingService } from "./telegram-meeting.service";
import { TelegramClientService } from "./telegram-client.service";
import { TelegramTools } from "./telegram-tools";
import { TelegramSessionStore } from "./telegram-session.store";
import { TelegramRealtimeHandler } from "./telegram-realtime.handler";

@Module({
  imports: [AgentModule, PeopleModule, OpenRouterModule, TranscriptionModule],
  controllers: [GlassesNotificationsController, TelegramReplyController, AccountTelegramController, TelegramController, TelegramVoiceController, TelegramMeetingController],
  providers: [
    TelegramLiveInbox,TelegramLiveConnections,
    GroupNotificationReplies,
    NotificationReplyWorker,
    TelegramReadWorker,
    { provide: TelegramReadQueue, useExisting: TelegramSessionStore },
    TelegramReplyService,
    TelegramPortraitWorker,
    TelegramChatActionWorker,
    TelegramPortraitAttachmentWorker,
    PersonalInvitationWorker,
    TelegramInvitationVoiceService,
    TelegramInvitationClassifier,
    TelegramContextWorker,
    SelectedChatInvitationWorker,
    SelectedEnrollmentWorker,
    TelegramSessionStore,
    TelegramMeetingService,
    TelegramClientService,
    TelegramTools,
    TelegramRealtimeHandler,
  ],
  exports: [
    TelegramInvitationVoiceService,
    TelegramInvitationClassifier,
    TelegramMeetingService,
    TelegramClientService,
    TelegramSessionStore,
    TelegramRealtimeHandler,
  ],
})
export class TelegramModule {}
