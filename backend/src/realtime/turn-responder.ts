import { Injectable } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { operationLogFields, runWithOperation } from "../common/operation-context";
import type { ChatMessage } from "../llm/chat.types";
import { VoiceService } from "../voice/voice.service";
import type { ClientEvent } from "./realtime.types";

@Injectable()
export class TurnResponder {
  constructor(private readonly voice: VoiceService) {}

  create(
    initialHistory: ChatMessage[],
    model: string,
    systemPrompt: string,
    send: (event: ClientEvent) => void,
    signal: AbortSignal,
    sessionId?: string
  ) {
    const history = initialHistory.slice();
    const approvals = new Map<string, (approved: boolean) => void>();
    let queue = Promise.resolve();
    const logOpenRouterError = () => console.warn(JSON.stringify({
      context: "TurnResponder",
      event: "openrouter_error",
      ...operationLogFields(),
    }));

    return {
      enqueue: (text: string) => {
        const transcript = text.trim();
        if (!transcript || signal.aborted) return;

        queue = runWithOperation({ operationId: randomUUID(), live: true }, () => queue.then(async () => {
          if (signal.aborted) return;
          const priorMessages = history.slice();
          history.push({ role: "user", content: transcript });
          send({ type: "assistant_started" });

          let answer = "";
          try {
            for await (const event of this.voice.answer(
              transcript,
              { model, systemPrompt, conversation: priorMessages },
              signal,
              {
                sessionId,
                requestApproval: (id, approvalSignal) =>
                  new Promise<boolean>((resolve) => {
                    if (approvalSignal.aborted) {
                      resolve(false);
                      return;
                    }
                    const finish = (approved: boolean) => {
                      approvals.delete(id);
                      approvalSignal.removeEventListener("abort", onAbort);
                      resolve(approved);
                    };
                    const onAbort = () => finish(false);
                    approvals.set(id, finish);
                    approvalSignal.addEventListener("abort", onAbort, {
                      once: true,
                    });
                  }),
              }
            )) {
              if (
                event.event === "token" &&
                typeof event.data.text === "string"
              ) {
                answer += event.data.text;
                send({ type: "assistant_token", text: event.data.text });
              } else if (event.event === "done") {
                if (answer)
                  history.push({ role: "assistant", content: answer });
                send({ type: "assistant_done" });
              } else if (event.event === "error") {
                logOpenRouterError();
                send({ type: "error", message: event.data.message });
              } else if (event.event === "tool_call") {
                send({ type: "tool_call", ...event.data });
              } else if (event.event === "tool_result") {
                send({ type: "tool_result", ...event.data });
              } else if (event.event === "approval_required") {
                send({ type: "approval_required", ...event.data });
              }
            }
          } catch (error) {
            const message =
              error instanceof Error
                ? error.message
                : "OpenRouter request error";
            logOpenRouterError();
            send({ type: "error", message });
          }
        }));
      },
      idle: () => queue,
      approve: (id: string, approved: boolean) => {
        approvals.get(id)?.(approved);
      },
    };
  }
}
