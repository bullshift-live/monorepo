import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { AppConfigService } from "../src/config/app-config.service";
import { AgentService } from "../src/agent/agent.service";
import { ToolRegistry } from "../src/agent/tool-registry";
import { OpenRouterService } from "../src/llm/openrouter.service";
import { RealtimeGateway } from "../src/realtime/realtime.gateway";
import { RealtimeSession } from "../src/realtime/realtime-session";
import { TurnResponder } from "../src/realtime/turn-responder";
import { WhisperRealtimeClient } from "../src/transcription/whisper-realtime.client";
import { WhisperService } from "../src/transcription/whisper.service";
import { VoiceService } from "../src/voice/voice.service";
import { TelegramClientService } from "../src/telegram/telegram-client.service";
import { TelegramSessionStore } from "../src/telegram/telegram-session.store";
import { TelegramRealtimeHandler } from "../src/telegram/telegram-realtime.handler";

test("live WebSocket forwards audio to local Whisper and returns transcript and answer tokens", async () => {
  const oldEnv = {
    key: process.env.OPENROUTER_API_KEY,
    base: process.env.OPENROUTER_BASE_URL,
    whisper: process.env.WHISPER_BASE_URL,
    model: process.env.WHISPER_MODEL_ID,
  };
  process.env.OPENROUTER_API_KEY = "test-key";
  process.env.OPENROUTER_BASE_URL = "https://openrouter.test/api/v1";
  process.env.WHISPER_MODEL_ID = "tiny-test-model";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      'data: {"choices":[{"delta":{"content":"Live answer"}}]}\n\ndata: [DONE]\n\n',
      { headers: { "Content-Type": "text/event-stream" } }
    )) as typeof fetch;

  const whisperHttp = createServer();
  const whisperWss = new WebSocketServer({
    server: whisperHttp,
    path: "/v1/realtime",
  });
  whisperWss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const event = JSON.parse(raw.toString());
      if (event.type === "session.update") {
        // Real Speaches rejects even its default format when explicitly supplied.
        if ("input_audio_format" in event.session) {
          ws.send(JSON.stringify({
            type: "error",
            error: { message: "session.input_audio_format is not configurable" },
          }));
          return;
        }
        if (event.session.turn_detection?.prefix_padding_ms !== 0) {
          ws.send(JSON.stringify({
            type: "error",
            error: { message: "turn_detection requires prefix_padding_ms=0" },
          }));
          return;
        }
        ws.send(JSON.stringify({ type: "session.updated" }));
      }
      if (event.type === "input_audio_buffer.append") {
        ws.send(JSON.stringify({ type: "input_audio_buffer.speech_started" }));
        ws.send(JSON.stringify({ type: "input_audio_buffer.speech_stopped" }));
        ws.send(
          JSON.stringify({
            type: "conversation.item.input_audio_transcription.delta",
            item_id: "item-1",
            delta: "Hello",
          })
        );
        ws.send(
          JSON.stringify({
            type: "conversation.item.input_audio_transcription.completed",
            item_id: "item-1",
            transcript: "Hello there",
          })
        );
      }
    });
  });

  const httpServer = createServer();
  let gateway: RealtimeGateway | undefined;
  let client: WebSocket | undefined;
  try {
    whisperHttp.listen(0, "127.0.0.1");
    await once(whisperHttp, "listening");
    const whisperPort = (whisperHttp.address() as { port: number }).port;
    process.env.WHISPER_BASE_URL = `http://127.0.0.1:${whisperPort}/v1`;
    const config = new AppConfigService();
    const voice = new VoiceService(
      new WhisperService(config),
      new AgentService(new OpenRouterService(config, { fetch: (...args) => fetch(...args) }), new ToolRegistry()),
      config
    );
    const session = new RealtimeSession(
      voice,
      config,
      new WhisperRealtimeClient(config),
      new TurnResponder(voice),
      new TelegramRealtimeHandler(
        {} as TelegramClientService,
        {} as TelegramSessionStore
      ),
      {} as TelegramSessionStore
    );
    gateway = new RealtimeGateway(session, undefined, undefined, Object.assign(config, {voiceDiagnosticsEnabled:true}));
    httpServer.listen(0, "127.0.0.1");
    await once(httpServer, "listening");
    gateway.attach(httpServer);
    const port = (httpServer.address() as { port: number }).port;
    client = new WebSocket(`ws://127.0.0.1:${port}/api/voice/live`);
    await once(client, "open");

    const events: any[] = [];
    client.on("message", (data) => events.push(JSON.parse(data.toString())));
    const waitFor = async (type: string) => {
      const found = events.find((event) => event.type === type);
      if (found) return found;
      return new Promise<any>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error(`Timed out waiting for ${type}`)),
          5000
        );
        const listener = (data: WebSocket.RawData) => {
          const event = JSON.parse(data.toString());
          if (event.type === type) {
            clearTimeout(timeout);
            client?.off("message", listener);
            resolve(event);
          }
        };
        client?.on("message", listener);
      });
    };

    client.send(
      JSON.stringify({
        type: "configure",
        model: "openai/test",
        conversation: [],
      })
    );
    await waitFor("ready");
    client.send(
      JSON.stringify({ type: "input_audio_buffer.append", audio: "AQIDBA==" })
    );
    client.send(JSON.stringify({ type: "stop" }));
    await waitFor("assistant_done");
    await waitFor("session_done");

    assert.ok(
      events.some(
        (event) => event.type === "transcript_delta" && event.text === "Hello"
      )
    );
    assert.ok(
      events.some(
        (event) => event.type === "transcript" && event.text === "Hello there"
      )
    );
    assert.ok(
      events.some(
        (event) =>
          event.type === "assistant_token" && event.text === "Live answer"
      )
    );
  } finally {
    client?.close();
    gateway?.onModuleDestroy();
    whisperWss.close();
    httpServer.close();
    whisperHttp.close();
    globalThis.fetch = originalFetch;
    if (oldEnv.key === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = oldEnv.key;
    if (oldEnv.base === undefined) delete process.env.OPENROUTER_BASE_URL;
    else process.env.OPENROUTER_BASE_URL = oldEnv.base;
    if (oldEnv.whisper === undefined) delete process.env.WHISPER_BASE_URL;
    else process.env.WHISPER_BASE_URL = oldEnv.whisper;
    if (oldEnv.model === undefined) delete process.env.WHISPER_MODEL_ID;
    else process.env.WHISPER_MODEL_ID = oldEnv.model;
  }
});
