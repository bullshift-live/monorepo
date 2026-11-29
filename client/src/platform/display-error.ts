export function displayError(cause: unknown, fallback: string): string {
  const message = cause instanceof Error ? cause.message : cause
  if (typeof message !== "string" || !message.trim() || /\p{Script=Cyrillic}/u.test(message)) return fallback
  return message
}
