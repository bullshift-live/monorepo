import { Injectable } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { runWithOperation } from "../common/operation-context";
import WebSocket from "ws";
import { AppConfigService } from "../config/app-config.service";
import { wavFromPcm } from "../assistant/packet";
import type { ChatMessage, CompletionOptions } from "../llm/chat.types";
import { VoiceService } from "../voice/voice.service";

const SAMPLE_RATE = 24000;
const WINDOW_BYTES = 960; // 20 ms of PCM16 mono.
const PRE_ROLL_BYTES = SAMPLE_RATE * 2 * 0.2;
const MIN_SPEECH_BYTES = SAMPLE_RATE * 2 * 0.2;
const SILENCE_BYTES = SAMPLE_RATE * 2 * 0.7;
const MAX_SEGMENT_BYTES = SAMPLE_RATE * 2 * 12;
const MAX_FRAME_BYTES = 256 * 1024;
const MAX_PENDING = 4;
type Task = { audio: Buffer } | { text: string };

/** Packetizes PCM locally; recognition and response generation happen upstream. */
@Injectable()
export class DirectAudioSession {
  constructor(
    private readonly voice: VoiceService,
    private readonly config: AppConfigService
  ) {}

  run(client: WebSocket) {
    const abort = new AbortController();
    let configured = false;
    let stopping = false;
    let closed = false;
    let totalBytes = 0;
    let model = this.config.openRouterModel;
    let systemPrompt = "Отвечай на языке пользователя. Дай краткую полезную текстовую подсказку, максимум 300 символов.";
    let history: ChatMessage[] = [];
    let preRoll: Buffer[] = [];
    let preRollSize = 0;
    let segment: Buffer[] = [];
    let segmentSize = 0;
    let speechBytes = 0;
    let silenceBytes = 0;
    let active = false;
    let processing = false;
    const queue: Task[] = [];

    const send = (event: Record<string, unknown>) => {
      if (!closed && client.readyState === WebSocket.OPEN)
        client.send(JSON.stringify(event));
    };
    const fail = (message: string) => send({ type: "error", message });
    const resetAudio = () => {
      preRoll = []; preRollSize = 0;
      segment = []; segmentSize = 0;
      speechBytes = 0; silenceBytes = 0; active = false;
    };
    const finish = () => {
      if (stopping && !processing && !queue.length && !closed) {
        resetAudio();
        send({ type: "session_done" });
        closed = true;
        client.close(1000, "Recording stopped");
      }
    };

    const drain = async () => {
      if (processing || closed) return;
      processing = true;
      try {
        while (queue.length && !closed && !abort.signal.aborted) {
          const task = queue.shift()!;
          const options: Partial<CompletionOptions> = {
            model, systemPrompt, conversation: history.slice(),
          };
          send({ type: "assistant_started" });
          let answer = "";
          let transcript = "";
          const itemId = `audio-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          let done = false;
          try {
            const stream = "text" in task
              ? this.voice.answer(task.text, options, abort.signal)
              : this.voice.respond({
                  buffer: wavFromPcm(task.audio.toString("base64"), SAMPLE_RATE),
                  mimeType: "audio/wav", fileName: "speech.wav",
                }, options, abort.signal);
            for await (const event of stream) {
              if (abort.signal.aborted || closed) break;
              if (event.event === "error")
                throw new Error(String(event.data.message || "Failed to process utterance"));
              if (event.event === "transcript" && typeof event.data.text === "string") {
                transcript = event.data.text.trim();
                if (transcript) send({ type: "transcript", item_id: itemId, text: transcript, source: "openrouter" });
              }
              if (event.event === "token" && typeof event.data.text === "string") {
                answer += event.data.text;
                if (answer.length > 12000) throw new Error("Model response is too large");
                send({ type: "assistant_token", text: event.data.text });
              }
              if (event.event === "done") done = true;
            }
            if (abort.signal.aborted || closed) break;
            if (!done || !answer.trim()) throw new Error("The model did not finish the text response");
            // Audio isn't retained or represented as an invented transcript.
            history.push({ role: "user", content: "text" in task ? task.text : transcript });
            history.push({ role: "assistant", content: answer });
            history = history.slice(-20);
            send({ type: "assistant_done" });
          } catch (error) {
            if (!abort.signal.aborted && !closed)
              fail(error instanceof Error ? error.message : "Failed to process utterance");
          }
        }
      } finally {
        processing = false;
        finish();
      }
    };
    const enqueue = (task: Task) => {
      if (queue.length + Number(processing) >= MAX_PENDING) {
        fail("Queue is full: utterance not accepted. Wait for the response and retry.");
        return;
      }
      queue.push(task);
      if (!processing) void runWithOperation({ operationId: randomUUID(), live: true }, drain);
    };
    const flush = () => {
      if (active) {
        send({ type: "speech_stopped" });
        if (speechBytes >= MIN_SPEECH_BYTES)
          enqueue({ audio: Buffer.concat(segment, segmentSize) });
      }
      resetAudio();
    };
    const append = (pcm: Buffer) => {
      for (let offset = 0; offset < pcm.length; offset += WINDOW_BYTES) {
        const window = pcm.subarray(offset, Math.min(offset + WINDOW_BYTES, pcm.length));
        let squareSum = 0;
        for (let i = 0; i < window.length; i += 2) {
          const sample = window.readInt16LE(i) / 32768;
          squareSum += sample * sample;
        }
        const speech = Math.sqrt(squareSum / (window.length / 2)) >= 0.015;
        if (!active && !speech) {
          preRoll.push(window); preRollSize += window.length;
          while (preRollSize > PRE_ROLL_BYTES && preRoll.length > 1)
            preRollSize -= preRoll.shift()!.length;
          continue;
        }
        if (!active) {
          active = true;
          segment = preRoll; segmentSize = preRollSize;
          preRoll = []; preRollSize = 0;
          send({ type: "speech_started" });
        }
        segment.push(window); segmentSize += window.length;
        if (speech) { speechBytes += window.length; silenceBytes = 0; }
        else silenceBytes += window.length;
        if (silenceBytes >= SILENCE_BYTES || segmentSize >= MAX_SEGMENT_BYTES) flush();
      }
    };

    client.on("message", (raw, binary) => {
      if (closed) return;
      const rawSize = Buffer.isBuffer(raw) ? raw.length : Array.isArray(raw)
        ? raw.reduce((sum, part) => sum + part.length, 0) : raw.byteLength;
      if (binary || rawSize > MAX_FRAME_BYTES * 1.4) {
        fail("Expected JSON with PCM16 in base64, frame no larger than 256 KiB.");
        return;
      }
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(raw.toString());
        if (!message || typeof message !== "object" || Array.isArray(message)) throw new Error();
      } catch { fail("Invalid JSON message."); return; }

      if (message.type === "configure") {
        if (configured) { fail("Session is already configured."); return; }
        if (!this.voice.isConfigured()) { fail("Set OPENROUTER_API_KEY in .env"); return; }
        if ((message.model !== undefined && (typeof message.model !== "string" || message.model.length > 160)) ||
            (message.system_prompt !== undefined && (typeof message.system_prompt !== "string" || message.system_prompt.length > 4000)) ||
            (message.conversation !== undefined && (!Array.isArray(message.conversation) || message.conversation.length > 20 ||
              message.conversation.some((entry: unknown) => !this.validHistoryEntry(entry))))) {
          fail("Invalid session settings."); return;
        }
        if (message.telegram_session_token !== undefined) {
          fail("Telegram actions are available in Whisper mode; this mode feeds audio directly to the model."); return;
        }
        model = (message.model as string | undefined)?.trim() || this.config.openRouterModel;
        systemPrompt = (message.system_prompt as string | undefined)?.trim() || systemPrompt;
        history = ((message.conversation || []) as ChatMessage[]).map(entry => ({ ...entry }));
        configured = true;
        send({ type: "ready", audio_backend: "openrouter" });
        return;
      }
      if (!configured) { fail("Configure the session with a configure message first."); return; }
      if (message.type === "stop") {
        if (!stopping) { stopping = true; flush(); finish(); }
        return;
      }
      if (stopping) { fail("Session is ending; new utterances are not accepted."); return; }
      if (message.type === "input.text") {
        if (typeof message.text !== "string" || !message.text.trim() || message.text.length > 12000) {
          fail("Invalid utterance text."); return;
        }
        enqueue({ text: message.text.trim() }); return;
      }
      if (message.type === "input_audio_buffer.commit") { flush(); return; }
      if (message.type === "input_audio_buffer.append") {
        const audio = message.audio;
        if (typeof audio !== "string" || !audio || audio.length % 4 ||
            !/^[A-Za-z0-9+/]+={0,2}$/.test(audio)) { fail("Invalid PCM16 frame."); return; }
        const pcm = Buffer.from(audio, "base64");
        if (pcm.length > MAX_FRAME_BYTES || pcm.length % 2 || pcm.toString("base64") !== audio) {
          fail("Invalid PCM16 frame."); return;
        }
        totalBytes += pcm.length;
        if (totalBytes > this.config.maxAudioBytes) {
          fail("Recording exceeded the audio limit.");
          resetAudio(); queue.length = 0; abort.abort(); closed = true;
          client.close(1009, "Audio limit exceeded"); return;
        }
        append(pcm); return;
      }
      fail("Event is not supported in direct audio processing mode.");
    });
    const release = () => {
      closed = true; abort.abort(); queue.length = 0; resetAudio(); history = [];
    };
    client.on("close", release);
    client.on("error", release);
  }

  private validHistoryEntry(value: unknown): value is ChatMessage {
    if (!value || typeof value !== "object") return false;
    const item = value as Record<string, unknown>;
    return (item.role === "user" || item.role === "assistant") &&
      typeof item.content === "string" && item.content.length <= 12000;
  }
}
