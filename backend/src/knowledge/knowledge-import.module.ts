import { Module } from "@nestjs/common";
import { GoogleModule } from "../google/google.module";
import { McpModule } from "../mcp/mcp.module";
import { KnowledgeImportController } from "./knowledge-import.controller";
import { KnowledgeDocumentSlots, KnowledgeUploadInterceptor } from "./knowledge-upload.interceptor";
import { KnowledgeImportService } from "./knowledge-import.service";
import { KnowledgeGbrainService } from "./knowledge-gbrain.service";

@Module({
  imports: [GoogleModule, McpModule],
  controllers: [KnowledgeImportController],
  providers: [KnowledgeDocumentSlots, KnowledgeUploadInterceptor, KnowledgeImportService, KnowledgeGbrainService],
  exports: [KnowledgeGbrainService],
})
export class KnowledgeImportModule {}
