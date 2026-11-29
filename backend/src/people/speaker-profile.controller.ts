import { BadRequestException, Controller, Delete, Get, Header, HttpCode, Param, Post, Req, UploadedFile, UseGuards, UseInterceptors } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { AuthGuard, ReadAccessGuard } from "../auth/auth.guard";
import type { PrincipalRequest } from "../auth/auth.types";
import { MAX_PROFILE_AUDIO_BYTES, SpeakerProfileService } from "./speaker-profile.service";

@Controller(["api/me/speaker-profile", "api/people/:id/speaker-profile"])
export class SpeakerProfileController {
  constructor(private readonly profiles: SpeakerProfileService) {}

  @UseGuards(ReadAccessGuard)
  @Get("reading-prompt")
  @Header("Cache-Control", "no-store")
  async readingPrompt(@Req() req: PrincipalRequest) {
    const { has_profile } = await this.profiles.status(req.auth.userId, null);
    return { has_profile, can_save_profile: req.auth.kind === "user", max_seconds: 60, min_seconds: 1, allow_early_stop: true,
      text: "Прочитайте вслух в обычном темпе. Сегодня утром я вышел из дома чуть раньше и решил пройтись пешком. На улице было тихо. У пекарни уже открыли дверь, а через дорогу кто-то ждал автобус. Я посмотрел на часы и понял, что успеваю выпить кофе. Пока я ждал заказ, мне позвонил знакомый и предложил встретиться завтра в одиннадцать. Мы обсудили, как удобнее добраться, и договорились уточнить место вечером. После разговора я убрал телефон и продолжил прогулку." };
  }

  @UseGuards(AuthGuard)
  @Get()
  @Header("Cache-Control", "no-store")
  status(@Req() req: PrincipalRequest, @Param("id") id?: string) {
    return this.profiles.status(req.auth.userId, id ?? null);
  }

  @UseGuards(AuthGuard)
  @Post()
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  @UseInterceptors(FileInterceptor("file", {
    limits: { fileSize: MAX_PROFILE_AUDIO_BYTES, files: 1, fields: 0, parts: 2 },
  }))
  upload(@Req() req: PrincipalRequest, @Param("id") id?: string, @UploadedFile() file?: Express.Multer.File) {
    if (!file) throw new BadRequestException("Multipart audio file is required.");
    return this.profiles.saveAudio(req.auth.userId, id ?? null, file.buffer);
  }

  @UseGuards(AuthGuard)
  @Delete()
  @Header("Cache-Control", "no-store")
  remove(@Req() req: PrincipalRequest, @Param("id") id?: string) {
    return this.profiles.remove(req.auth.userId, id ?? null);
  }
}
