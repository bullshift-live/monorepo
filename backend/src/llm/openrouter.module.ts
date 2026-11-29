import { Module } from "@nestjs/common";
import { OpenRouterService } from "./openrouter.service";
import { OpenRouterTransport } from "./openrouter-transport";

@Module({ providers: [OpenRouterTransport, OpenRouterService], exports: [OpenRouterTransport, OpenRouterService] })
export class OpenRouterModule {}
