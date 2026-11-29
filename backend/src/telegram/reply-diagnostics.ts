import { HttpException } from "@nestjs/common";

export function telegramCooldown(seconds:number) {
  return Object.assign(new HttpException({message:"Telegram rate limit; retry later",retry_after_seconds:seconds},429),{seconds});
}

// Provider error messages may contain request details. Only log stable error identifiers.
export function replyFailure(error:unknown) {
  const failure=error as {errorMessage?:string;code?:string;seconds?:number};
  const seconds=Number(failure?.seconds);
  const code=failure?.errorMessage ?? failure?.code ?? "";
  const message=error instanceof Error ? error.message : "";
  const status=error instanceof HttpException ? error.getStatus() : undefined;
  const reason=seconds>0 ? "telegram_flood_wait"
    : /^(?:[A-Z][A-Z0-9_]{1,63}|P[0-9]{4})$/.test(code) ? code
    : error instanceof HttpException ? message
    : /^OpenRouter returned HTTP [0-9]{3}$/.test(message) ? message
    : /^(?:TimeoutError|AbortError)$/.test(error instanceof Error ? error.name : "") ? "request_interrupted"
    : "unexpected_error";
  const cause=error instanceof Error && error.cause instanceof Error ? error.cause.message : "";
  const upstream=/^OpenRouter returned HTTP (\d{3})$/.exec(cause);
  return {reason,status,...(upstream && {upstream_status:Number(upstream[1])}),...(Number.isSafeInteger(seconds) && seconds>0 && {retry_after_seconds:seconds})};
}
