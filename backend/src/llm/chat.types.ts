export type ChatMessage = {
  role: "user" | "assistant";
  content: string;
};

export type CompletionOptions = {
  model: string;
  systemPrompt: string;
  conversation: ChatMessage[];
};

export type FunctionTool = {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
};

export type ToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

export type ToolDecision = {
  content: string | null;
  toolCalls: ToolCall[];
};

export type StreamEvent = {
  event: string;
  data: Record<string, unknown>;
};
