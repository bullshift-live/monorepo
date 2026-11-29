import { OAuthReturnController } from "../common/oauth-return";
import { Global, Module } from "@nestjs/common";
import { DatabaseModule } from "../database/database.module";
import { RateLimitService } from "../common/rate-limit.service";
import { AuthController } from "./auth.controller";
import { AuthGuard, ReadAccessGuard } from "./auth.guard";
import { AuthService } from "./auth.service";
import { BrowserHandoffController } from "./browser-handoff.controller";
import { BrowserHandoffService } from "./browser-handoff.service";

@Global()
@Module({ imports: [DatabaseModule], controllers: [AuthController, BrowserHandoffController, OAuthReturnController], providers: [AuthService, AuthGuard, ReadAccessGuard, RateLimitService, BrowserHandoffService], exports: [AuthService, AuthGuard, ReadAccessGuard, RateLimitService] })
export class AuthModule {}
