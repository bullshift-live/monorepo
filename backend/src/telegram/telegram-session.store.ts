import { observeStage } from "../common/metrics";
import { telegramCooldown } from "./reply-diagnostics";
import type { TelegramReadQueue, DialogReadJob } from "./telegram-read-queue";
import { telegramApiQueue } from "./telegram-api-queue";
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  ForbiddenException,
  ConflictException,
  UnauthorizedException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { createHash, createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Peer } from "./telegram-context-page";
import { AuthService } from "../auth/auth.service";
import { DatabaseService } from "../database/database.service";

export class TelegramCredentialUnreadable extends ConflictException {
  constructor() { super("Reconnect Telegram"); }
}

export type TelegramUserInfo = {
  id: string;
  username?: string;
  firstName?: string;
};

export type StoredTelegramSession = {
  sessionId: string;
  telegramSession: string;
  user: TelegramUserInfo;
};

export type CreatedTelegramSession = StoredTelegramSession & {
  token: string;
};

type ChallengeData = { phone: string; phoneCodeHash: string; session: string } | { qrExpiresAt: number; session: string };
type Claim = { id: string; token: string };
export type StoredDialog = {
  id: string; title: string; username?: string; type: "user" | "group" | "channel" | "chat";
  peer: Peer; offsetId: number; offsetDate: number;
};

export type DialogPage = { dialogs: Pick<StoredDialog,"id"|"title"|"username"|"type">[]; next_cursor: string|null };
export type ContactPage = {contacts:{id:string;name:string}[]};

type EncryptedValue = {
  ciphertext: Buffer;
  iv: Buffer;
  authTag: Buffer;
};

@Injectable()
export class TelegramSessionStore implements TelegramReadQueue, OnModuleInit, OnModuleDestroy {
  private encryptionKey?: Buffer;
  private expiryTimer?: NodeJS.Timeout;
  private cleanup?: Promise<void>;
  private readonly logger = new Logger(TelegramSessionStore.name);

  get apiQueue() { return telegramApiQueue(this.database); }

  constructor(private readonly database: DatabaseService, private readonly auth?: AuthService) {}

  isConfigured() {
    return Boolean(this.encryptionKey);
  }

  async onModuleInit(): Promise<void> {
    const encryptionKey = process.env.TELEGRAM_SESSION_ENCRYPTION_KEY?.trim();
    this.encryptionKey = encryptionKey
      ? this.readEncryptionKey(encryptionKey)
      : undefined;
    await this.database.$connect();
    if (this.encryptionKey) {
      this.expiryTimer = setInterval(() => {
        this.cleanup ??= this.purgeExpired().catch(() => this.logger.warn("Telegram selector cleanup will retry"))
          .finally(() => { this.cleanup = undefined; });
      }, 60_000);
      this.expiryTimer.unref();
    }
  }

  async create(
    telegramSession: string,
    user: TelegramUserInfo,
    ownerId?: string,
    generation?: number,
    claim?: Claim,
  ): Promise<CreatedTelegramSession> {
    if (!telegramSession) throw new Error("Telegram session must not be empty");
    const sessionId = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const encrypted = this.encrypt(telegramSession);
    const data = {
      id: sessionId, tokenHash: Uint8Array.from(this.hashToken(token)), sessionCiphertext: Uint8Array.from(encrypted.ciphertext),
      sessionIv: Uint8Array.from(encrypted.iv), sessionAuthTag: Uint8Array.from(encrypted.authTag), telegramUser: user as object,
    };
    await this.database.$transaction(async tx => {
      if (claim) {
        const consumed = await tx.$executeRaw`DELETE FROM telegram_login_challenges WHERE id=${claim.id}::uuid
          AND lease=${claim.token}::uuid AND expires_at>clock_timestamp() AND lease_until>clock_timestamp()
          AND owner_id IS NOT DISTINCT FROM ${ownerId ?? null}::uuid`;
        if (!consumed) throw new ConflictException("Telegram authorization expired or changed");
      }
      if (ownerId) {
        const [account] = await tx.$queryRaw<{ generation: number }[]>`SELECT personal_telegram_generation AS generation
          FROM app_users WHERE id=${ownerId}::uuid FOR UPDATE`;
        if (generation !== undefined && generation !== account?.generation) throw new ConflictException("Telegram authorization was superseded");
        if (!this.auth) throw new Error("Account authentication unavailable");
        await this.auth.linkIdentityInTransaction(tx, ownerId, {
          provider: "telegram", subject: user.id, name: user.firstName || user.username || user.id,
        });
        // Replacing an old session also removes its background grants and leases.
        await tx.$executeRaw`DELETE FROM telegram_sessions WHERE app_owner_id=${ownerId}::uuid OR telegram_user->>'id'=${user.id}`;
        await tx.telegramSession.create({ data });
        await tx.$executeRaw`UPDATE telegram_sessions SET app_owner_id=${ownerId}::uuid WHERE id=${sessionId}::uuid`;
        await tx.$executeRaw`UPDATE app_users SET personal_telegram_enabled=true, personal_telegram_generation=personal_telegram_generation+1 WHERE id=${ownerId}::uuid`;
      } else {
        await tx.telegramSession.create({ data });
      }
    });
    return { sessionId, token, telegramSession, user };
  }

  private async purgeExpired() {
    await this.database.$executeRaw`DELETE FROM telegram_dialog_read_jobs WHERE expires_at<=statement_timestamp()`;
    let deleted: number;
    do {
      deleted = await this.database.$executeRaw`DELETE FROM telegram_login_challenges WHERE id IN (
      SELECT id FROM telegram_login_challenges WHERE expires_at<=now() ORDER BY expires_at LIMIT 1000 FOR UPDATE SKIP LOCKED)`;
    } while (this.expiryTimer && deleted === 1000);
    do {
      deleted = await this.database.$executeRaw`DELETE FROM telegram_dialog_previews WHERE (session_id,chat_id) IN (
      SELECT session_id,chat_id FROM telegram_dialog_previews WHERE expires_at<=now()
      ORDER BY expires_at LIMIT 2000 FOR UPDATE SKIP LOCKED)`;
    } while (this.expiryTimer && deleted === 2000);
  }

  async startChallenge(login: ChallengeData, ownerId?: string, generation?: number) {
    if (!login.session) throw new Error("Telegram session must not be empty");
    const id = randomUUID();
    const sealed = this.seal(login, `login:${id}`);
    await this.database.$executeRaw`INSERT INTO telegram_login_challenges(id,owner_id,generation,sealed)
      VALUES(${id}::uuid,${ownerId ?? null}::uuid,${generation ?? null},${sealed})`;
    return id;
  }

  async claimChallenge(id: string, ownerId?: string) {
    if (!this.isUuid(id)) throw new Error("Invalid Telegram authorization");
    const token = randomUUID();
    const [row] = await this.database.$queryRaw<{sealed:Buffer;generation:number|null;password_required:boolean}[]>`
      UPDATE telegram_login_challenges c SET lease=${token}::uuid, lease_until=clock_timestamp()+interval '2 minutes'
      WHERE c.id=${id}::uuid AND c.owner_id IS NOT DISTINCT FROM ${ownerId ?? null}::uuid AND c.expires_at>clock_timestamp()
        AND (c.lease_until IS NULL OR c.lease_until<=clock_timestamp())
        AND (c.generation IS NULL OR EXISTS (SELECT 1 FROM app_users u WHERE u.id=c.owner_id AND u.personal_telegram_generation=c.generation))
      RETURNING sealed,generation,password_required`;
    if (!row) throw new ConflictException("Telegram authorization expired, busy or superseded");
    return { ...this.unseal<ChallengeData>(row.sealed, `login:${id}`), claim:{id,token},
      generation:row.generation ?? undefined, passwordRequired:row.password_required };
  }

  async updateQrChallenge(claim: Claim, login: ChallengeData, passwordRequired: boolean) {
    const sealed = this.seal(login, `login:${claim.id}`);
    const count = await this.database.$executeRaw`UPDATE telegram_login_challenges SET sealed=${sealed},
      password_required=${passwordRequired} WHERE id=${claim.id}::uuid AND lease=${claim.token}::uuid
      AND lease_until>clock_timestamp() AND expires_at>clock_timestamp()`;
    if (!count) throw new ConflictException("Telegram authorization expired or changed");
  }

  async cancelChallenge(id: string, ownerId: string) {
    await this.database.$executeRaw`DELETE FROM telegram_login_challenges WHERE id=${id}::uuid AND owner_id=${ownerId}::uuid`;
  }

  async requireChallengePassword(claim: Claim) {
    const count = await this.database.$executeRaw`UPDATE telegram_login_challenges SET password_required=true
      WHERE id=${claim.id}::uuid AND lease=${claim.token}::uuid AND lease_until>clock_timestamp() AND expires_at>clock_timestamp()`;
    if (!count) throw new ConflictException("Telegram authorization expired");
  }

  async releaseChallenge(claim: Claim) {
    await this.database.$executeRaw`UPDATE telegram_login_challenges SET lease=NULL,lease_until=NULL
      WHERE id=${claim.id}::uuid AND lease=${claim.token}::uuid`;
  }

  async rememberDialogs(sessionId: string, rows: StoredDialog[]) {
    if (!rows.length) return;
    const data = rows.map(row => ({ id:row.id, sealed:this.seal(row,`dialog:${sessionId}:${row.id}`).toString("base64") }));
    await this.database.$executeRaw`INSERT INTO telegram_dialog_previews(session_id,chat_id,sealed,expires_at)
      SELECT ${sessionId}::uuid,d.id,decode(d.sealed,'base64'),now()+interval '20 minutes'
      FROM jsonb_to_recordset(${JSON.stringify(data)}::jsonb) AS d(id text,sealed text)
      ON CONFLICT(session_id,chat_id) DO UPDATE SET sealed=excluded.sealed,expires_at=excluded.expires_at`;
  }

  async recalledDialogs(sessionId: string, ids: string[]): Promise<StoredDialog[]> {
    if (!ids.length) return [];
    const rows = await this.database.$queryRaw<{chat_id:string;sealed:Buffer}[]>`
      SELECT chat_id,sealed FROM telegram_dialog_previews WHERE session_id=${sessionId}::uuid AND chat_id=ANY(${ids}::text[])
        AND expires_at>clock_timestamp()`;
    return rows.map(row => this.unseal<StoredDialog>(row.sealed,`dialog:${sessionId}:${row.chat_id}`));
  }

  async deferredRead<T extends DialogPage|ContactPage>(userId:string, sessionId:string, cursor:string) {
    const [row] = await this.database.$queryRaw<{sealed:Buffer|null}[]>`SELECT sealed FROM telegram_dialog_read_jobs
      WHERE session_id=${sessionId}::uuid AND user_id=${userId}::uuid AND cursor=${cursor} AND expires_at>statement_timestamp()`;
    if (row?.sealed) return {value:this.unseal<T>(row.sealed,`page:${sessionId}:${cursor}`)};
    return row ? {queued:true as const} : undefined;
  }

  async queueDialogRead(userId:string, sessionId:string, cursor:string, wait:number) {
    await this.database.$executeRaw`INSERT INTO telegram_dialog_read_jobs(user_id,session_id,cursor,due,expires_at)
      VALUES (${userId}::uuid,${sessionId}::uuid,${cursor},clock_timestamp()+${wait}::int*interval '1 second',
        clock_timestamp()+${wait}::int*interval '1 second'+interval '20 minutes')
      ON CONFLICT (session_id,cursor) DO UPDATE SET due=excluded.due,expires_at=excluded.expires_at,
        claim=NULL,sealed=NULL,attempts=0 WHERE telegram_dialog_read_jobs.expires_at<=statement_timestamp()`;
  }

  async claimDialogRead() {
    const token=randomUUID();
    const [job] = await this.database.$queryRaw<DialogReadJob[]>`UPDATE telegram_dialog_read_jobs SET
      claim=${token}::uuid,due=clock_timestamp()+interval '2 minutes'
      WHERE (session_id,cursor) IN (SELECT session_id,cursor FROM telegram_dialog_read_jobs
        WHERE due<=statement_timestamp() AND expires_at>statement_timestamp()
        ORDER BY due LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING user_id,session_id,cursor,attempts,claim`;
    return job;
  }

  async finishDialogRead(job: DialogReadJob, page?: DialogPage|ContactPage, wait?:number) {
    if (!page && wait === undefined) {
      await this.database.$executeRaw`DELETE FROM telegram_dialog_read_jobs
        WHERE session_id=${job.session_id}::uuid AND cursor=${job.cursor} AND claim=${job.claim}::uuid`;
      return;
    }
    const sealed = page ? this.seal(page,`page:${job.session_id}:${job.cursor}`) : null;
    await this.database.$executeRaw`UPDATE telegram_dialog_read_jobs SET claim=NULL, sealed=${sealed},
      due=clock_timestamp()+${wait ?? null}::int*interval '1 second', attempts=least(20,attempts+1),
      expires_at=CASE WHEN ${Boolean(page)} THEN clock_timestamp()+interval '1 minute'
        ELSE greatest(expires_at,clock_timestamp()+${wait ?? 0}::int*interval '1 second'+interval '1 minute') END
      WHERE session_id=${job.session_id}::uuid AND cursor=${job.cursor} AND claim=${job.claim}::uuid AND due>clock_timestamp()`;
  }

  private seal(value: unknown, context: string) {
    const {iv,authTag,ciphertext} = this.encrypt(JSON.stringify(value),context);
    return Buffer.concat([iv,authTag,ciphertext]);
  }

  private unseal<T>(bytes: Uint8Array, context: string): T {
    const buf=Buffer.from(bytes);
    return JSON.parse(this.decrypt({iv:buf.subarray(0,12),authTag:buf.subarray(12,28),ciphertext:buf.subarray(28)},context));
  }

  async resolve(token: string): Promise<StoredTelegramSession | undefined> {
    if (!this.isTokenShape(token)) return undefined;
    const row = await this.database.telegramSession.findFirst({ where: { tokenHash: this.hashToken(token), revokedAt: null, expiresAt: { gt: new Date() } } });
    if (!row) return undefined;
    return await this.touchActive(row.id) ? this.toSession(row) : undefined;
  }

  async latestLinkedSessionId(userId: string): Promise<string | null> {
    const [session] = await this.database.$queryRaw<{ id: string }[]>`
      SELECT s.id FROM telegram_sessions s JOIN auth_identities a
        ON a.provider = 'telegram' AND a.subject = s.telegram_user->>'id'
      JOIN app_users u ON u.id=a.user_id
      WHERE a.user_id = ${userId}::uuid AND (u.personal_telegram_enabled IS NULL OR (u.personal_telegram_enabled AND s.app_owner_id=u.id))
        AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
      ORDER BY s.created_at DESC, s.id DESC LIMIT 1
    `;
    return session?.id ?? null;
  }

  async readSessionActive(userId:string, sessionId:string) {
    const [row]=await this.database.$queryRaw<{id:string}[]>`SELECT s.id FROM telegram_sessions s
      JOIN auth_identities a ON a.provider='telegram' AND a.subject=s.telegram_user->>'id'
      JOIN app_users u ON u.id=a.user_id WHERE s.id=${sessionId}::uuid AND u.id=${userId}::uuid
        AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
        AND (u.personal_telegram_enabled IS NULL OR (u.personal_telegram_enabled AND s.app_owner_id=u.id))`;
    return Boolean(row);
  }

  async accountState(userId: string) {
    const [row] = await this.database.$queryRaw<{ generation: number; enabled: boolean | null; name: string | null }[]>`
      SELECT u.personal_telegram_generation AS generation, u.personal_telegram_enabled AS enabled, i.name FROM app_users u
      LEFT JOIN auth_identities i ON i.user_id=u.id AND i.provider='telegram' WHERE u.id=${userId}::uuid`;
    return row;
  }

  async disconnectAccount(userId: string) {
    await this.database.$transaction(async tx => {
      await tx.$executeRaw`UPDATE app_users SET personal_telegram_enabled=false, personal_telegram_generation=personal_telegram_generation+1 WHERE id=${userId}::uuid`;
      await tx.$executeRaw`DELETE FROM telegram_sessions s USING auth_identities a
        WHERE a.user_id=${userId}::uuid AND a.provider='telegram' AND s.telegram_user->>'id'=a.subject`;
      // Keep Telegram-only app sign-in functional. A Google-backed account can link another number.
      await tx.$executeRaw`DELETE FROM auth_identities t WHERE t.user_id=${userId}::uuid AND t.provider='telegram'
        AND EXISTS (SELECT 1 FROM auth_identities g WHERE g.user_id=t.user_id AND g.provider='google')`;
    });
  }

  async requireLinkedSession(userId: string, token?: string): Promise<string> {
    const state = await this.accountState(userId);
    if (state?.enabled === false) throw new ForbiddenException("Telegram is disconnected");
    if (token === undefined && state?.enabled) {
      const linked = await this.latestLinkedSessionId(userId);
      if (linked) return linked;
    }
    const session = token && await this.resolve(token);
    if (!session) throw new UnauthorizedException("A valid X-Telegram-Session is required");
    const identity = await this.database.authIdentity.findUnique({
      where: { userId_provider: { userId, provider: "telegram" } }, select: { subject: true },
    });
    if (!identity || identity.subject !== session.user.id || (state?.enabled && await this.latestLinkedSessionId(userId) !== session.sessionId)) {
      throw new ForbiddenException("Connect the Telegram account linked to this user");
    }
    return session.sessionId;
  }

  async getById(sessionId: string): Promise<StoredTelegramSession | undefined> {
    if (!this.isUuid(sessionId)) return undefined;
    const row = await this.database.telegramSession.findFirst({ where: { id: sessionId, revokedAt: null, expiresAt: { gt: new Date() } } });
    if (!row) return undefined;
    return await this.touchActive(row.id) ? this.toSession(row) : undefined;
  }

  private async touchActive(id: string) {
    const touched = await this.database.$executeRaw`UPDATE telegram_sessions SET last_seen_at=clock_timestamp(),
      expires_at=CASE WHEN app_owner_id IS NOT NULL THEN greatest(expires_at,clock_timestamp()+interval '30 days') ELSE expires_at END
      WHERE id=${id}::uuid AND revoked_at IS NULL AND expires_at>clock_timestamp()`;
    return touched > 0;
  }

  async isActive(sessionId: string): Promise<boolean> {
    if (!this.isUuid(sessionId)) return false;
    return Boolean(await this.database.telegramSession.findFirst({ where: { id: sessionId, revokedAt: null, expiresAt: { gt: new Date() } }, select: { id: true } }));
  }

  async isInvitationGrantActive(sessionId: string, chatId: string, grantId: string, mode: "llm" | "rules" = "llm") {
    const grants = await this.database.$queryRaw`SELECT g.grant_id FROM telegram_personal_invitation_cursors g
      JOIN telegram_sessions s ON s.id=g.session_id JOIN app_users u ON u.id=s.app_owner_id
      WHERE s.id=${sessionId}::uuid AND g.chat_id=${chatId} AND g.grant_id=${grantId}::uuid AND u.personal_telegram_enabled
        AND EXISTS (SELECT 1 FROM auth_identities i WHERE i.user_id=u.id AND i.provider='telegram' AND i.subject=s.telegram_user->>'id')
        AND (g.owns_invitations OR ${mode === "rules"})
        AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()` as unknown[];
    return grants.length > 0;
  }

  async isContextGrantActive(userId: string, sessionId: string, chatId: string, grantId: string) {
    const rows = await this.database.$queryRaw<{ grant_id: string }[]>`SELECT c.grant_id FROM telegram_context_cursors c
      JOIN telegram_sessions s ON s.id=c.session_id
      JOIN auth_identities a ON a.provider='telegram' AND a.user_id=c.user_id AND a.subject=s.telegram_user->>'id'
      JOIN app_users u ON u.id=c.user_id
      WHERE (u.personal_telegram_enabled IS NULL OR (u.personal_telegram_enabled AND s.app_owner_id=u.id))
        AND c.user_id=${userId}::uuid AND c.session_id=${sessionId}::uuid AND c.chat_id=${chatId}
        AND c.grant_id=${grantId}::uuid AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()`;
    return rows.length > 0;
  }

  async hasConnection(sessionId: string) {
    const rows = await this.database.$queryRaw<{id: string}[]>`SELECT id FROM telegram_sessions
      WHERE id=${sessionId}::uuid AND connection_token IS NOT NULL AND connection_expires_at>clock_timestamp() AND revoked_at IS NULL AND expires_at>clock_timestamp()`;
    return rows.length > 0;
  }

  async claimConnection(sessionId: string, replyWaitMs?: number): Promise<string> {
    const token = randomUUID();
    const deadline = Date.now() + (replyWaitMs ?? 2500);
    // A remote listener yields its socket to short-lived RPCs on another replica.
    await this.database.$executeRaw`UPDATE telegram_sessions SET live_next_at=clock_timestamp()+interval '8 seconds'
      WHERE id=${sessionId}::uuid AND live_owned AND (live_rpc_after IS NULL OR live_rpc_after<=now())`;
    do {
      const taken = await this.database.$executeRaw`UPDATE telegram_sessions SET live_owned=false,connection_token=${token}::uuid,
        connection_expires_at=clock_timestamp()+interval '2 minutes'
        WHERE id=${sessionId}::uuid AND revoked_at IS NULL AND expires_at>clock_timestamp()
          AND (connection_expires_at IS NULL OR connection_expires_at<=clock_timestamp())
          AND (live_rpc_after IS NULL OR live_rpc_after<=clock_timestamp())`;
      if (taken) return token;
      const [cooldown] = await this.database.$queryRaw<{seconds:number}[]>`SELECT
        ceil(extract(epoch FROM greatest(live_rpc_after,CASE WHEN connection_token IS NULL THEN connection_expires_at END)-clock_timestamp()))::int AS seconds
        FROM telegram_sessions WHERE id=${sessionId}::uuid AND (live_rpc_after>clock_timestamp() OR (connection_token IS NULL AND connection_expires_at>clock_timestamp())) AND revoked_at IS NULL AND expires_at>clock_timestamp()`;
      if (cooldown && replyWaitMs && Date.now() + cooldown.seconds * 1000 < deadline) {
        await delay(Math.max(1, cooldown.seconds) * 1000);
        continue;
      }
      if (cooldown) throw telegramCooldown(Math.max(1,cooldown.seconds));
      await delay(100 + Math.random() * 100);
    } while (Date.now() < deadline);
    throw new ServiceUnavailableException("Telegram connection is busy; retry shortly");
  }

  async releaseConnection(sessionId: string, token: string, floodSeconds = 0, reconnectFailed = false) {
    // A future expiry without an owner is a shared FloodWait for this login.
    await this.database.$executeRaw`UPDATE telegram_sessions SET connection_token=NULL,live_owned=false,
      live_next_at=CASE WHEN ${reconnectFailed} THEN greatest(live_next_at,clock_timestamp()+
        least(300,5*power(2,least(live_failures,6)))*(1+random()*0.25)*interval '1 second') ELSE live_next_at END,
      live_failures=CASE WHEN ${reconnectFailed} THEN least(7,live_failures+1) ELSE live_failures END,
      connection_expires_at=CASE WHEN ${floodSeconds}::int>0 THEN clock_timestamp()+${floodSeconds}*interval '1 second' END
      WHERE id=${sessionId}::uuid AND connection_token=${token}::uuid`;
  }

  async selectedDialogSummaries(sessionId: string) {
    const grants = await this.database.telegramSelectedChat.findMany({
      where: { sessionId }, orderBy: { createdAt: "asc" },
      select: { chatId: true, invitations: { select: { title: true } } },
    });
    const previews = await this.recalledDialogs(sessionId, grants.map(row => row.chatId));
    const cached = new Map(previews.map(row => [row.id, row]));
    return grants.map(({ chatId: id, invitations }) => {
      const row = cached.get(id);
      return { id, title: row?.title || invitations?.title || id, type: row?.type ?? "chat",
        ...(row?.username && { username: row.username }) };
    });
  }

  async getSelectedChatIds(sessionId: string): Promise<string[]> {
    if (!this.isUuid(sessionId)) return [];
    const rows = await this.database.telegramSelectedChat.findMany({ where: { sessionId }, orderBy: { createdAt: "asc" }, select: { chatId: true } });
    return rows.map((row) => row.chatId);
  }

  async setSelectedChatIds(sessionId: string, chatIds: string[], expectedChatIds?: string[],
    personal?: { ownerId: string; dialogs: { id: string; title: string; peer: Peer; highId: number }[] }): Promise<void> {
    if (!this.isUuid(sessionId)) throw new UnauthorizedException("Telegram session expired or revoked");
    await this.database.$transaction(async (tx) => {
      const [session] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM telegram_sessions WHERE id = ${sessionId}::uuid
        AND revoked_at IS NULL AND expires_at > now() FOR UPDATE
      `;
      if (!session) throw new UnauthorizedException("Telegram session expired or revoked");
      if (personal) {
        const match = await tx.$executeRaw`UPDATE app_users u SET personal_telegram_enabled=true
          FROM telegram_sessions s, auth_identities i WHERE u.id=${personal.ownerId}::uuid AND s.id=${sessionId}::uuid
          AND i.user_id=u.id AND i.provider='telegram' AND i.subject=s.telegram_user->>'id'
          AND (u.personal_telegram_enabled IS NULL OR (u.personal_telegram_enabled AND s.app_owner_id=u.id))`;
        if (!match) throw new ForbiddenException("Telegram session no longer linked");
        await tx.$executeRaw`UPDATE telegram_sessions SET app_owner_id=${personal.ownerId}::uuid WHERE id=${sessionId}::uuid`;
      }
      if (expectedChatIds !== undefined) {
        const rows = await tx.telegramSelectedChat.findMany({ where: { sessionId }, select: { chatId: true } });
        const current = rows.map(row => row.chatId).sort();
        const expected = [...new Set(expectedChatIds)].sort();
        if (current.length !== expected.length || current.some((id, index) => id !== expected[index])) {
          throw new ConflictException("Chat permissions changed. Open the chat list again before saving.");
        }
      }
      await tx.telegramSelectedChat.deleteMany({ where: { sessionId, chatId: { notIn: chatIds } } });
      if (chatIds.length) await tx.telegramSelectedChat.createMany({ data: [...new Set(chatIds)].map((chatId) => ({ sessionId, chatId })), skipDuplicates: true });
      if (personal) {
        for (const dialog of personal.dialogs) {
          await tx.$executeRaw`INSERT INTO telegram_personal_invitation_cursors(session_id,chat_id,peer,title,high_id)
            VALUES (${sessionId}::uuid,${dialog.id},${JSON.stringify(dialog.peer)}::jsonb,${dialog.title},${dialog.highId})
            ON CONFLICT (session_id,chat_id) DO UPDATE SET peer=EXCLUDED.peer,title=EXCLUDED.title`;
        }
        const [{ count }] = await tx.$queryRaw<{count: bigint}[]>`SELECT count(*) FROM telegram_personal_invitation_cursors
          WHERE session_id=${sessionId}::uuid`;
        if (Number(count) !== chatIds.length) throw new ConflictException("Open the selected chat pages before saving");
      }
    });
  }

  async revoke(token: string): Promise<boolean> {
    if (!this.isTokenShape(token)) return false;
    const result = await this.database.telegramSession.deleteMany({ where: { tokenHash: this.hashToken(token) } });
    return result.count > 0;
  }

  async revokeById(sessionId: string): Promise<boolean> {
    if (!this.isUuid(sessionId)) return false;
    const result = await this.database.telegramSession.deleteMany({ where: { id: sessionId } });
    return result.count > 0;
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.expiryTimer);
    this.expiryTimer = undefined;
    await this.cleanup;
    this.encryptionKey?.fill(0);
    this.encryptionKey = undefined;
  }
  private toSession(row: { id: string; sessionCiphertext: Uint8Array; sessionIv: Uint8Array; sessionAuthTag: Uint8Array; telegramUser: unknown }): StoredTelegramSession {
    const started = performance.now();
    let outcome: "ok" | "error" = "error";
    try {
      const telegramSession = this.decrypt({
        ciphertext: Buffer.from(row.sessionCiphertext),
        iv: Buffer.from(row.sessionIv),
        authTag: Buffer.from(row.sessionAuthTag),
      });
      outcome = "ok";
      return {sessionId:row.id, telegramSession, user:row.telegramUser as TelegramUserInfo};
    } finally {
      const duration_ms = performance.now() - started;
      observeStage("telegram_credential_read",outcome,duration_ms);
      if (outcome === "error") this.logger.warn({event:"telegram_credential_read",outcome,duration_ms});
    }
  }

  private encrypt(value: string, context?: string): EncryptedValue {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key(), iv);
    if (context) cipher.setAAD(Buffer.from(context));
    const ciphertext = Buffer.concat([
      cipher.update(value, "utf8"),
      cipher.final(),
    ]);
    return { ciphertext, iv, authTag: cipher.getAuthTag() };
  }

  private decrypt(value: EncryptedValue, context?: string): string {
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.key(), value.iv);
      if (context) decipher.setAAD(Buffer.from(context));
      decipher.setAuthTag(value.authTag);
      return Buffer.concat([
        decipher.update(value.ciphertext),
        decipher.final(),
      ]).toString("utf8");
    } catch {
      if (context === undefined) throw new TelegramCredentialUnreadable();
      throw new Error(
        "Could not decrypt Telegram session; check TELEGRAM_SESSION_ENCRYPTION_KEY"
      );
    }
  }

  private hashToken(token: string) {
    return createHash("sha256").update(token, "utf8").digest();
  }

  private isTokenShape(token: string) {
    return typeof token === "string" && /^[A-Za-z0-9_-]{43}$/.test(token);
  }

  private isUuid(value: string) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      value
    );
  }

  private readEncryptionKey(value: string): Buffer {
    const encoded = value.trim();
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded))
      throw new Error("TELEGRAM_SESSION_ENCRYPTION_KEY must be valid base64");
    const key = Buffer.from(encoded, "base64");
    if (key.length !== 32 || key.toString("base64") !== encoded)
      throw new Error(
        "TELEGRAM_SESSION_ENCRYPTION_KEY must decode to exactly 32 bytes"
      );
    return key;
  }

  private key() {
    if (!this.encryptionKey)
      throw new Error(
        "Set TELEGRAM_SESSION_ENCRYPTION_KEY (base64 of 32 bytes) in .env"
      );
    return this.encryptionKey;
  }

}
