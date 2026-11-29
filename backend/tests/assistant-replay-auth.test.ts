import "reflect-metadata";
import { UnauthorizedException } from "@nestjs/common";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import WebSocket from "ws";
import type { AssistantService } from "../src/assistant/assistant.service";
import type { AuthService } from "../src/auth/auth.service";
import type { RateLimitService } from "../src/common/rate-limit.service";
import type { AppConfigService } from "../src/config/app-config.service";
import type { AssistantEventListener } from "../src/assistant/assistant-event-listener";
import { AssistantSocket } from "../src/assistant/assistant.socket";

test("revoking a bearer while a replay page is loading prevents that page reaching the glasses", { timeout: 5000 }, async t => {
  let authorized = true;
  const subscriptions = { subscribe: () => () => {} };
  const socket = new AssistantSocket(
    {
      ...subscriptions,
      get: async () => ({ id: "test-session" }),
      events: async () => {
        authorized = false;
        return [{ type: "response", event_id: 1, text: "private hint" }];
      },
    } as unknown as AssistantService,
    { resolve: async () => {
      if (!authorized) throw new UnauthorizedException();
      return { userId: "owner" };
    } } as unknown as AuthService,
    { check() {} } as RateLimitService,
    { assistantEventPollMs: 30_000 } as AppConfigService,
    subscriptions as unknown as AssistantEventListener,
  );
  const server = createServer();
  server.on("upgrade", (request, stream, head) => socket.upgrade(request, stream, head));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
  t.after(async () => {
    client.terminate();
    socket.onModuleDestroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  await once(client, "open");
  client.send(JSON.stringify({ type: "session.start", access_token: "token", session_id: "test-session" }));
  const messages: string[] = [];
  await new Promise<void>((resolve, reject) => {
    client.on("message", raw => {
      const message = JSON.parse(raw.toString());
      messages.push(message.type);
      if (message.type === "response") reject(new Error("sent a private event after revocation"));
      if (message.code === "session_revoked") resolve();
    });
  });
  assert.deepEqual(messages, ["session.ready", "error"]);
});
