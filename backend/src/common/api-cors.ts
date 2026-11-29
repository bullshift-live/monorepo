import type { Request } from "express";

const methods = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
const allowedHeaders = ["Content-Type", "Authorization", "X-Telegram-Session"];
const bearerNamespaces = [
  "/api/me", "/api/meetings", "/api/people", "/api/commitments", "/api/knowledge", "/api/memory/threads",
  "/api/meeting-suggestions", "/api/glasses/notification-preferences", "/api/glasses/gmail-notifications",
  "/api/glasses/telegram-notifications", "/api/integrations/telegram", "/api/integrations/mcp/connections",
  "/api/telegram/contacts", "/api/telegram/voice-samples",
];
const bearerPaths = new Set([
  "/api/auth/logout", "/api/auth/browser-handoff", "/api/workspace/events",
  "/api/integrations/google-calendar", "/api/integrations/google-calendar/status", "/api/integrations/google-calendar/live",
  "/api/integrations/google-calendar/events", "/api/integrations/google/calendar/select", "/api/integrations/google/drive/config",
  // Companion Gmail starts with Bearer authorization and completes with a receipt from the system browser.
  "/api/integrations/google/gmail", "/api/integrations/google/gmail/labels", "/api/integrations/google/gmail/knowledge",
  "/api/integrations/google/gmail/start", "/api/integrations/google/gmail/companion-result",
  "/api/integrations/notion", "/api/integrations/notion/start", "/api/integrations/notion/complete",
]);

function isLoopback(origin: string) {
  const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(origin)?.[1];
  return port !== undefined && Number(port) <= 65535;
}

export function apiCorsOptions(request: Pick<Request, "path" | "method" | "headers">, origins: readonly string[]) {
  const { origin } = request.headers;
  const options = { methods, allowedHeaders, exposedHeaders: ["X-Request-ID"] };
  if (origin && origins.includes(origin)) return { ...options, origin, credentials: true };

  const denied = { ...options, origin: false as const, credentials: false };
  if (!origin || !isLoopback(origin)) return denied;

  const preflight = request.method === "OPTIONS";
  const method = preflight ? request.headers["access-control-request-method"] : request.method;
  if (typeof method !== "string" || method === "OPTIONS" || !methods.includes(method)) return denied;
  const path = request.path.toLowerCase().replace(/\/+$/, "");
  if (path === "/api/auth/browser-handoff/claim" && method === "POST") {
    return { ...options, origin, credentials: false };
  }
  if (!bearerPaths.has(path) && !bearerNamespaces.some(prefix => path === prefix || path.startsWith(prefix + "/"))) {
    return denied;
  }

  // Preflight carries the proposed header name. The route's guard validates the real token.
  const requestedHeaders = request.headers["access-control-request-headers"];
  const bearerRequest = preflight
    ? typeof requestedHeaders === "string" && requestedHeaders.split(",").some(header => header.trim().toLowerCase() === "authorization")
    : /^Bearer \S+$/i.test(request.headers.authorization ?? "");
  return bearerRequest ? { ...options, origin, credentials: false } : denied;
}
