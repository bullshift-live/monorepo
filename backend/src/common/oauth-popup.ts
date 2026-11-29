import { createHash } from "node:crypto";
import type { Response } from "express";

const script = "window.close();";
const hash = createHash("sha256").update(script).digest("base64");

export function closeOAuthPopup(response: Response): string {
  response.set("Content-Security-Policy", `default-src 'none'; script-src 'sha256-${hash}'; frame-ancestors 'none'`);
  return `<script>${script}</script>`;
}
