import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "pg";

const sessionChannel = "assistant_session_events";
const suggestionsChannel = "meeting_suggestion_events";
const workspaceChannel = "workspace_events";
const firstRetryMs = 500;

@Injectable()
export class AssistantEventListener implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(AssistantEventListener.name);
  private readonly subscribers = new Map<string, Set<(scope?: string) => void>>();
  private readonly shutdown = new AbortController();
  private listening?: Promise<void>;

  subscribe(sessionId: string, wake: () => void) {
    return this.addSubscriber(sessionChannel, sessionId, wake);
  }

  subscribeSuggestions(userId: string, wake: () => void) {
    return this.addSubscriber(suggestionsChannel, userId, wake);
  }

  subscribeWorkspace(userId: string, wake: (scope?: string) => void) {
    return this.addSubscriber(workspaceChannel, userId, wake);
  }

  private addSubscriber(channel: string, id: string, wake: (scope?: string) => void) {
    const key = channel + ":" + id;
    const listeners = this.subscribers.get(key) ?? new Set<(scope?: string) => void>();
    listeners.add(wake);
    this.subscribers.set(key, listeners);
    return () => {
      if (listeners.delete(wake) && !listeners.size) this.subscribers.delete(key);
    };
  }

  onModuleInit() {
    this.listening ??= this.listen();
  }

  async onModuleDestroy() {
    this.shutdown.abort();
    await this.listening;
    this.subscribers.clear();
  }

  private async listen() {
    const { signal } = this.shutdown;
    let retryMs = firstRetryMs;
    while (!signal.aborted) {
      let client: Client | undefined;
      let disconnected!: () => void;
      const ended = new Promise<void>(resolve => { disconnected = resolve; });
      signal.addEventListener("abort", disconnected, { once: true });
      try {
        const url = new URL(process.env.ASSISTANT_LISTEN_DATABASE_URL || process.env.DATABASE_URL || "");
        // LISTEN is database-wide. Keep the URL's PostgreSQL TLS and host settings.
        url.searchParams.delete("schema");
        url.searchParams.set("application_name", "assistant-event-listener");
        client = new Client({ connectionString: url.href, connectionTimeoutMillis: 5000, query_timeout: 5000, keepAlive: true });
        client.once("end", disconnected);
        client.on("error", disconnected);
        client.on("notification", ({ channel: received, payload }) => {
          if (!payload) return;
          const [id, scope] = received === workspaceChannel ? payload.split(":") : [payload];
          this.subscribers.get(received + ":" + id)?.forEach(wake => wake(scope));
        });
        await client.connect();
        if (signal.aborted) break;
        await client.query("LISTEN assistant_session_events; LISTEN meeting_suggestion_events; LISTEN workspace_events");
        if (signal.aborted) break;
        // PostgreSQL has committed LISTEN. Replay now covers commits missed during reconnection.
        for (const listeners of this.subscribers.values()) listeners.forEach(wake => wake());
        retryMs = firstRetryMs;
        await ended;
      } catch {
        // Connection and configuration errors may include credentials. Log only the recovery action.
      } finally {
        signal.removeEventListener("abort", disconnected);
        await client?.end().catch(() => {});
      }
      if (!signal.aborted) {
        this.log.warn("PostgreSQL event listener disconnected; retrying");
        await sleep(retryMs + Math.random() * retryMs / 2, undefined, { signal, ref: false }).catch(() => {});
        retryMs = Math.min(30_000, retryMs * 2);
      }
    }
  }
}
