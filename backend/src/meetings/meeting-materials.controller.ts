import { Body, Controller, Delete, Get, Header, HttpCode, Param, Patch, Post, Req, UploadedFile, UseGuards, UseInterceptors } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { AuthGuard } from "../auth/auth.guard";
import type { PrincipalRequest } from "../auth/auth.types";
import { RateLimitService } from "../common/rate-limit.service";
import { MATERIAL_FILE_MAX_BYTES } from "./material-file";
import { MeetingMaterialsService } from "./meeting-materials.service";

@Controller("api/meetings/:meetingId/materials")
@UseGuards(AuthGuard)
export class MeetingMaterialsController {
  constructor(private readonly materials: MeetingMaterialsService, private readonly limits: RateLimitService) {}

  @Post()
  @Header("Cache-Control", "no-store")
  @HttpCode(202)
  @UseInterceptors(FileInterceptor("file", {
    limits: { files: 1, fileSize: MATERIAL_FILE_MAX_BYTES, fields: 3, fieldSize: 1024, parts: 5 },
  }))
  create(@Req() request: PrincipalRequest, @Param("meetingId") meetingId: string, @Body() body: unknown, @UploadedFile() file?: Express.Multer.File) {
    this.limits.check(`materials:create:${request.auth.userId}`, 20, 60_000);
    return this.materials.create(request.auth.userId, meetingId, body, file);
  }

  @Get()
  @Header("Cache-Control", "no-store")
  list(@Req() request: PrincipalRequest, @Param("meetingId") meetingId: string) {
    return this.materials.list(request.auth.userId, meetingId);
  }

  @Get(":id")
  @Header("Cache-Control", "no-store")
  get(@Req() request: PrincipalRequest, @Param("meetingId") meetingId: string, @Param("id") id: string) {
    return this.materials.get(request.auth.userId, meetingId, id);
  }

  @Patch(":id")
  @Header("Cache-Control", "no-store")
  updateNote(@Req() request: PrincipalRequest, @Param("meetingId") meetingId: string, @Param("id") id: string, @Body() body: unknown) {
    this.limits.check(`materials:change:${request.auth.userId}`, 20, 60_000);
    return this.materials.updateNote(request.auth.userId, meetingId, id, body);
  }

  @Post(":id/reindex")
  @HttpCode(202)
  @Header("Cache-Control", "no-store")
  reindex(@Req() request: PrincipalRequest, @Param("meetingId") meetingId: string, @Param("id") id: string) {
    this.limits.check(`materials:change:${request.auth.userId}`, 20, 60_000);
    return this.materials.reindex(request.auth.userId, meetingId, id);
  }

  @Delete(":id")
  @Header("Cache-Control", "no-store")
  remove(@Req() request: PrincipalRequest, @Param("meetingId") meetingId: string, @Param("id") id: string) {
    return this.materials.remove(request.auth.userId, meetingId, id);
  }
}
