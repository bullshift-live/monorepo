import { AssistantEventListener } from "../assistant/assistant-event-listener";
import { Global, Module } from "@nestjs/common";
import { DatabaseService } from "./database.service";

@Global()
@Module({ providers: [DatabaseService, AssistantEventListener], exports: [DatabaseService, AssistantEventListener] })
export class DatabaseModule {}
