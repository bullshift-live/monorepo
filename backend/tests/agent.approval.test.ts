import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentService } from "../src/agent/agent.service";
import { ToolRegistry } from "../src/agent/tool-registry";
import { TurnResponder } from "../src/realtime/turn-responder";
import type { ClientEvent } from "../src/realtime/realtime.types";
import type { OpenRouterService } from "../src/llm/openrouter.service";

test("confirmation-required tools wait for client approval before execution", async () => {
  const registry = new ToolRegistry();
  let executed = false;
  registry.register({
    definition: {
      name: "send_message",
      description: "Send a Telegram message",
      parameters: { type: "object", properties: {} },
    },
    confirmation: "required",
    execute: async () => {
      executed = true;
      return { sent: true };
    },
  });
  const openRouter = {
    isConfigured: () => true,
    decide: async () => ({
      content: null,
      toolCalls: [
        {
          id: "call-1",
          type: "function" as const,
          function: { name: "send_message", arguments: "{}" },
        },
      ],
    }),
    complete: async function* () {
      yield { event: "token", data: { text: "OK" } };
      yield { event: "done", data: {} };
    },
  } as unknown as OpenRouterService;
  const agent = new AgentService(openRouter, registry);
  const voice = {
    answer: (prompt: string, options: any, signal: AbortSignal, context: any) =>
      agent.run(
        prompt,
        {
          model: options.model,
          systemPrompt: options.systemPrompt,
          conversation: options.conversation,
        },
        signal,
        context
      ),
  } as any;
  const responder = new TurnResponder(voice);
  const events: ClientEvent[] = [];
  let approvalArrived!: (event: ClientEvent) => void;
  const approval = new Promise<ClientEvent>((resolve) => {
    approvalArrived = resolve;
  });
  const session = responder.create([], "test", "", (event) => {
    events.push(event);
    if (event.type === "approval_required") approvalArrived(event);
  }, new AbortController().signal);

  session.enqueue("Send the message");
  const required = await approval;
  assert.equal(executed, false);
  session.approve(String(required.id), true);
  await session.idle();

  assert.equal(executed, true);
  assert.ok(events.some((event) => event.type === "tool_result"));
  assert.ok(events.some((event) => event.type === "assistant_token"));
});
