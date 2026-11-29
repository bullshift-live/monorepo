import { Body, Controller, Get, Global, Header, Module, Patch, Req, UseGuards } from "@nestjs/common";
import { ReadAccessGuard } from "../auth/auth.guard";
import type { PrincipalRequest } from "../auth/auth.types";
import { GlassesPreferencesService, parsePreferences, publicPreferences } from "./glasses-preferences.service";

@Controller("api/glasses/notification-preferences")
@UseGuards(ReadAccessGuard)
class GlassesPreferencesController {
  constructor(private readonly preferences: GlassesPreferencesService) {}

  @Get() @Header("Cache-Control", "no-store")
  async get(@Req() req: PrincipalRequest) {
    return publicPreferences(await this.preferences.get(req.auth.userId));
  }

  @Patch() @Header("Cache-Control", "no-store")
  update(@Req() req: PrincipalRequest, @Body() body: unknown) {
    return this.preferences.update(req.auth.userId, parsePreferences(body, req.auth.kind === "device"));
  }
}

@Global()
@Module({controllers: [GlassesPreferencesController], providers: [GlassesPreferencesService], exports: [GlassesPreferencesService]})
export class GlassesPreferencesModule {}
