import assert from "node:assert/strict";
import { test } from "node:test";
import { AppConfigService } from "../src/config/app-config.service";
import { AgentService } from "../src/agent/agent.service";
import { ToolRegistry } from "../src/agent/tool-registry";
import { OpenRouterService } from "../src/llm/openrouter.service";
import { WhisperService } from "../src/transcription/whisper.service";
import { VoiceService } from "../src/voice/voice.service";

test("transcribes locally, then streams OpenRouter tokens", async () => {
  process.env.OPENROUTER_API_KEY = "test-key";
  process.env.OPENROUTER_BASE_URL = "https://openrouter.test/api/v1";
  process.env.WHISPER_BASE_URL = "http://whisper.test/v1";
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    const url = String(input);
    requests.push({ url, init });
    if (url.endsWith("/audio/transcriptions"))
      return Response.json({ text: "What time is it?" });
    return new Response(
      'data: {"choices":[{"delta":{"content":"It is"}}]}\n\ndata: {"choices":[{"delta":{"content":" noon."}}]}\n\ndata: [DONE]\n\n',
      { headers: { "Content-Type": "text/event-stream" } }
    );
  }) as typeof fetch;

  try {
    const audio = {
      buffer: Buffer.from("fake-audio"),
      mimeType: "audio/webm",
      fileName: "voice.webm",
    };
    const events = [];
    const config = new AppConfigService();
    const voice = new VoiceService(
      new WhisperService(config),
      new AgentService(new OpenRouterService(config, { fetch: (...args) => fetch(...args) }), new ToolRegistry()),
      config
    );
    for await (const item of voice.respond(
      audio,
      { model: "openai/demo", systemPrompt: "Be concise", conversation: [] },
      new AbortController().signal
    ))
      events.push(item);

    assert.deepEqual(events, [
      { event: "transcript", data: { text: "What time is it?" } },
      { event: "token", data: { text: "It is" } },
      { event: "token", data: { text: " noon." } },
      { event: "done", data: {} },
    ]);
    assert.equal(requests.length, 2);
    assert.equal(
      requests[0].url,
      "http://whisper.test/v1/audio/transcriptions"
    );
    assert.equal(
      requests[1].url,
      "https://openrouter.test/api/v1/chat/completions"
    );
    assert.equal(
      (requests[1].init?.headers as Record<string, string>).Authorization,
      "Bearer test-key"
    );
    const payload = JSON.parse(String(requests[1].init?.body));
    assert.equal(payload.stream, true);
    assert.equal(payload.messages.at(-1).content, "What time is it?");
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_BASE_URL;
    delete process.env.WHISPER_BASE_URL;
  }
});
