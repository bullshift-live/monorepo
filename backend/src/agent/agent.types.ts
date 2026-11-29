import type { FunctionTool } from "../llm/chat.types";

export type AgentContext = {
  userId?: string;
  sessionId?: string;
  requestApproval?: (id: string, signal: AbortSignal) => Promise<boolean>;
};

export type AgentTool = {
  definition: FunctionTool["function"];
  confirmation: "automatic" | "required";
  isAvailable?: (context: AgentContext) => boolean;
  execute(
    args: unknown,
    context: AgentContext,
    signal: AbortSignal
  ): Promise<unknown>;
};

export type AgentToolCallEvent = {
  event: "tool_call";
  data: { id: string; name: string; arguments: unknown };
};

export type AgentToolResultEvent = {
  event: "tool_result";
  data: { id: string; name: string; result: unknown };
};

export type AgentApprovalEvent = {
  event: "approval_required";
  data: { id: string; name: string; arguments: unknown };
};
