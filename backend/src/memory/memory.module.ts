import { Module } from "@nestjs/common";
import { KnowledgeImportModule } from "../knowledge/knowledge-import.module";
import { KnowledgeModule } from "../knowledge/knowledge.module";
import { OpenRouterModule } from "../llm/openrouter.module";
import { MemoryAnswerService } from "./memory-answer.service";
import { MemoryChatService } from "./memory-chat.service";
import { MemoryGbrainSources } from "./memory-gbrain-sources";
import { MemoryLocalSources } from "./memory-local-sources";
import { MemoryStore } from "./memory-store";
import { MemoryController } from "./memory.controller";

@Module({
  imports: [KnowledgeModule, KnowledgeImportModule, OpenRouterModule],
  providers: [MemoryAnswerService, MemoryStore, MemoryLocalSources, MemoryGbrainSources, MemoryChatService],
  controllers: [MemoryController],
})
export class MemoryModule {}
