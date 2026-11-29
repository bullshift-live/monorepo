import { KnowledgeEmbeddingsService } from "./knowledge-embeddings.service";
import { MaterialEmbeddingsService } from "../meetings/material-embeddings.service";
import { OpenRouterModule } from "../llm/openrouter.module";
import { Module } from "@nestjs/common";
import { KnowledgeImportModule } from "./knowledge-import.module";
import { KnowledgeController } from "./knowledge.controller";
import { KnowledgeService } from "./knowledge.service";

@Module({
  imports: [KnowledgeImportModule, OpenRouterModule],
  controllers: [KnowledgeController],
  providers: [KnowledgeService, MaterialEmbeddingsService, KnowledgeEmbeddingsService],
  exports: [KnowledgeService, MaterialEmbeddingsService],
})
export class KnowledgeModule {}
