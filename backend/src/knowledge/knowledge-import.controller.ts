import { Body, Controller, Get, Header, HttpCode, Post, Query, Req, UploadedFile, UseGuards, UseInterceptors } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { AuthGuard } from "../auth/auth.guard";
import type { PrincipalRequest } from "../auth/auth.types";
import { RateLimitService } from "../common/rate-limit.service";
import { browserFilename, KNOWLEDGE_BYTES } from "./knowledge-file";
import { KnowledgeGbrainService } from "./knowledge-gbrain.service";
import { KnowledgeDocumentSlots, KnowledgeUploadInterceptor } from "./knowledge-upload.interceptor";
import { KnowledgeImportService } from "./knowledge-import.service";

@Controller("api/knowledge")
@UseGuards(AuthGuard)
export class KnowledgeImportController {
  constructor(private readonly imports: KnowledgeImportService, private readonly gbrain: KnowledgeGbrainService,
    private readonly limits: RateLimitService, private readonly slots: KnowledgeDocumentSlots) {}

  @Post("upload")
  @Header("Cache-Control", "no-store")
  @UseInterceptors(KnowledgeUploadInterceptor, FileInterceptor("file", { limits: { fileSize: KNOWLEDGE_BYTES + 1, files: 1, fields: 0, parts: 2 } }))
  upload(@Req() req: PrincipalRequest, @UploadedFile() file?: Express.Multer.File) {
    return this.imports.document(req.auth.userId, file && { ...file, originalname: browserFilename(file.originalname) });
  }

  @Post("drive")
  @Header("Cache-Control", "no-store")
  async drive(@Req() req: PrincipalRequest, @Body() input: unknown) {
    this.limits.check(`drive-import:${req.auth.userId}`, 15, 60_000);
    const release = this.slots.acquire(req.auth.userId);
    try { return await this.imports.drive(req.auth.userId, input); }
    finally { release(); }
  }

  @Get("gbrain/search")
  @Header("Cache-Control", "no-store")
  search(@Req() req: PrincipalRequest, @Query("connection_id") connection: unknown, @Query("q") query: unknown) {
    this.limits.check(`knowledge-search:${req.auth.userId}`, 45, 60_000);
    return this.gbrain.search(req.auth.userId, connection, query);
  }

  @Post("gbrain")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  page(@Req() req: PrincipalRequest, @Body() input: unknown) {
    this.limits.check(`knowledge-import:${req.auth.userId}`, 15, 60_000);
    return this.imports.importPage(req.auth.userId, input);
  }
}
