import { WorkspaceEventsController } from "./workspace/workspace-events.controller";
import { NotionModule } from "./notion/notion.module";
import { GlassesPreferencesModule } from "./notifications/glasses-preferences.module";
import { Module } from "@nestjs/common";
import { AppConfigModule } from "./config/app-config.module";
import { RealtimeModule } from "./realtime/realtime.module";
import { VoiceModule } from "./voice/voice.module";
import { AuthModule } from "./auth/auth.module";
import { DevicesModule } from "./devices/devices.module";
import { MeetingsModule } from "./meetings/meetings.module";
import { TelegramModule } from "./telegram/telegram.module";
import { GoogleModule } from "./google/google.module";
import { McpModule } from "./mcp/mcp.module";

import { MemoryModule } from "./memory/memory.module";

@Module({ controllers: [WorkspaceEventsController], imports: [NotionModule, GlassesPreferencesModule, MemoryModule, AppConfigModule, AuthModule, GoogleModule, McpModule, DevicesModule, MeetingsModule, VoiceModule, RealtimeModule, TelegramModule] })
export class AppModule {}
