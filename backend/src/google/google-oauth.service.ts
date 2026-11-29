import { BadRequestException, ConflictException, Injectable, NotFoundException, UnauthorizedException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { AuthService } from "../auth/auth.service";
import type { Principal } from "../auth/auth.types";
import { DatabaseService } from "../database/database.service";
import { acceptsCalendarRead, GMAIL_SCOPES, CALENDAR_READ_SCOPE, CALENDAR_WRITE_SCOPE, GoogleProviderService, type GoogleAuthorization, type GoogleIdentity } from "./google-provider.service";
import { GoogleTokenCipher } from "./google-token-cipher";

type Purpose = "gmail" | "companion_gmail" | "companion_login" | "login" | "link" | "calendar" | "calendar_write";
type Flow = {
  id: string; purpose: Purpose; user_id: string | null; session_id: string | null;
  nonce: string; code_verifier: string; status: string; browser_hash: string;
  identity: GoogleIdentity | null; credentials: string | null; error: string | null;
};

@Injectable()
export class GoogleOAuthService {
  private readonly cipher = new GoogleTokenCipher();
  constructor(private readonly database: DatabaseService, private readonly auth: AuthService, private readonly provider: GoogleProviderService) {}

  async start(purpose: Purpose, principal?: Principal, browserSecret?: string, chooseAccount = false) {
    if (purpose !== "login" && purpose !== "companion_login" && (!principal || principal.kind !== "user")) throw new UnauthorizedException();
    const gmail = purpose === "gmail" || purpose === "companion_gmail";
    if (gmail || purpose === "calendar" || purpose === "calendar_write") this.cipher.assertConfigured();
    const state = randomBytes(32).toString("base64url");
    const pollToken = `gpl_${randomBytes(32).toString("base64url")}`;
    const nonce = randomBytes(32).toString("base64url");
    const browserToken = typeof browserSecret === "string" && /^[A-Za-z0-9_-]{43}$/.test(browserSecret) ? browserSecret : randomBytes(32).toString("base64url");
    const verifier = randomBytes(48).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const calendar = purpose === "calendar" || purpose === "calendar_write";
    let loginHint: string | undefined;
    if (principal && (gmail || calendar) && !chooseAccount) {
      const userId = principal.userId;
      const connection = gmail
        ? await this.database.gmailMailbox.findUnique({ where: { userId }, select: { googleSub: true } })
        : await this.database.googleConnection.findUnique({ where: { userId }, select: { googleSub: true } });
      loginHint = connection?.googleSub ?? (await this.database.authIdentity.findUnique({
        where: { userId_provider: { userId, provider: "google" } }, select: { subject: true },
      }))?.subject;
    }
    const url = this.provider.authorizationUrl(state, nonce, challenge, gmail ? "gmail" : purpose === "calendar_write" ? "write" : purpose === "calendar", loginHint);
    const expiresAt = new Date(Date.now() + 10 * 60_000);
    const id = randomUUID();
    await this.database.googleOAuthFlow.deleteMany({ where: { expiresAt: { lte: new Date() } } });
    await this.database.googleOAuthFlow.create({ data: {
      id, purpose, stateHash: this.hash(state), pollHash: this.hash(pollToken), userId: principal?.userId || null,
      sessionId: principal?.sessionId || null, nonce, codeVerifier: verifier, expiresAt, browserHash: this.hash(browserToken),
    } });
    return { authorization_url: url, flow_id: id, poll_token: pollToken, expires_at: expiresAt.toISOString(), poll_interval_ms: 3000, browserSecret: browserToken };
  }

  async callback(state: unknown, code: unknown, error: unknown, browserSecret?: string) {
    if (typeof state !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(state)) throw new BadRequestException("Invalid OAuth state");
    const stateHash = this.hash(state);
    const binding = await this.database.googleOAuthFlow.findUnique({ where: { stateHash }, select: { purpose: true } });
    const companion = binding?.purpose === "companion_login" || binding?.purpose === "companion_gmail";
    if (!companion && (!browserSecret || !/^[A-Za-z0-9_-]{43}$/.test(browserSecret))) {
      throw new UnauthorizedException("Sign in from the same browser where it was started");
    }
    const now = new Date();
    const claim = await this.database.googleOAuthFlow.updateMany({
      where: { stateHash, ...(companion ? { purpose: binding!.purpose } : { browserHash: this.hash(browserSecret!) }), status: "pending", expiresAt: { gt: now } },
      data: { status: "processing" },
    });
    if (!claim.count) throw new BadRequestException("OAuth flow expired or already used");
    const row = await this.database.googleOAuthFlow.findUnique({ where: { stateHash: this.hash(state) } });
    if (!row) throw new BadRequestException("OAuth flow expired or already used");
    const flow = this.toFlow(row);
    try {
      await this.assertSession(flow);
      if (error !== undefined) throw new BadRequestException("User did not grant Google access");
      if (typeof code !== "string" || !code || code.length > 4096) throw new BadRequestException("Google did not return an authorization code");
      const authorization = await this.provider.exchange(code, flow.code_verifier, flow.nonce);
      const calendar = flow.purpose === "calendar" || flow.purpose === "calendar_write";
      if (calendar && (flow.purpose === "calendar_write"
        ? !authorization.scopes.includes(CALENDAR_WRITE_SCOPE) : !acceptsCalendarRead(authorization.scopes))) {
        throw new BadRequestException("Required Google Calendar permission was not granted");
      }
      // Persist write access only after an explicit write consent flow.
      const gmail = flow.purpose === "gmail" || flow.purpose === "companion_gmail";
      if (gmail && !GMAIL_SCOPES.every(scope => authorization.scopes.includes(scope)))
        throw new BadRequestException("Required Gmail permissions were not granted");
      const scopes = flow.purpose === "calendar_write" ? [CALENDAR_WRITE_SCOPE] : [CALENDAR_READ_SCOPE];
      const credentials = calendar || gmail ? this.cipher.encrypt(JSON.stringify({ refreshToken: authorization.refreshToken, scopes: gmail ? GMAIL_SCOPES : scopes })) : null;
      // The external browser proves consent to the companion with a separate, single-use code.
      const receipt = companion ? randomBytes(6).toString("hex").toUpperCase() : undefined;
      const saved = await this.database.googleOAuthFlow.updateMany({
        where: { id: flow.id, status: "processing" },
        data: { status: "ready", identity: authorization.identity as object, credentials: receipt && gmail ? JSON.stringify({receipt: this.hash(receipt), credentials}) : receipt ? this.hash(receipt) : credentials, codeVerifier: "", nonce: "" },
      });
      return saved.count ? { status: "ready", ...(receipt && { receipt, mailbox: gmail }) } : { status: "error" };
    } catch {
      await this.database.googleOAuthFlow.updateMany({
        where: { id: flow.id, status: "processing" },
        data: { status: "error", error: "Google authorization is not complete. Start the connection again.", credentials: null, codeVerifier: "", nonce: "" },
      });
      return { status: "error" };
    }
  }

  async result(pollToken: unknown, authorization?: string, browserSecret?: string, receipt?: unknown, companionMailboxOnly=false) {
    if (typeof pollToken !== "string" || !/^gpl_[A-Za-z0-9_-]{43}$/.test(pollToken)) throw new BadRequestException("Invalid poll_token");
    const row = await this.database.googleOAuthFlow.findFirst({ where: { pollHash: this.hash(pollToken), expiresAt: { gt: new Date() } } });
    if (!row) throw new NotFoundException("OAuth flow not found or expired");
    const flow = this.toFlow(row);
    if (companionMailboxOnly && flow.purpose !== "companion_gmail") throw new NotFoundException("Mailbox flow unavailable");
    if (flow.purpose !== "companion_gmail") this.assertBrowser(flow, browserSecret);
    if (flow.purpose !== "login" && flow.purpose !== "companion_login") {
      const principal = await this.auth.resolve(authorization);
      if (principal.userId !== flow.user_id || principal.sessionId !== flow.session_id) throw new UnauthorizedException("OAuth flow belongs to another session");
      await this.assertSession(flow);
    }
    if (["pending", "processing"].includes(flow.status)) return { status: "pending" };
    if (flow.status === "error") return { status: "error", message: flow.error };
    if ((flow.purpose === "companion_login" || flow.purpose === "companion_gmail") && flow.status === "ready") {
      const envelope = flow.purpose === "companion_gmail" ? JSON.parse(flow.credentials!) : undefined;
      if (receipt === undefined) return { status: "pending" };
      const code = typeof receipt === "string" ? receipt.trim().replace(/[- ]/g, "").toUpperCase() : "";
      if (!/^[0-9A-F]{12}$/.test(code) || !flow.credentials || this.hash(code) !== (envelope?.receipt ?? flow.credentials)) {
        throw new UnauthorizedException("Invalid confirmation code");
      }
      if (envelope) flow.credentials = envelope.credentials;
    }
    const claimed = await this.database.googleOAuthFlow.updateMany({ where: { id: flow.id, status: "ready", expiresAt: { gt: new Date() } }, data: { status: "delivered", credentials: null, identity: Prisma.DbNull } });
    if (!claimed.count) return { status: "delivered" };
    if (!flow.identity) throw new ConflictException("Google identity is missing; start sign-in again");
    try {
      if (flow.purpose === "gmail" || flow.purpose === "companion_gmail") {
        await this.connectMailbox(flow);
        return {status: "connected", gmail: await this.gmailStatus(flow.user_id!)};
      }
      if (flow.purpose === "calendar" || flow.purpose === "calendar_write") {
        await this.connectCalendar(flow);
        return { status: "connected", google_calendar: await this.calendarStatus(flow.user_id!) };
      }
      const session = await this.auth.authenticateIdentity(flow.identity, flow.purpose === "link" ? flow.user_id! : undefined);
      return { status: "authorized", ...session };
    } catch (error) {
      await this.database.googleOAuthFlow.updateMany({ where: { id: flow.id, status: "delivered" }, data: { status: "error", error: "Failed to complete Google sign-in or linking. Check that the account is not linked to another user." } });
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")
        throw new ConflictException("Google account is already linked to a user");
      throw error;
    }
  }

  async gmailStatus(userId: string) {
    let configured = true;
    try { this.provider.configuration(); this.cipher.assertConfigured(); } catch { configured = false; }
    const mailbox = await this.database.gmailMailbox.findUnique({where:{userId},select:{email:true,revoked:true,knowledgeEnabled:true,knowledgeHistory:true,knowledgeFailures:true,
      _count:{select:{knowledgeItems:true}}}});
    return {configured, connected: !!mailbox && !mailbox.revoked, email: mailbox?.email ?? null,
      knowledge_enabled: mailbox?.knowledgeEnabled ?? false, knowledge_count:mailbox?._count.knowledgeItems ?? 0,
      knowledge_status:!mailbox?.knowledgeEnabled || mailbox.revoked ? "off" : mailbox.knowledgeFailures ? "retrying" : mailbox.knowledgeHistory ? "ready" : "indexing", reauthorization_required: mailbox?.revoked ?? false};
  }

  async setMailboxKnowledge(userId:string, enabled:unknown) {
    if (typeof enabled !== "boolean") throw new BadRequestException("Expected a boolean");
    const result = await this.database.gmailMailbox.updateMany({where:{userId,revoked:false},data:{knowledgeEnabled:enabled}});
    if (!result.count) throw new NotFoundException("Connect Gmail first");
    return this.gmailStatus(userId);
  }

  async disconnectMailbox(userId: string) {
    await this.database.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM app_users WHERE id=${userId}::uuid FOR UPDATE`;
      await tx.googleOAuthFlow.deleteMany({where:{userId,purpose:{in:["gmail","companion_gmail"]}}});
      await tx.gmailMailbox.deleteMany({where:{userId}});
    });
    return {connected:false};
  }

  private async connectMailbox(flow: Flow) {
    const userId = flow.user_id!;
    const {refreshToken} = JSON.parse(this.cipher.decrypt(flow.credentials!));
    const identity = flow.identity!;
    await this.database.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM app_users WHERE id=${userId}::uuid FOR UPDATE`;
      const active = await tx.googleOAuthFlow.findFirst({where:{id:flow.id,status:"delivered",
        expiresAt:{gt:new Date()},session:{userId,expiresAt:{gt:new Date()}}}});
      if (!active) throw new UnauthorizedException("Connection cancelled or session ended");
      const old = await tx.gmailMailbox.findUnique({where:{userId}});
      const encrypted = refreshToken ? this.cipher.encrypt(refreshToken) :
        old?.googleSub === identity.subject && !old.revoked ? old.refreshToken : undefined;
      if (!encrypted) throw new BadRequestException("Google did not provide offline mailbox access");
      if (old?.googleSub === identity.subject) {
        await tx.gmailMailbox.update({where:{id:old.id},data:{refreshToken:encrypted,revoked:false,email:identity.email!,due:new Date(),failures:0,claim:null}});
      } else {
        await tx.gmailMailbox.deleteMany({where:{userId}});
        await tx.gmailMailbox.create({data:{id:randomUUID(),userId,email:identity.email!,googleSub:identity.subject,refreshToken:encrypted}});
      }
    });
  }

  async calendarStatus(userId: string) {
    const row = await this.database.googleConnection.findUnique({ where: { userId } });
    let loginConfigured = true;
    try { this.provider.configuration(); } catch { loginConfigured = false; }
    let configured = loginConfigured;
    try { this.cipher.assertConfigured(); } catch { configured = false; }
    return {
      ...(row ? { connected: true, email: row.email, scopes: row.scopes, connected_at: row.connectedAt } : { connected: false }),
      login_configured: loginConfigured, configured, live_enabled: row?.liveEnabled ?? false, sync_status: row?.syncStatus ?? "idle",
      last_synced_at: row?.lastSyncedAt ?? null,
    };
  }

  async setCalendarLive(userId: string, enabled: unknown) {
    if (typeof enabled !== "boolean") throw new BadRequestException("enabled must be a boolean");
    const row = await this.database.googleConnection.findUnique({ where: { userId } });
    if (enabled && (!row || !acceptsCalendarRead(row.scopes))) throw new ConflictException("Connect Google Calendar first");
    if (row) await this.database.googleConnection.updateMany({
      where: { userId, googleSub: row.googleSub, OR: [{ liveEnabled: !enabled }, { livePreferenceSet: false }] },
      data: { livePreferenceSet: true, liveEnabled: enabled, liveDue: new Date(), liveClaim: null, livePage: null,
        liveCursor: null, liveWindow: null, liveReconciling: false },
    });
    return this.calendarStatus(userId);
  }

  async disconnectCalendar(userId: string) {
    await this.database.$transaction(async (tx) => {
      await tx.googleOAuthFlow.deleteMany({ where: { userId, purpose: { in: ["calendar", "calendar_write"] } } });
      await tx.googleConnection.deleteMany({ where: { userId } });
    });
    return { connected: false };
  }

  private async connectCalendar(flow: Flow) {
    const credentials = JSON.parse(this.cipher.decrypt(flow.credentials!)) as Pick<GoogleAuthorization, "refreshToken" | "scopes">;
    const userId = flow.user_id!;
    const identity = flow.identity!;
    await this.database.$transaction(async (tx) => {
      const [owner] = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "app_users" WHERE "id"=${userId}::uuid FOR UPDATE
      `;
      const [session] = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "app_sessions"
        WHERE "id"=${flow.session_id}::uuid AND "user_id"=${userId}::uuid AND "expires_at">NOW() FOR UPDATE
      `;
      const [active] = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "google_oauth_flows"
        WHERE "id"=${flow.id}::uuid AND "status"='delivered' AND "expires_at">NOW() FOR UPDATE
      `;
      if (!owner || !session || !active) throw new UnauthorizedException("Connection cancelled or session ended");
      const old = await tx.googleConnection.findUnique({ where: { userId } });
      const refresh = credentials.refreshToken ? this.cipher.encrypt(credentials.refreshToken)
        : old?.googleSub === identity.subject && (flow.purpose !== "calendar_write" ||
          Array.isArray(old.scopes) && old.scopes.includes(CALENDAR_WRITE_SCOPE)) ? old.refreshToken : undefined;
      if (!refresh) throw new BadRequestException("Google did not issue a refresh token. Reconnect and grant access.");
      const signIn = await tx.authIdentity.findUnique({ where: { userId_provider: { userId, provider: "google" } }, select: { subject: true } });
      if (!signIn) await this.auth.linkIdentityInTransaction(tx, userId, identity);
      await tx.googleConnection.upsert({ where: { userId }, create: {
        userId, googleSub: identity.subject, email: identity.email || null, livePreferenceSet: true,
        refreshToken: refresh, scopes: credentials.scopes,
      }, update: {
        googleSub: identity.subject, email: identity.email || null, refreshToken: refresh, scopes: credentials.scopes,
        connectedAt: new Date(), syncStatus: "idle", liveClaim: null, liveDue: new Date(),
        ...(old?.googleSub !== identity.subject && { calendarNotBefore: null, livePreferenceSet: true, liveEnabled: false, livePage: null, liveCursor: null,
          liveWindow: null, lastSyncedAt: null, liveReconciling: false }),
      } });
    });
  }

  private async assertSession(flow: Flow) {
    if (flow.purpose === "login" || flow.purpose === "companion_login") return;
    const session = await this.database.appSession.findFirst({ where: { id: flow.session_id!, userId: flow.user_id!, expiresAt: { gt: new Date() } }, select: { id: true } });
    if (!session) throw new UnauthorizedException("The session that started the Google connection has ended");
  }

  private assertBrowser(flow: Flow, browserSecret?: string) {
    if (!browserSecret || !/^[A-Za-z0-9_-]{43}$/.test(browserSecret) || !flow.browser_hash ||
      !timingSafeEqual(Buffer.from(this.hash(browserSecret)), Buffer.from(flow.browser_hash)))
      throw new UnauthorizedException("Sign in from the same browser where it was started");
  }

  private toFlow(row: {
    id: string; purpose: string; userId: string | null; sessionId: string | null; nonce: string; codeVerifier: string;
    status: string; browserHash: string; identity: Prisma.JsonValue; credentials: string | null; error: string | null;
  }): Flow {
    return { id: row.id, purpose: row.purpose as Purpose, user_id: row.userId, session_id: row.sessionId, nonce: row.nonce,
      code_verifier: row.codeVerifier, status: row.status, browser_hash: row.browserHash,
      identity: row.identity as GoogleIdentity | null, credentials: row.credentials, error: row.error };
  }

  private hash(value: string) { return createHash("sha256").update(value).digest("hex"); }
}
