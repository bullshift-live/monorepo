import { cleanTranscriptDelta } from "../transcription/clean-transcript";
import { Injectable } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { currentOperationId } from "../common/operation-context";
import { AppConfigService } from "../config/app-config.service";
import { WhisperRealtimeClient } from "../transcription/whisper-realtime.client";
import type { WhisperEvent } from "../transcription/whisper.types";
import { VoiceService } from "../voice/voice.service";
import type { ClientEvent, ClientMessage } from "./realtime.types";
import { TurnResponder } from "./turn-responder";
import { TelegramRealtimeHandler } from "../telegram/telegram-realtime.handler";
import { TelegramSessionStore } from "../telegram/telegram-session.store";

const DEFAULT_SYSTEM_PROMPT =
  "Отвечай на языке пользователя. Будь полезным и кратким.";

@Injectable()
export class RealtimeSession {
  constructor(
    private readonly voice: VoiceService,
    private readonly config: AppConfigService,
    private readonly whisperClient: WhisperRealtimeClient,
    private readonly turnResponder: TurnResponder,
    private readonly telegramRealtime: TelegramRealtimeHandler,
    private readonly telegramSessions: TelegramSessionStore
  ) {}

  run(client: WebSocket) {
    const operationId = currentOperationId() ?? randomUUID();
    const abort = new AbortController();
    let whisper: WebSocket | undefined;
    let responder: ReturnType<TurnResponder["create"]> | undefined;
    let configured = false;
    let totalAudioBytes = 0;
    let stopGraceTimer: NodeJS.Timeout | undefined;
    let forceStopTimer: NodeJS.Timeout | undefined;
    let stopRequested = false;
    let stopGracePassed = false;
    let speechActive = false;
    let transcriptionPending = 0;
    let finishing = false;
    const partialMarkers = new Map<string, string>();

    const send = (event: ClientEvent) => {
      if (client.readyState === WebSocket.OPEN)
        client.send(JSON.stringify(event));
    };
    const fail = (message: string) => send({ type: "error", message });

    const maybeFinish = () => {
      if (
        !stopRequested ||
        !stopGracePassed ||
        speechActive ||
        transcriptionPending > 0 ||
        finishing
      )
        return;
      finishing = true;
      this.clearTimers(stopGraceTimer, forceStopTimer);
      whisper?.close(1000, "Recording stopped");
      void (responder?.idle() ?? Promise.resolve()).then(() => {
        send({ type: "session_done" });
        if (client.readyState === WebSocket.OPEN)
          client.close(1000, "Recording stopped");
      });
    };

    const handleWhisperEvent = (event: WhisperEvent) => {
      switch (event.type) {
        case "ready":
          send({ type: "ready" });
          break;
        case "speech_started":
          speechActive = true;
          send({ type: "speech_started" });
          break;
        case "speech_stopped":
          speechActive = false;
          transcriptionPending += 1;
          send({ type: "speech_stopped" });
          break;
        case "transcript_delta": {
          const key = event.itemId ?? "";
          const delta = cleanTranscriptDelta((partialMarkers.get(key) ?? "") + event.text);
          if (delta.pending) partialMarkers.set(key, delta.pending);
          else partialMarkers.delete(key);
          if (delta.text) send({type:"transcript_delta", item_id:event.itemId, text:delta.text});
          break;
        }
        case "transcript_completed":
          partialMarkers.delete(event.itemId ?? "");
          if (event.text) {
            send({
              type: "transcript",
              item_id: event.itemId,
              text: event.text,
            });
            responder?.enqueue(event.text);
          }
          transcriptionPending = Math.max(0, transcriptionPending - 1);
          speechActive = false;
          maybeFinish();
          break;
        case "error":
          fail("Local Whisper returned a transcription error.");
          if (client.readyState === WebSocket.OPEN)
            client.close(1011, "Whisper session error");
          break;
      }
    };

    const configure = async (
      message: Extract<ClientMessage, { type: "configure" }>
    ): Promise<void> => {
      if (configured) {
        fail("Session is already configured.");
        return;
      }
      const configError = this.validateConfig(message);
      if (configError) {
        fail(configError);
        client.close(1008, "Invalid session settings");
        return;
      }
      if (!this.voice.isConfigured()) {
        fail("Set OPENROUTER_API_KEY in .env");
        client.close(1011, "OpenRouter is not configured");
        return;
      }

      let telegramSessionId: string | undefined;
      if (message.telegram_session_token) {
        const session = await this.telegramSessions.resolve(
          message.telegram_session_token
        );
        if (!session) {
          fail("Telegram session token is invalid or revoked.");
          client.close(1008, "Invalid Telegram session");
          return;
        }
        telegramSessionId = session.sessionId;
      }

      configured = true;
      const model = message.model?.trim() || this.config.openRouterModel;
      const systemPrompt =
        message.system_prompt?.trim() || DEFAULT_SYSTEM_PROMPT;
      responder = this.turnResponder.create(
        message.conversation ?? [],
        model,
        systemPrompt,
        send,
        abort.signal,
        telegramSessionId
      );
      whisper = this.whisperClient.connect();
      whisper.on("message", (data) => {
        const event = this.whisperClient.parseEvent(data.toString());
        if (event) handleWhisperEvent(event);
      });
      whisper.on("error", () => {
        console.warn(
          JSON.stringify({
            context: "RealtimeSession",
            event: "whisper_error",
            operation_id: operationId,
          })
        );
        fail("Local Whisper is unavailable.");
        if (client.readyState === WebSocket.OPEN)
          client.close(1011, "Whisper connection failed");
      });
      whisper.on("unexpected-response", (_request, response) => {
        console.warn(
          JSON.stringify({
            context: "RealtimeSession",
            event: "whisper_handshake_rejected",
            operation_id: operationId,
            status: response.statusCode,
          })
        );
        fail(
          `Whisper rejected the WebSocket connection (HTTP ${response.statusCode}).`
        );
        if (client.readyState === WebSocket.OPEN)
          client.close(1011, "Whisper handshake rejected");
      });
      whisper.on("close", (code) => {
        if (!abort.signal.aborted && !finishing) {
          console.warn(
            JSON.stringify({
              context: "RealtimeSession",
              event: "whisper_closed",
              operation_id: operationId,
              code,
            })
          );
          fail(
            `The connection to local Whisper closed (code ${code}).`
          );
          if (client.readyState === WebSocket.OPEN)
            client.close(1011, "Whisper closed unexpectedly");
        }
      });
    };

    client.on("message", (raw, isBinary) => {
      const message = this.parseMessage(raw.toString(), isBinary, fail);
      if (!message) return;
      if (
        message.type === "telegram.auth.status" ||
        message.type === "telegram.auth.send_code" ||
        message.type === "telegram.auth.verify_code" ||
        message.type === "telegram.auth.logout"
      ) {
        void this.telegramRealtime.handle(message, send);
        return;
      }
      if (message.type === "configure") {
        void configure(message).catch(() => {
          console.error(
            JSON.stringify({
              context: "RealtimeSession",
              event: "configure_failed",
              operation_id: operationId,
            })
          );
          fail("Failed to set up the session.");
          if (client.readyState === WebSocket.OPEN)
            client.close(1011, "Session configuration failed");
        });
        return;
      }
      if (message.type === "stop") {
        if (stopRequested) return;
        stopRequested = true;
        stopGraceTimer = setTimeout(() => {
          stopGracePassed = true;
          maybeFinish();
        }, 1500);
        forceStopTimer = setTimeout(() => {
          if (finishing) return;
          finishing = true;
          abort.abort();
          whisper?.close(1000, "Transcription timed out");
          void (responder?.idle() ?? Promise.resolve()).then(() => {
            fail("Transcription did not finish in time.");
            if (client.readyState === WebSocket.OPEN)
              client.close(1000, "Transcription timeout");
          });
        }, 60_000);
        return;
      }
      if (message.type === "tool.approval") {
        responder?.approve(message.id, message.approved);
        return;
      }
      if (message.type === "input.text") {
        if (!configured || !responder) {
          fail("Configure the session with a configure message first.");
          return;
        }
        responder.enqueue(message.text);
        return;
      }
      if (message.type === "input_audio_buffer.append") {
        const newTotal = this.forwardAudio(
          message.audio,
          configured,
          whisper,
          totalAudioBytes,
          client,
          fail
        );
        if (newTotal !== undefined) totalAudioBytes = newTotal;
      }
    });

    client.on("close", () => {
      this.clearTimers(stopGraceTimer, forceStopTimer);
      abort.abort();
      whisper?.close(1000, "Client disconnected");
    });
    client.on("error", () => {
      abort.abort();
      whisper?.close();
    });
  }

  private parseMessage(
    raw: string,
    isBinary: boolean,
    fail: (message: string) => void
  ): ClientMessage | undefined {
    if (isBinary) {
      fail("Expected JSON messages with PCM audio in base64.");
      return undefined;
    }
    let message: unknown;
    try {
      message = JSON.parse(raw);
    } catch {
      fail("Invalid JSON message.");
      return undefined;
    }
    if (
      !message ||
      typeof message !== "object" ||
      typeof (message as { type?: unknown }).type !== "string"
    ) {
      fail("Invalid JSON message.");
      return undefined;
    }
    const candidate = message as Record<string, unknown>;
    if (candidate.type === "configure") return candidate as ClientMessage;
    if (candidate.type === "stop") return { type: "stop" };
    if (candidate.type === "telegram.auth.status") {
      if (
        candidate.session_token !== undefined &&
        (typeof candidate.session_token !== "string" ||
          candidate.session_token.length > 128)
      ) {
        fail("Invalid Telegram session token.");
        return undefined;
      }
      return {
        type: "telegram.auth.status",
        ...(typeof candidate.session_token === "string"
          ? { session_token: candidate.session_token }
          : {}),
      };
    }
    if (candidate.type === "telegram.auth.send_code") {
      if (
        typeof candidate.phone !== "string" ||
        candidate.phone.length > 32
      ) {
        fail("Invalid phone number.");
        return undefined;
      }
      return { type: "telegram.auth.send_code", phone: candidate.phone };
    }
    if (candidate.type === "telegram.auth.verify_code") {
      if (
        typeof candidate.challenge_id !== "string" ||
        candidate.challenge_id.length > 128 ||
        typeof candidate.code !== "string" ||
        candidate.code.length > 16 ||
        (candidate.password !== undefined &&
          (typeof candidate.password !== "string" ||
            candidate.password.length > 256))
      ) {
        fail("Invalid Telegram authorization data.");
        return undefined;
      }
      return {
        type: "telegram.auth.verify_code",
        challenge_id: candidate.challenge_id,
        code: candidate.code,
        ...(typeof candidate.password === "string"
          ? { password: candidate.password }
          : {}),
      };
    }
    if (candidate.type === "telegram.auth.logout") {
      if (
        typeof candidate.session_token !== "string" ||
        candidate.session_token.length > 128
      ) {
        fail("Invalid Telegram session token.");
        return undefined;
      }
      return {
        type: "telegram.auth.logout",
        session_token: candidate.session_token,
      };
    }
    if (candidate.type === "input.text") {
      if (
        typeof candidate.text !== "string" ||
        !candidate.text.trim() ||
        candidate.text.length > 12_000
      ) {
        fail("Invalid command text.");
        return undefined;
      }
      return { type: "input.text", text: candidate.text.trim() };
    }
    if (candidate.type === "tool.approval") {
      if (
        typeof candidate.id !== "string" ||
        candidate.id.length > 256 ||
        typeof candidate.approved !== "boolean"
      ) {
        fail("Invalid confirmation response.");
        return undefined;
      }
      return {
        type: "tool.approval",
        id: candidate.id,
        approved: candidate.approved,
      };
    }
    if (candidate.type === "input_audio_buffer.append") {
      if (typeof candidate.audio !== "string") {
        fail("Invalid audio frame.");
        return undefined;
      }
      return { type: "input_audio_buffer.append", audio: candidate.audio };
    }
    fail("Unknown message type.");
    return undefined;
  }

  private validateConfig(
    message: Extract<ClientMessage, { type: "configure" }>
  ): string | undefined {
    if (
      message.model !== undefined &&
      (typeof message.model !== "string" || message.model.length > 160)
    )
      return "Invalid model ID.";
    if (
      message.telegram_session_token !== undefined &&
      (typeof message.telegram_session_token !== "string" ||
        message.telegram_session_token.length > 128)
    )
      return "Invalid Telegram session token.";
    if (
      message.system_prompt !== undefined &&
      (typeof message.system_prompt !== "string" ||
        message.system_prompt.length > 4000)
    )
      return "Model instruction is too long.";
    if (
      message.conversation !== undefined &&
      (!Array.isArray(message.conversation) ||
        message.conversation.length > 20 ||
        message.conversation.some(
          (item) =>
            !item ||
            !["user", "assistant"].includes(item.role) ||
            typeof item.content !== "string" ||
            item.content.length > 12_000
        ))
    )
      return "Invalid conversation history.";
    return undefined;
  }

  private forwardAudio(
    audio: string,
    configured: boolean,
    whisper: WebSocket | undefined,
    totalAudioBytes: number,
    client: WebSocket,
    fail: (message: string) => void
  ): number | undefined {
    if (!configured || !whisper || whisper.readyState !== WebSocket.OPEN) {
      fail("Whisper is not ready to accept audio yet.");
      return undefined;
    }
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(audio) || audio.length % 4 !== 0) {
      fail("Invalid audio frame format.");
      return undefined;
    }
    const byteCount = totalAudioBytes + Math.floor((audio.length * 3) / 4);
    if (byteCount > this.config.maxAudioBytes) {
      fail(
        `The recording exceeded the ${Math.floor(
          this.config.maxAudioBytes / (1024 * 1024)
        )} MB limit.`
      );
      client.close(1009, "Audio limit exceeded");
      return undefined;
    }
    whisper.send(JSON.stringify({ type: "input_audio_buffer.append", audio }));
    return byteCount;
  }

  private clearTimers(...timers: Array<NodeJS.Timeout | undefined>) {
    for (const timer of timers) if (timer) clearTimeout(timer);
  }
}
