import type { ChatMessage } from "../llm/chat.types";

export type ClientMessage =
  | {
      type: "configure";
      model?: string;
      system_prompt?: string;
      conversation?: ChatMessage[];
      telegram_session_token?: string;
    }
  | { type: "input_audio_buffer.append"; audio: string }
  | { type: "input.text"; text: string }
  | { type: "tool.approval"; id: string; approved: boolean }
  | { type: "telegram.auth.status"; session_token?: string }
  | { type: "telegram.auth.send_code"; phone: string }
  | {
      type: "telegram.auth.verify_code";
      challenge_id: string;
      code: string;
      password?: string;
    }
  | { type: "telegram.auth.logout"; session_token: string }
  | { type: "stop" };

export type ClientEvent = {
  type: string;
  [key: string]: unknown;
};
