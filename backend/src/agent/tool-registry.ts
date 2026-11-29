import { Injectable } from "@nestjs/common";
import type { FunctionTool } from "../llm/chat.types";
import type { AgentContext, AgentTool } from "./agent.types";

@Injectable()
export class ToolRegistry {
  private readonly tools = new Map<string, AgentTool>();

  register(tool: AgentTool) {
    if (this.tools.has(tool.definition.name))
      throw new Error(`Tool ${tool.definition.name} is already registered`);
    this.tools.set(tool.definition.name, tool);
  }

  list(context: AgentContext = {}): AgentTool[] {
    return [...this.tools.values()].filter(
      (tool) => !tool.isAvailable || tool.isAvailable(context)
    );
  }

  get(name: string, context: AgentContext = {}): AgentTool | undefined {
    const tool = this.tools.get(name);
    return tool && (!tool.isAvailable || tool.isAvailable(context))
      ? tool
      : undefined;
  }

  definitions(context: AgentContext = {}): FunctionTool[] {
    return this.list(context).map(({ definition }) => ({
      type: "function",
      function: definition,
    }));
  }
}
