import { cleanTranscript } from "./clean-transcript";
import { Injectable } from "@nestjs/common";
import WebSocket from "ws";
import { AppConfigService } from "../config/app-config.service";
import type { WhisperEvent } from "./whisper.types";

@Injectable()
export class WhisperRealtimeClient {
  constructor(private readonly config: AppConfigService) {}

  connect(): WebSocket {
    const endpoint =
      this.config.whisperBaseUrl.replace(/^http/, "ws") + "/realtime";
    const url = new URL(endpoint);
    url.searchParams.set("model", this.config.whisperModel);
    url.searchParams.set("intent", "transcription");

    const socket = new WebSocket(url, {
      handshakeTimeout: this.config.whisperHandshakeTimeoutMs,
      perMessageDeflate: false,
    });
    socket.on("open", () => {
      socket.send(
        JSON.stringify({
          type: "session.update",
          session: {
            // Speaches uses PCM16 by default and rejects configuring this field.
            input_audio_transcription: { model: this.config.whisperModel },
            turn_detection: {
              type: "server_vad",
              threshold: 0.6,
              prefix_padding_ms: 0,
              silence_duration_ms: 700,
              create_response: false,
            },
          },
        })
      );
    });
    return socket;
  }

  parseEvent(raw: string): WhisperEvent | undefined {
    let event: any;
    try {
      event = JSON.parse(raw);
    } catch {
      return undefined;
    }

    switch (event.type) {
      case "session.updated":
        return { type: "ready" };
      case "input_audio_buffer.speech_started":
        return { type: "speech_started" };
      case "input_audio_buffer.speech_stopped":
        return { type: "speech_stopped" };
      case "conversation.item.input_audio_transcription.delta":
        return {
          type: "transcript_delta",
          itemId: event.item_id,
          text: event.delta ?? "",
        };
      case "conversation.item.input_audio_transcription.completed":
        return {
          type: "transcript_completed",
          itemId: event.item_id,
          text:
            typeof event.transcript === "string" ? cleanTranscript(event.transcript) : "",
        };
      case "error":
        return {
          type: "error",
          message: event.error?.message || "Local transcription error",
        };
      default:
        return undefined;
    }
  }
}
