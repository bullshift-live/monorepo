import assert from "node:assert/strict";
import { test } from "node:test";
import type { AppConfigService } from "../src/config/app-config.service";
import { OpenRouterService } from "../src/llm/openrouter.service";

const audio = { buffer: Buffer.from("recorded PCM in WAV"), mimeType: "audio/wav", fileName: "speech.wav" };
const config = (timeout = 1000, maxAudioBytes = 1024) => ({
  openRouterKey: "test-key", openRouterBaseUrl: "https://openrouter.test/api/v1",
  openRouterSttModel: "openai/whisper-1", requestTimeoutMs: timeout, maxAudioBytes,
} as AppConfigService);

test("OpenRouter STT sends audio to the transcription endpoint and returns plain text", async () => {
  const original = globalThis.fetch;
  let call: { url: string; init?: RequestInit } | undefined;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    call = { url: String(url), init };
    return Response.json({ text: "  [музыка] Сроки поставки [шум] какие?  ", usage: { seconds: 1.2 } });
  }) as typeof fetch;
  try {
    const transcript = await new OpenRouterService(config(), { fetch: (...args) => fetch(...args) }).transcribeAudio({...audio, language:"ru"}, new AbortController().signal);
    assert.equal(transcript, "Сроки поставки какие?");
    assert.equal(call?.url, "https://openrouter.test/api/v1/audio/transcriptions");
    assert.equal((call?.init?.headers as Record<string, string>).Authorization, "Bearer test-key");
    const body = JSON.parse(String(call?.init?.body));
    assert.deepEqual(body, {
      model: "openai/whisper-1", language:"ru",
      input_audio: { data: audio.buffer.toString("base64"), format: "wav" },
    });
  } finally { globalThis.fetch = original; }
});

test("OpenRouter STT supports MP3 and rejects unsupported, empty and oversized audio before fetch", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    calls++;
    const body = JSON.parse(String(init?.body));
    assert.equal(body.input_audio.format, "mp3");
    return Response.json({ text: "Hello" });
  }) as typeof fetch;
  try {
    const service = new OpenRouterService(config(), { fetch: (...args) => fetch(...args) });
    assert.equal(await service.transcribeAudio({ ...audio, mimeType: "audio/mpeg", fileName: "speech.mp3" }, new AbortController().signal), "Hello");
    await assert.rejects(service.transcribeAudio({ ...audio, mimeType: "audio/webm" }, new AbortController().signal), /WAV or MP3/);
    await assert.rejects(service.transcribeAudio({ ...audio, buffer: Buffer.alloc(0) }, new AbortController().signal), /empty/);
    await assert.rejects(service.transcribeAudio({ ...audio, buffer: Buffer.alloc(1025) }, new AbortController().signal), /exceeds/);
    assert.equal(calls, 1);
  } finally { globalThis.fetch = original; }
});

test("OpenRouter STT hides provider bodies and rejects empty or malformed transcripts", async (t) => {
  const cases: Array<[string, () => Response, RegExp]> = [
    ["HTTP failure", () => new Response("secret submitted audio", { status: 401 }), /HTTP 401/],
    ["only music", () => Response.json({ text: "[музыка]" }), /did not recognize speech/],
    ["empty transcript", () => Response.json({ text: "  " }), /did not recognize speech/],
    ["missing transcript", () => Response.json({ usage: {} }), /did not recognize speech/],
    ["malformed JSON", () => new Response("not-json"), /invalid JSON/],
  ];
  for (const [name, response, expected] of cases) await t.test(name, async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => response()) as typeof fetch;
    try {
      await assert.rejects(new OpenRouterService(config(), { fetch: (...args) => fetch(...args) }).transcribeAudio(audio, new AbortController().signal), (error: Error) => {
        assert.match(error.message, expected);
        assert.doesNotMatch(error.message, /secret|submitted audio/);
        return true;
      });
    } finally { globalThis.fetch = original; }
  });
});
