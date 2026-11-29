import { Module } from "@nestjs/common";
import { OpenRouterModule } from "../llm/openrouter.module";
import { AgentService } from "./agent.service";
import { ToolRegistry } from "./tool-registry";

@Module({
  imports: [OpenRouterModule],
  providers: [AgentService, ToolRegistry],
  exports: [AgentService, ToolRegistry],
})
export class AgentModule {}
