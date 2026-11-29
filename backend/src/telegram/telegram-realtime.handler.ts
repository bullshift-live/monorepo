import { Injectable } from "@nestjs/common";
import type { ClientEvent, ClientMessage } from "../realtime/realtime.types";
import { TelegramClientService } from "./telegram-client.service";
import { TelegramSessionStore } from "./telegram-session.store";

type TelegramAuthMessage = Extract<
  ClientMessage,
  { type: `telegram.auth.${string}` }
>;

@Injectable()
export class TelegramRealtimeHandler {
  constructor(
    private readonly telegram: TelegramClientService,
    private readonly sessions: TelegramSessionStore
  ) {}

  async handle(message: TelegramAuthMessage, send: (event: ClientEvent) => void) {
    try {
      switch (message.type) {
        case "telegram.auth.status":
          {
            const session = message.session_token
              ? await this.sessions.resolve(message.session_token)
              : undefined;
            send({
              type: "telegram.auth.status",
              ...(await this.telegram.status(session?.sessionId)),
            });
          }
          return;
        case "telegram.auth.send_code": {
          const result = await this.telegram.sendCode(message.phone);
          send({
            type: "telegram.auth.code_sent",
            challenge_id: result.challengeId,
            delivery: result.delivery,
          });
          return;
        }
        case "telegram.auth.verify_code": {
          const result = await this.telegram.verifyCode(
            message.challenge_id,
            message.code,
            message.password
          );
          if (result.status === "password_required")
            send({
              type: "telegram.auth.password_required",
              challenge_id: message.challenge_id,
            });
          else
            send({
              type: "telegram.auth.authorized",
              session_token: result.sessionToken,
              user: result.user,
            });
          return;
        }
        case "telegram.auth.logout": {
          const session = await this.sessions.resolve(message.session_token);
          if (!session) throw new Error("Telegram session token is invalid");
          await this.telegram.disconnect(session.sessionId);
          send({ type: "telegram.auth.disconnected" });
          return;
        }
      }
    } catch (error) {
      send({
        type: "telegram.auth.error",
        message: error instanceof Error ? error.message : "Telegram error",
      });
    }
  }
}
