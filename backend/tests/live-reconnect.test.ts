import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import WebSocket from "ws";
import { AssistantSocket } from "../src/assistant/assistant.socket";
import { RateLimitService } from "../src/common/rate-limit.service";
import { AppConfigService } from "../src/config/app-config.service";

test("devices reconnecting behind one proxy have independent handshake budgets", async t => {
  const subscriptions = { subscribe: () => () => {} };
  const service = { ...subscriptions, get: async () => ({id:"session"}), events: async () => [] };
  const auth = { resolve: async (token:string) => ({userId:"owner",deviceId:token}) };
  const handler = new AssistantSocket(service as never, auth as never, new RateLimitService(),
    new AppConfigService(), subscriptions as never);
  const server = createServer();
  server.on("upgrade",(req,stream,head) => handler.upgrade(req,stream,head));
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  t.after(async () => {
    handler.onModuleDestroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  async function connect(token:string) {
    const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
    try {
      await once(client,"open");
      const first = once(client,"message");
      client.send(JSON.stringify({type:"session.start",access_token:token,session_id:"session"}));
      return JSON.parse(String((await first)[0]));
    } finally {
      const closed = once(client,"close");
      client.terminate();
      await closed;
    }
  }
  for(let i=0;i<35;i++) assert.equal((await connect("device"+i)).type,"session.ready");
  for(let i=0;i<29;i++) assert.equal((await connect("device0")).type,"session.ready");
  assert.equal((await connect("device0")).code,"rate_limit_exceeded");
});
