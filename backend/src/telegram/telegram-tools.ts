import { Injectable, OnModuleInit } from "@nestjs/common";
import type { AgentContext, AgentTool } from "../agent/agent.types";
import { ToolRegistry } from "../agent/tool-registry";
import { TelegramSessionStore } from "./telegram-session.store";
import { TelegramClientService } from "./telegram-client.service";

@Injectable()
export class TelegramTools implements OnModuleInit {
  constructor(
    private readonly telegram: TelegramClientService,
    private readonly sessions: TelegramSessionStore,
    private readonly registry: ToolRegistry
  ) {}

  onModuleInit() {
    this.registry.register(this.searchChatsTool());
    this.registry.register(this.recentMessagesTool());
    this.registry.register(this.sendMessageTool());
  }

  private searchChatsTool(): AgentTool {
    return {
      definition: {
        name: "telegram_search_chats",
        description: "Найти чаты, группы, каналы или контакты Telegram по имени или username.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Имя, название чата или username для поиска" },
          },
          required: ["query"],
          additionalProperties: false,
        },
      },
      confirmation: "automatic",
      isAvailable: (context) => Boolean(context.sessionId),
      execute: async (raw, context, signal) => {
        this.assertNotAborted(signal);
        const args = this.record(raw);
        return this.telegram.search(
          this.sessionId(context),
          this.string(args.query, "query")
        );
      },
    };
  }

  private recentMessagesTool(): AgentTool {
    return {
      definition: {
        name: "telegram_get_recent_messages",
        description: "Получить последние сообщения из одного или нескольких Telegram чатов для ответа или саммари.",
        parameters: {
          type: "object",
          properties: {
            chat_names: {
              type: "array",
              items: { type: "string" },
              minItems: 1,
              maxItems: 10,
              description: "Точные названия чатов, username или ID из списка/поиска",
            },
            limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
          },
          required: ["chat_names"],
          additionalProperties: false,
        },
      },
      confirmation: "automatic",
      isAvailable: (context) => Boolean(context.sessionId),
      execute: async (raw, context, signal) => {
        this.assertNotAborted(signal);
        const args = this.record(raw);
        if (!Array.isArray(args.chat_names) || args.chat_names.some((item) => typeof item !== "string"))
          throw new Error("chat_names must be an array of strings");
        const limit = args.limit === undefined ? 20 : this.number(args.limit, "limit");
        return this.telegram.getRecentMessages(
          this.sessionId(context),
          args.chat_names as string[],
          limit,
          await this.sessions.getSelectedChatIds(this.sessionId(context))
        );
      },
    };
  }

  private sendMessageTool(): AgentTool {
    return {
      definition: {
        name: "telegram_send_message",
        description: "Отправить текстовое сообщение в Telegram выбранному контакту или чату. Перед отправкой всегда запросить подтверждение пользователя.",
        parameters: {
          type: "object",
          properties: {
            recipient: { type: "string", description: "Username, ID или точное имя Telegram адресата" },
            message: { type: "string", description: "Текст сообщения для отправки, до 4096 символов" },
          },
          required: ["recipient", "message"],
          additionalProperties: false,
        },
      },
      confirmation: "required",
      isAvailable: (context) => Boolean(context.sessionId),
      execute: async (raw, context, signal) => {
        this.assertNotAborted(signal);
        const args = this.record(raw);
        return this.telegram.sendMessage(
          this.sessionId(context),
          this.string(args.recipient, "recipient"),
          this.string(args.message, "message")
        );
      },
    };
  }

  private record(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("Tool arguments must be a JSON object");
    return value as Record<string, unknown>;
  }

  private string(value: unknown, name: string): string {
    if (typeof value !== "string" || !value.trim()) throw new Error(`Invalid field ${name}`);
    return value.trim();
  }

  private number(value: unknown, name: string): number {
    if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`Invalid field ${name}`);
    return value;
  }

  private assertNotAborted(signal: AbortSignal) {
    if (signal.aborted) throw new Error("Request cancelled");
  }

  private sessionId(context: AgentContext): string {
    if (!context.sessionId)
      throw new Error("No Telegram session selected for this voice request");
    return context.sessionId;
  }
}
