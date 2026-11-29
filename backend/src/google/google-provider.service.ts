import { BadGatewayException, Injectable, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import { OAuth2Client } from "google-auth-library";

export const GMAIL_SCOPES = ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.send"];
export const CALENDAR_READ_SCOPE = "https://www.googleapis.com/auth/calendar.events.readonly";
export const CALENDAR_WRITE_SCOPE = "https://www.googleapis.com/auth/calendar.events.owned";
export function acceptsCalendarRead(scopes: unknown): boolean {
  return Array.isArray(scopes) && (scopes.includes(CALENDAR_READ_SCOPE) || scopes.includes(CALENDAR_WRITE_SCOPE));
}
export type GoogleIdentity = { provider: "google"; subject: string; name: string; email?: string };
export type GoogleAuthorization = { identity: GoogleIdentity; refreshToken?: string; scopes: string[] };
type CalendarProviderResult<T> =
  | { status: "ready"; value: T }
  | { status: "reauthorization_required" }
  | { status: "unavailable"; retryAfterMs?: number };

function unavailable(response: Response, quotaExceeded = response.status === 429): { status: "unavailable"; retryAfterMs?: number } {
  const fallback = quotaExceeded ? { status: "unavailable", retryAfterMs: 30_000 } as const : { status: "unavailable" } as const;
  const header = response.headers.get("retry-after")?.trim();
  if (!header) return fallback;
  const now = Date.now();
  const serverTime = Date.parse(response.headers.get("date") ?? "");
  const delay = /^\d+$/.test(header) ? Number(header) * 1000 :
    /^[a-z]/i.test(header) ? Date.parse(header) - (Number.isFinite(serverTime) ? serverTime : now) : NaN;
  if (!Number.isFinite(delay) || delay <= 0) return fallback;
  return { status: "unavailable", retryAfterMs: Math.min(delay, Date.UTC(9999, 0, 1) - now) };
}

const EVENT_FIELDS = "id,summary,start,end,status,updated,organizer(email,self),attendees(email,self,resource,responseStatus)";
const LIVE_EVENT_FIELDS = EVENT_FIELDS + ",hangoutLink,conferenceData/conferenceSolution/key/type,extendedProperties/private";
const CALENDAR_REQUEST_TIMEOUT_MS = 4_000;

@Injectable()
export class GoogleProviderService {
  configuration() {
    const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
    const redirectUri = process.env.GOOGLE_REDIRECT_URI?.trim();
    if (!clientId || !clientSecret || !redirectUri)
      throw new ServiceUnavailableException("Google OAuth is not configured");
    let uri: URL;
    try { uri = new URL(redirectUri); } catch { throw new ServiceUnavailableException("Invalid GOOGLE_REDIRECT_URI"); }
    if (uri.username || uri.password || uri.search || uri.hash ||
      !(uri.protocol === "https:" || (uri.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(uri.hostname))))
      throw new ServiceUnavailableException("GOOGLE_REDIRECT_URI requires HTTPS (HTTP is allowed only for localhost)");
    return { clientId, clientSecret, redirectUri };
  }

  authorizationUrl(state: string, nonce: string, codeChallenge: string, calendar: boolean | "write" | "gmail", loginHint?: string) {
    const config = this.configuration();
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.search = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: config.redirectUri,
      response_type: "code",
      scope: ["openid", "email", "profile", ...(calendar === "gmail" ? GMAIL_SCOPES : calendar ? [calendar === "write" ? CALENDAR_WRITE_SCOPE : CALENDAR_READ_SCOPE] : [])].join(" "),
      state, nonce,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      access_type: calendar ? "offline" : "online",
      prompt: calendar && loginHint ? "consent" : calendar ? "consent select_account" : "select_account",
      ...(calendar && loginHint && { login_hint: loginHint }),
    }).toString();
    return url.toString();
  }

  async exchange(code: string, verifier: string, nonce: string): Promise<GoogleAuthorization> {
    const config = this.configuration();
    let data: Record<string, unknown>;
    try {
      const response = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ code, code_verifier: verifier, client_id: config.clientId, client_secret: config.clientSecret,
          redirect_uri: config.redirectUri, grant_type: "authorization_code" }),
        redirect: "error", signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new Error("Token exchange rejected");
      data = await response.json() as Record<string, unknown>;
    } catch {
      throw new BadGatewayException("Failed to verify Google sign-in. Start authorization again.");
    }
    if (typeof data.id_token !== "string") throw new UnauthorizedException("Google did not confirm the user");
    const client = new OAuth2Client({ clientId: config.clientId, clientSecret: config.clientSecret, redirectUri: config.redirectUri });
    client.transporter.defaults.timeout = 15000;
    client.transporter.defaults.retry = false;
    try {
      const ticket = await client.verifyIdToken({ idToken: data.id_token, audience: config.clientId });
      const payload = ticket.getPayload();
      if (!payload || !payload.sub || payload.nonce !== nonce || !payload.email_verified || !payload.email ||
        !["accounts.google.com", "https://accounts.google.com"].includes(payload.iss))
        throw new Error("Invalid Google identity");
      return {
        identity: { provider: "google", subject: payload.sub, name: (payload.name || payload.email).slice(0, 120), email: payload.email },
        refreshToken: typeof data.refresh_token === "string" ? data.refresh_token : undefined,
        scopes: typeof data.scope === "string" ? data.scope.split(/\s+/).filter(Boolean) : [],
      };
    } catch {
      throw new UnauthorizedException("Google ID token failed verification");
    }
  }

  async refreshCalendarAccess(refreshToken: string, write: boolean | "gmail" = false): Promise<CalendarProviderResult<string>> {
    try {
      const { clientId, clientSecret } = this.configuration();
      const response = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: "refresh_token" }),
        redirect: "error",
        signal: AbortSignal.timeout(CALENDAR_REQUEST_TIMEOUT_MS),
      });
      if (response.status === 429 || response.status >= 500) return unavailable(response);
      const data = await response.json() as { error?: unknown; access_token?: unknown; scope?: unknown };
      if (!response.ok) return data.error === "invalid_grant" ? { status: "reauthorization_required" } : unavailable(response);
      const scopes = typeof data.scope === "string" ? data.scope.split(/\s+/) : null;
      if (scopes && !(write === "gmail" ? GMAIL_SCOPES.every(scope => scopes.includes(scope)) : write ? scopes.includes(CALENDAR_WRITE_SCOPE) : acceptsCalendarRead(scopes)))
        return { status: "reauthorization_required" };
      if (typeof data.access_token !== "string" || !data.access_token) return { status: "unavailable" };
      return { status: "ready", value: data.access_token };
    } catch {
      return { status: "unavailable" };
    }
  }

  async listPrimaryCalendarEvents(accessToken: string, query: URLSearchParams): Promise<
    CalendarProviderResult<Record<string, unknown>> | { status: "invalid_page_token" }
  > {
    const url = new URL("https://www.googleapis.com/calendar/v3/calendars/primary/events");
    url.search = query.toString();
    url.searchParams.set("singleEvents", "true");
    url.searchParams.set("orderBy", "startTime");
    url.searchParams.set("showDeleted", "false");
    url.searchParams.set("fields", `timeZone,nextPageToken,items(${EVENT_FIELDS})`);
    const response = await this.calendarRequest(accessToken, url);
    return response.status === "not_found" || response.status === "conflict" ? { status: "unavailable" } : response;
  }

  async syncPrimaryCalendar(accessToken: string, query: URLSearchParams) {
    const url = new URL("https://www.googleapis.com/calendar/v3/calendars/primary/events");
    url.search = query.toString();
    url.searchParams.set("maxResults", "50");
    url.searchParams.set("singleEvents", "true");
    url.searchParams.set("showDeleted", "true");
    url.searchParams.set("fields", `timeZone,nextSyncToken,nextPageToken,items(${LIVE_EVENT_FIELDS})`);
    return this.calendarRequest(accessToken, url);
  }

  async getPrimaryCalendarEvent(accessToken: string, eventId: string): Promise<
    CalendarProviderResult<Record<string, unknown>> | { status: "not_found" }
  > {
    const url = new URL("https://www.googleapis.com/calendar/v3/calendars/primary/events/" + encodeURIComponent(eventId));
    url.searchParams.set("fields", LIVE_EVENT_FIELDS);
    const response = await this.calendarRequest(accessToken, url);
    return response.status === "invalid_page_token" || response.status === "conflict" ? { status: "unavailable" } : response;
  }

  async insertPrimaryCalendarEvent(accessToken: string, event: {
    id: string; summary: string; start: {dateTime: string}; end: {dateTime: string};
    extendedProperties: {private: {voiceMeetingId: string}};
  }): Promise<CalendarProviderResult<Record<string, unknown>> | { status: "conflict" }> {
    const url = new URL("https://www.googleapis.com/calendar/v3/calendars/primary/events");
    url.searchParams.set("sendUpdates", "none");
    url.searchParams.set("fields", "id,status,summary,start,end,extendedProperties/private");
    const response = await this.calendarRequest(accessToken, url, event);
    return response.status === "invalid_page_token" || response.status === "not_found" ? { status: "unavailable" } : response;
  }

  private async calendarRequest(accessToken: string, url: URL, event?: object): Promise<
    CalendarProviderResult<Record<string, unknown>> | { status: "not_found" } | { status: "invalid_page_token" } | { status: "conflict" }
  > {
    try {
      const response = await fetch(url, {
        ...(event && { method: "POST", body: JSON.stringify(event) }),
        headers: { Authorization: `Bearer ${accessToken}`, ...(event && { "Content-Type": "application/json" }) },
        redirect: "error",
        signal: AbortSignal.timeout(CALENDAR_REQUEST_TIMEOUT_MS),
      });
      if (response.status === 401) return { status: "reauthorization_required" };
      if (response.status === 409) return { status: "conflict" };
      if ((response.status === 400 || response.status === 410) && (url.searchParams.has("pageToken") || url.searchParams.has("syncToken"))) return { status: "invalid_page_token" };
      if (response.status === 404 || response.status === 410) return { status: "not_found" };
      if (response.status === 403) {
        const { error } = await response.json() as { error?: { errors?: { reason?: string }[]; details?: { reason?: string }[] } };
        if (error?.errors?.some(({ reason }) => reason === "insufficientPermissions") ||
            error?.details?.some(({ reason }) => reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT"))
          return { status: "reauthorization_required" };
        if (error?.errors?.some(({ reason }) => reason === "rateLimitExceeded" || reason === "userRateLimitExceeded"))
          return unavailable(response, true);
      }
      if (!response.ok) return unavailable(response);
      return { status: "ready", value: await response.json() as Record<string, unknown> };
    } catch {
      return { status: "unavailable" };
    }
  }
}
