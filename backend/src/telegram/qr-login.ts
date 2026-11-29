import { Api, TelegramClient } from "teleproto";
import { StringSession } from "teleproto/sessions";

export async function exportQr(client: TelegramClient<StringSession>, apiId: number, apiHash: string, abortSignal?: AbortSignal) {
  const options = {timeout: 20_000, abortSignal};
  try {
    let result = await client.invoke(new Api.auth.ExportLoginToken({apiId, apiHash, exceptIds: []}), undefined, options);
    if (result instanceof Api.auth.LoginTokenMigrateTo) {
      await client._switchDC(result.dcId);
      result = await client.invoke(new Api.auth.ImportLoginToken({token: result.token}), undefined, options);
    }
    if (result instanceof Api.auth.LoginTokenSuccess) return {status: "authorized"} as const;
    if (result instanceof Api.auth.LoginToken) {
      return {status: "pending", url: "tg://login?token=" + result.token.toString("base64url"),
        expires_at: result.expires * 1000} as const;
    }
    throw new Error("Unexpected Telegram login response");
  } catch (error) {
    if ((error as {errorMessage?: string})?.errorMessage === "SESSION_PASSWORD_NEEDED") {
      return {status: "password_required"} as const;
    }
    throw error;
  }
}
