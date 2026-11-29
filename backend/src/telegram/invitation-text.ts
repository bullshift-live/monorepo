/** PostgreSQL text accepts Unicode scalar values and excludes NUL. */
export function invitationText(text: string, maxChars: number): string {
  return text.slice(0, maxChars).replace(/[\u0000\uD800-\uDFFF]/gu, "\uFFFD");
}
