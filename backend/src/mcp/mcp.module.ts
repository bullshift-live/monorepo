import { Module } from "@nestjs/common";
import { McpController, MeetingMcpSourcesController } from "./mcp.controller";
import { MeetingMcpContextService } from "./meeting-mcp-context.service";
import { McpService } from "./mcp.service";

@Module({ controllers: [McpController, MeetingMcpSourcesController], providers: [McpService, MeetingMcpContextService], exports: [MeetingMcpContextService, McpService] })
export class McpModule {}
