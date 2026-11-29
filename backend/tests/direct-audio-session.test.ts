import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import WebSocket from "ws";
import { DirectAudioSession } from "../src/realtime/direct-audio-session";
import { AppConfigService } from "../src/config/app-config.service";
import type { VoiceService } from "../src/voice/voice.service";
import type { AudioInput } from "../src/transcription/audio.types";

class Client extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  events: Array<Record<string, any>> = [];
  code?: number;
  send(raw: string) { this.events.push(JSON.parse(raw)); }
  close(code: number) { this.code = code; this.readyState = WebSocket.CLOSED; this.emit("close"); }
  input(message: Record<string, unknown>) { this.emit("message", Buffer.from(JSON.stringify(message)), false); }
}
function pcm(ms: number, value: number) {
  const buffer = Buffer.alloc(24 * ms * 2);
  for (let i = 0; i < buffer.length; i += 2) buffer.writeInt16LE(value, i);
  return buffer.toString("base64");
}
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 1000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Condition timed out");
    await new Promise(resolve => setTimeout(resolve, 1));
  }
}
function harness(block = false, limit = 25 * 1024 * 1024) {
  const client = new Client();
  const calls: Array<{ audio?: AudioInput; text?: string; options?: any; signal: AbortSignal }> = [];
  let unblock!: () => void;
  const gate = new Promise<void>(resolve => { unblock = resolve; });
  const wait = async (signal: AbortSignal) => {
    if (block && !signal.aborted)
      await Promise.race([gate, new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))]);
  };
  const voice = {
    isConfigured: () => true,
    async *respond(audio: AudioInput, options: unknown, signal: AbortSignal) {
      calls.push({ audio, options, signal });
      await wait(signal);
      if (signal.aborted) return;
      yield { event: "transcript", data: { text: `Реплика ${calls.length}` } };
      yield { event: "token", data: { text: "Подсказка" } };
      yield { event: "done", data: {} };
    },
    async *answer(text: string, _options: unknown, signal: AbortSignal) {
      calls.push({ text, options: _options, signal });
      await wait(signal);
      if (signal.aborted) return;
      yield { event: "token", data: { text: "Ответ: " + text } };
      yield { event: "done", data: {} };
    },
  } as unknown as VoiceService;
  new DirectAudioSession(voice, { openRouterModel: "google/gemini-test", maxAudioBytes: limit } as AppConfigService)
    .run(client as unknown as WebSocket);
  return { client, calls, unblock };
}
const configure = (client: Client) => client.input({ type: "configure" });
const append = (client: Client, ms: number, sample: number) =>
  client.input({ type: "input_audio_buffer.append", audio: pcm(ms, sample) });

test("direct audio segments consecutive phrases, wraps WAV and streams answers in order", async () => {
  const { client, calls, unblock } = harness(true);
  configure(client);
  append(client, 400, 5000); append(client, 700, 0);
  append(client, 500, 6000); append(client, 700, 0);
  client.input({ type: "stop" });
  assert.equal(calls.length, 1);
  assert.equal(client.code, undefined);
  unblock();
  await until(() => client.code === 1000);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.audio?.buffer.toString("ascii", 0, 4), "RIFF");
    assert.equal(call.audio?.buffer.readUInt32LE(24), 24000);
    assert.equal(call.audio?.mimeType, "audio/wav");
  }
  assert.equal(client.events.filter(e => e.type === "speech_started").length, 2);
  assert.equal(client.events.filter(e => e.type === "transcript").length, 2);
  assert.equal(client.events.filter(e => e.type === "assistant_done").length, 2);
  assert.deepEqual(calls[1].options.conversation.slice(-2), [
    { role: "user", content: "Реплика 1" },
    { role: "assistant", content: "Подсказка" },
  ]);
  assert.equal(client.events.at(-1)?.type, "session_done");
});

test("silence and a short noise burst do not invoke the model", async () => {
  const { client, calls } = harness();
  configure(client);
  append(client, 1000, 0);
  append(client, 100, 6000); append(client, 700, 0);
  client.input({ type: "stop" });
  await until(() => client.code === 1000);
  assert.equal(calls.length, 0);
});

test("stop flushes a final phrase without waiting for silence", async () => {
  const { client, calls } = harness();
  configure(client); append(client, 500, 5000);
  assert.equal(calls.length, 0);
  client.input({ type: "stop" });
  await until(() => client.code === 1000);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].audio?.buffer.length, 44 + 24000);
});

test("disconnect aborts the active call and releases queued phrases", async () => {
  const { client, calls, unblock } = harness(true);
  configure(client);
  client.input({ type: "input.text", text: "first" });
  client.input({ type: "input.text", text: "second" });
  assert.equal(calls.length, 1);
  client.close(1000);
  assert.equal(calls[0].signal.aborted, true);
  unblock();
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(calls.length, 1);
  assert.equal(client.events.some(e => e.type === "assistant_done"), false);
});

test("bounded queue explicitly rejects overflow and preserves accepted text commands", async () => {
  const { client, calls, unblock } = harness(true);
  configure(client);
  for (let i = 0; i < 5; i++) client.input({ type: "input.text", text: String(i) });
  assert.equal(client.events.filter(e => e.type === "error").length, 1);
  assert.match(client.events.find(e => e.type === "error")?.message, /Queue is full/);
  client.input({ type: "stop" }); unblock();
  await until(() => client.code === 1000);
  assert.deepEqual(calls.map(call => call.text), ["0", "1", "2", "3"]);
});

test("invalid configuration and PCM are rejected before model calls; session audio limit aborts", () => {
  const { client, calls } = harness(false, 20000);
  client.input({ type: "configure", conversation: [{ role: "system", content: "no" }] });
  assert.equal(client.events.some(e => e.type === "ready"), false);
  configure(client);
  client.input({ type: "input_audio_buffer.append", audio: Buffer.from([1]).toString("base64") });
  client.input({ type: "input_audio_buffer.append", audio: "A===" });
  append(client, 500, 5000);
  assert.equal(client.code, 1009);
  assert.equal(calls.length, 0);
  assert.equal(client.events.filter(e => e.type === "error").length, 4);
});

test("manual commit flushes audio without closing the live session", async () => {
  const { client, calls } = harness();
  configure(client); append(client, 300, 4000);
  client.input({ type: "input_audio_buffer.commit" });
  await until(() => client.events.some(e => e.type === "assistant_done"));
  assert.equal(calls.length, 1);
  assert.equal(client.code, undefined);
  client.input({ type: "stop" });
  assert.equal(client.code, 1000);
});

test("continuous speech is split into bounded requests without waiting for silence", async () => {
  const { client, calls } = harness();
  configure(client);
  for (let i = 0; i < 13; i++) append(client, 1000, 5000);
  client.input({ type: "stop" });
  await until(() => client.code === 1000);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].audio?.buffer.length, 44 + 24000 * 2 * 12);
  assert.equal(calls[1].audio?.buffer.length, 44 + 24000 * 2);
});

test("provider failure emits an error without claiming completion and continues the queue", async () => {
  const client = new Client();
  const voice = {
    isConfigured: () => true,
    async *answer(text: string) {
      if (text === "fail") {
        yield { event: "error", data: { message: "Provider failure" } };
        return;
      }
      yield { event: "token", data: { text: "Success" } };
      yield { event: "done", data: {} };
    },
  } as unknown as VoiceService;
  new DirectAudioSession(voice, { openRouterModel: "test", maxAudioBytes: 1000000 } as AppConfigService)
    .run(client as unknown as WebSocket);
  configure(client);
  client.input({ type: "input.text", text: "fail" });
  client.input({ type: "input.text", text: "pass" });
  client.input({ type: "stop" });
  await until(() => client.code === 1000);
  assert.equal(client.events.filter(e => e.type === "error").length, 1);
  assert.equal(client.events.filter(e => e.type === "assistant_done").length, 1);
});
