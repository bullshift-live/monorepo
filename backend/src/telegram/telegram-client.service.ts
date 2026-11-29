import { linkPreview, sameChatReply, TelegramLiveInbox } from "./telegram-live-inbox";
import { replyFailure, telegramCooldown } from "./reply-diagnostics";
import { TelegramLiveConnections, type LiveTransport } from "./telegram-live-connections";
import { TelegramReadQueue } from "./telegram-read-queue";
import { paceTelegramClient } from "./telegram-api-queue";
import { Logger, Optional } from "@nestjs/common";
import { observeStage, type StageOutcome } from "../common/metrics";
import type { ContactPage, DialogPage } from "./telegram-session.store";
import { telegramReadDelay } from "./telegram-read-retry";
import bigInt from "big-integer";
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  HttpException,
  NotFoundException,
  OnModuleDestroy,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { PortraitAttachmentJob } from "./portrait-attachment-worker";
import { portraitAttachment } from "./portrait-attachment";
import { AsyncLocalStorage } from "node:async_hooks";
import { Api, TelegramClient, utils } from "teleproto";
import { Raw } from "teleproto/events/Raw";
import { exportQr } from "./qr-login";
import { StringSession } from "teleproto/sessions";
import { MAX_PROFILE_AUDIO_BYTES } from "../people/speaker-profile.service";
import { TelegramSessionStore, type TelegramUserInfo } from "./telegram-session.store";

import { TelegramInvitationVoiceService } from "./telegram-invitation-voice.service";
import { invitationVoiceDocument, readContextPage, loadPeer, storePeer, type Peer, type ContextCursor } from "./telegram-context-page";

type DialogEntry = {
  id: string;
  title: string;
  username?: string;
  type: "user" | "group" | "channel" | "chat";
  entity: unknown;
};

const DIALOG_PAGE_SIZE = 50;

type EnrollmentCursor = {peer: Peer; id: number; date: number} | {target: Peer};
type EnrollmentPage = {name: string | null; audio?: Buffer; before: number | null; dialogCursor?: string | null; skip?: boolean};

type ActiveTelegramSession = {
  client: TelegramClient<StringSession>;
  user: TelegramUserInfo;
  entities: Map<string, unknown>;
};

@Injectable()
export class TelegramClientService implements OnModuleDestroy {
  private readonly logger = new Logger(TelegramClientService.name);
  private readonly operations = new AsyncLocalStorage<{
    sessionId: string; useSelector: boolean; live?:LiveTransport; active?: ActiveTelegramSession; token?: string; timer?: NodeJS.Timeout;
  }>();
  private readonly selectors = new Map<string, Map<string, unknown>>();
  private readonly apiId = Number(process.env.TELEGRAM_API_ID ?? 0);
  private readonly apiHash = process.env.TELEGRAM_API_HASH?.trim() ?? "";
  private get configured() {
    return (
      Number.isSafeInteger(this.apiId) &&
      this.apiId > 0 &&
      !!this.apiHash &&
      this.sessionStore.isConfigured()
    );
  }

  constructor(private readonly sessionStore: TelegramSessionStore, private readonly invitationVoice?: TelegramInvitationVoiceService,
    @Optional() private readonly readQueue: TelegramReadQueue = sessionStore,
    @Optional() private readonly liveConnections?:TelegramLiveConnections,
    @Optional() private readonly inbox?:TelegramLiveInbox) {}

  async status(sessionId?: string) {
    if (!sessionId)
      return { configured: this.configured, authorized: false };
    const stored = await this.sessionStore.getById(sessionId);
    return {
      configured: this.configured,
      connected: Boolean(stored && await this.sessionStore.hasConnection(sessionId)),
      authorized: Boolean(stored),
      ...(stored ? { user: stored.user } : {}),
    };
  }

  async sendCode(phone: string, ownerId?: string, generation?: number): Promise<{ challengeId: string; delivery: string }> {
    this.assertConfigured();
    const normalizedPhone = phone.trim();
    if (!/^\+[1-9]\d{5,14}$/.test(normalizedPhone))
      throw new Error("Enter a phone number in international format, e.g. +79991234567");

    const client = paceTelegramClient(new TelegramClient(new StringSession(""), this.apiId, this.apiHash, {
      connectionRetries: 3,
    }), this.sessionStore.apiQueue);
    try {
      await client.connect();
      const sent = await client.sendCode(
        { apiId: this.apiId, apiHash: this.apiHash },
        normalizedPhone
      );
      const challengeId = await this.sessionStore.startChallenge({
        phone:normalizedPhone, phoneCodeHash:sent.phoneCodeHash, session:client.session.save(),
      }, ownerId, generation);
      return {
        challengeId,
        delivery: sent.isCodeViaApp ? "telegram_app" : sent.emailCodeSent ? "email" : "sms",
      };
    } catch (error) {
      throw new Error(this.errorMessage(error));
    } finally {
      await client.destroy();
    }
  }

  private qrClient(session = "") {
    return paceTelegramClient(new TelegramClient(new StringSession(session), this.apiId, this.apiHash, {
      connectionRetries: 1, requestRetries: 1, autoReconnect: false, floodSleepThreshold: 0, timeout: 10,
    }), this.sessionStore.apiQueue);
  }

  async startQr(ownerId: string, generation: number) {
    this.assertConfigured();
    const client = this.qrClient();
    const deadline = setTimeout(() => { void client.destroy().catch(() => {}); }, 30_000);
    try {
      await client.connect();
      const result = await exportQr(client, this.apiId, this.apiHash);
      if (result.status !== "pending") throw new Error("Expected a fresh QR code");
      const challengeId = await this.sessionStore.startChallenge({
        session: client.session.save(), qrExpiresAt: result.expires_at,
      }, ownerId, generation);
      return {...result, challenge_id: challengeId};
    } finally {
      clearTimeout(deadline);
      await client.destroy();
    }
  }

  async pollQr(id: string, ownerId: string, signal: AbortSignal) {
    const login = await this.sessionStore.claimChallenge(id, ownerId);
    let client: TelegramClient<StringSession> | undefined;
    let deadline: NodeJS.Timeout | undefined;
    let expiry: NodeJS.Timeout | undefined;
    let wake!: () => void;
    const accepted = new Promise<void>(resolve => { wake = resolve; });
    try {
      if (!("qrExpiresAt" in login)) throw new BadRequestException("QR login required");
      if (login.passwordRequired) return {status: "password_required"};
      client = this.qrClient(login.session);
      const transport = client;
      deadline = setTimeout(() => { wake(); void transport.destroy().catch(() => {}); }, 90_000);
      client.addEventHandler(wake, new Raw({types: [Api.UpdateLoginToken]}));
      signal.addEventListener("abort", wake, {once: true});
      if (signal.aborted) throw new BadRequestException();
      await client.connect();
      expiry = setTimeout(wake, Math.min(30_000, Math.max(0, login.qrExpiresAt - Date.now())));
      if (!signal.aborted) await accepted;
      if (signal.aborted) throw new BadRequestException();
      const result = await client.checkAuthorization() ? {status: "authorized"} as const :
        await exportQr(client, this.apiId, this.apiHash, signal);
      if (signal.aborted) throw new BadRequestException();
      const session = client.session.save();
      if (result.status === "authorized") {
        const user = this.toUser(await client.getMe());
        await client.destroy();
        client = undefined;
        await this.sessionStore.create(session, user, ownerId, login.generation, login.claim);
      } else {
        await this.sessionStore.updateQrChallenge(login.claim, {session,
          qrExpiresAt: result.status === "pending" ? result.expires_at : 0}, result.status === "password_required");
      }
      return result;
    } finally {
      clearTimeout(expiry);
      clearTimeout(deadline);
      signal.removeEventListener("abort", wake);
      try { await client?.destroy(); }
      finally { await this.sessionStore.releaseChallenge(login.claim); }
    }
  }

  async verifyCode(
    challengeId: string,
    code: string,
    password?: string,
    ownerId?: string,
  ): Promise<
    | { status: "authorized"; sessionId: string; sessionToken: string; user: TelegramUserInfo }
    | { status: "password_required" }
  > {
    this.assertConfigured();
    const login = await this.sessionStore.claimChallenge(challengeId, ownerId);
    let client: TelegramClient<StringSession> | undefined;
    let timeout: NodeJS.Timeout | undefined;
    let completed = false;
    try {
      if ("qrExpiresAt" in login && !login.passwordRequired) throw new BadRequestException("Scan the QR first");
      if (login.passwordRequired && !password) return { status: "password_required" };
      client = paceTelegramClient(new TelegramClient(new StringSession(login.session), this.apiId, this.apiHash, {
        connectionRetries:1, requestRetries:1, autoReconnect:false, floodSleepThreshold:0,
      }), this.sessionStore.apiQueue);
      // Always stop using the Telegram auth key before another replica can take the lease.
      const transport = client;
      timeout = setTimeout(() => { void transport.destroy().catch(() => {}); },90_000);
      timeout.unref();
      await client.connect();
      // A killed replica might already have signed in with this auth key before saving the local session.
      if (!await client.checkAuthorization()) {
        if (!login.passwordRequired && "phone" in login) {
          if (!/^\d{4,8}$/.test(code.trim())) throw new Error("Invalid Telegram code");
          try {
            const authorized = await client.invoke(new Api.auth.SignIn({
              phoneNumber:login.phone, phoneCodeHash:login.phoneCodeHash, phoneCode:code.trim(),
            }));
            if (authorized instanceof Api.auth.AuthorizationSignUpRequired) throw new Error("No Telegram account on this number");
          } catch (error) {
            if (this.errorCode(error) !== "SESSION_PASSWORD_NEEDED") throw error;
            await this.sessionStore.requireChallengePassword(login.claim);
            login.passwordRequired = true;
          }
        }
        if (login.passwordRequired) {
          if (!password) return { status:"password_required" };
          await client.signInWithPassword({ apiId:this.apiId, apiHash:this.apiHash }, {
            password:async () => password, onError:async () => true,
          });
        }
      }
      const user = this.toUser(await client.getMe());
      const serialized = client.session.save();
      // Close this authorization transport before workers can see the new durable auth key.
      await client.destroy();
      client = undefined;
      clearTimeout(timeout);
      const created = await this.sessionStore.create(serialized, user, ownerId, login.generation, login.claim);
      completed = true;
      return {status:"authorized",sessionId:created.sessionId,sessionToken:created.token,user};
    } finally {
      clearTimeout(timeout);
      try { await client?.destroy(); }
      finally { if (!completed) await this.sessionStore.releaseChallenge(login.claim); }
    }
  }

  async disconnect(sessionId: string): Promise<void> {
    return this.withSession(sessionId, async () => {
      const { client } = await this.authorizedSession(sessionId);
      if (!await client.logOut()) throw new Error("Telegram did not confirm sign-out");
      const revoked = await this.sessionStore.revokeById(sessionId);
      if (!revoked) throw new Error("Telegram signed out, but the local session was not removed");
    });
  }

  async listDialogs(sessionId: string, limit = 100) {
    return this.withSession(sessionId, async () => {
      const active = await this.authorizedSession(sessionId);
      const dialogs = await active.client.getDialogs({ limit: this.clamp(limit, 1, 200) });
      const entries = dialogs.map((dialog) => this.toDialog(dialog));
      this.rememberEntities(active, entries);
      await this.sessionStore.rememberDialogs(sessionId, dialogs.map((dialog,index) => {
        const {entity: _entity,...view} = entries[index];
        return {...view,peer:storePeer(dialog.inputEntity),offsetId:dialog.dialog.topMessage,offsetDate:dialog.date || 0};
      }));
      return entries.map(({ entity: _entity, ...dialog }) => dialog);
    });
  }

  async accountDialogsPage(userId: string, sessionId: string, cursor: string) {
    if (cursor !== "start" && !/^-?[1-9]\d{0,19}$/.test(cursor)) throw new BadRequestException("Invalid dialog cursor");
    const cached = await this.readQueue.deferredRead<DialogPage>(userId,sessionId,cursor);
    if (cached) return cached.value ?? {status:"queued" as const,dialogs:[],next_cursor:cursor};
    try {
      return await this.listDialogsPage(sessionId,cursor);
    } catch (error) {
      const wait = telegramReadDelay(error);
      if (wait === undefined || !this.configured) throw error;
      if (cursor !== "start" && !(await this.sessionStore.recalledDialogs(sessionId,[cursor])).length)
        throw new BadRequestException("Chat page expired. Reopen the chat list.");
      await this.readQueue.queueDialogRead(userId,sessionId,cursor,wait);
      return { status:"queued" as const,dialogs:[],next_cursor:cursor };
    }
  }

  async accountContacts(userId:string, sessionId:string) {
    const key="contacts";
    const queued={status:"queued" as const,contacts:[]};
    const cached=await this.readQueue.deferredRead<ContactPage>(userId,sessionId,key);
    if (cached) return cached.value ?? queued;
    try { return {contacts:await this.listPersonalContacts(sessionId)}; }
    catch (error) {
      const wait=telegramReadDelay(error);
      if (wait === undefined || !this.configured) throw error;
      await this.readQueue.queueDialogRead(userId,sessionId,key,wait);
      return queued;
    }
  }

  async retryNextDialogPage() {
    const job = await this.readQueue.claimDialogRead();
    if (!job) return;
    const started = Date.now();
    let outcome: StageOutcome = "error";
    try {
      if (!await this.sessionStore.readSessionActive(job.user_id,job.session_id)) {
        await this.readQueue.finishDialogRead(job);
        outcome = "skipped";
        return;
      }
      const page = job.cursor === "contacts" ? {contacts:await this.listPersonalContacts(job.session_id)} :
        await this.listDialogsPage(job.session_id,job.cursor);
      await this.readQueue.finishDialogRead(job,page);
      outcome = "ok";
    } catch (error) {
      const delay = telegramReadDelay(error,job.attempts);
      await this.readQueue.finishDialogRead(job,undefined,delay);
      outcome = delay === undefined ? "error" : "retry";
    } finally {
      const elapsed_ms = Date.now() - started;
      observeStage("telegram_integration_read",outcome,elapsed_ms);
      this.logger.log({event:"telegram_integration_read",outcome,elapsed_ms,operation_id:job.claim});
    }
  }

  async listDialogsPage(sessionId: string, cursor?: string) {
    return this.withSession(sessionId, async () => {
      const { client } = await this.authorizedSession(sessionId);
      const page = await this.readDialogPage(sessionId, client, cursor);
      return { dialogs: page.dialogs.map(({ peer, offsetId, offsetDate, ...dialog }) => dialog), next_cursor: page.next };
    });
  }

  private async recalledDialogs(sessionId: string, ids: string[]) {
    const previews = await this.sessionStore.recalledDialogs(sessionId, ids);
    return new Map(previews.map(row => [row.id,{...row,peer:loadPeer(row.peer)}]));
  }

  private async readDialogPage(sessionId: string, client: TelegramClient<StringSession>, cursor?: string) {
    const after = cursor && cursor !== "start" ? (await this.recalledDialogs(sessionId,[cursor])).get(cursor) : undefined;
    if (cursor && cursor !== "start" && !after) throw new BadRequestException("Chat page expired. Reopen the chat list.");
    const dialogs = await client.getDialogs({ limit: DIALOG_PAGE_SIZE + 1,
      ...(after && { ignorePinned: true, offsetId: after.offsetId, offsetPeer: after.peer,
        ...(after.offsetDate > 0 && { offsetDate: after.offsetDate }) }),
    });
    const rows = dialogs.slice(0, DIALOG_PAGE_SIZE).map((dialog) => {
      const { entity: _entity, ...view } = this.toDialog(dialog);
      const row = { ...view, peer: dialog.inputEntity, offsetId: dialog.dialog.topMessage, offsetDate: dialog.date || 0 };
      return row;
    });
    await this.sessionStore.rememberDialogs(sessionId,rows.map(row => ({...row,peer:storePeer(row.peer)})));
    const last = rows.at(-1)?.id;
    const next = dialogs.length > DIALOG_PAGE_SIZE && last !== cursor ? last ?? null : null;
    return { dialogs: rows, next };
  }

  selectedDialogs(sessionId: string) {
    return this.sessionStore.selectedDialogSummaries(sessionId);
  }

  async updateSelectedDialogs(sessionId: string, ids: string[], expectedIds?: string[], ownerId?: string) {
    const previouslySelected = new Set(await this.sessionStore.getSelectedChatIds(sessionId));
    const seen = await this.recalledDialogs(sessionId, ids);
    const unverified = ids.filter((id) => !previouslySelected.has(id) && !seen.has(id));
    if (unverified.length) {
      // Existing clients select from the original, unpaginated 200-dialog endpoint.
      try {
        await this.listDialogs(sessionId, 200);
      } catch (error) {
        const wait = telegramReadDelay(error);
        if (!ownerId || wait === undefined || !this.configured) throw error;
        await this.readQueue.queueDialogRead(ownerId,sessionId,"start",wait);
        throw new ConflictException("Refreshing available Telegram chats in the background. Reopen the chat list before saving.");
      }
      for (const [id,row] of await this.recalledDialogs(sessionId,unverified)) seen.set(id,row);
      if (unverified.some((id) => !seen.has(id))) throw new BadRequestException("Open the dialog list before selecting this chat.");
    }
    const personal = ownerId ? { ownerId, dialogs: ids.flatMap(id => {
      const dialog = seen.get(id);
      return dialog ? [{ id, title: dialog.title, highId: dialog.offsetId, peer: storePeer(dialog.peer) }] : [];
    }) } : undefined;
    await this.sessionStore.setSelectedChatIds(sessionId, ids, expectedIds, personal);
    return this.selectedDialogs(sessionId);
  }

  private async personalContacts(client: TelegramClient<StringSession>) {
    return (await client.getContacts()).filter((user) =>
      user instanceof Api.User && user.contact && !user.self && !user.deleted && !user.bot);
  }

  async listPersonalContacts(sessionId: string) {
    return this.withSession(sessionId, async () => {
      const { client } = await this.authorizedSession(sessionId);
      return (await this.personalContacts(client)).map(user => ({
        id: user.id.toString(),
        name: [user.firstName, user.lastName].filter(Boolean).join(" ") || user.username || user.id.toString(),
      }));
    });
  }

  get liveTokens() { return this.liveConnections?.ownedTokens ?? []; }

  get contextSyncConfigured() { return this.configured; }

  async readInvitations(sessionId: string, chatId: string, grantId: string, peer: Peer, after: number,
    mode: "llm" | "rules" = "llm") {
    return this.withSession(sessionId, async () => {
      const { client } = await this.authorizedSession(sessionId);
      if (!await this.sessionStore.isInvitationGrantActive(sessionId, chatId, grantId, mode)) throw new ForbiddenException();
      const input = loadPeer(peer);
      if (peer.kind !== "self" && utils.getPeerId(input) !== chatId) throw new ForbiddenException("Telegram dialog changed");
      const rows = await client.getMessages(input, { reverse: true, minId: after, limit: 50 });
      const token=this.operations.getStore()?.live?.token ?? this.operations.getStore()?.token;
      if (token && this.inbox) {
        const replied:number[]=[];
        for (const row of rows) {
          if (!(row instanceof Api.Message) || !row.out || utils.getPeerId(row.peerId)!==chatId) continue;
          const id=sameChatReply(row,chatId);
          if (id) replied.push(id);
        }
        await this.inbox.acknowledge(sessionId,token,chatId,0,replied);
        await this.inbox.reconcileRead(client,sessionId,token,chatId,input);
      }
      const messages = rows.flatMap(row => {
        if (!(row instanceof Api.Message) || utils.getPeerId(row.peerId) !== chatId || row.fwdFrom) return [];
        if (peer.kind === "user" && !row.out && row.fromId && utils.getPeerId(row.fromId) !== chatId) return [];
        const group = peer.kind === "chat" || peer.kind === "channel";
        const voice = (mode === "llm" || group) && !row.message && invitationVoiceDocument(row);
        if (!row.message && !voice) return [];
        return [{ id: row.id, date: row.date, text: row.message || "", ...(voice && { voiceDocumentId:voice.id }), speaker: row.out ? "owner" as const : "contact" as const,
          senderId: row.senderId?.toString(), ...(group && { replyToId:sameChatReply(row,chatId),linkPreview:linkPreview(row),notifyGroup: !row.post && !row.viaBotId &&
            !row.noforwards && !row.ttlPeriod && !("viaBusinessBotId" in row && row.viaBusinessBotId),
            senderName: row.sender instanceof Api.User ? [row.sender.firstName,row.sender.lastName].filter(Boolean).join(" ") : undefined }) }];
      });
      return { highId: Math.max(after, ...rows.map(row => row.id)), backlog: rows.length === 50, messages };
    }, false);
  }

  async readInvitationVoice(scope: {sessionId:string;chatId:string;grantId:string;peer:Peer;userId?:string},
    turn:{id:number;voiceDocumentId:string;date:number;speaker:"owner"|"contact";senderId?:string}, userVoiceOnly=false) {
    const allowed = () => scope.userId
      ? this.sessionStore.isContextGrantActive(scope.userId,scope.sessionId,scope.chatId,scope.grantId)
      : this.sessionStore.isInvitationGrantActive(scope.sessionId,scope.chatId,scope.grantId);
    const checkGrant = async () => { if (!await allowed()) throw new ForbiddenException("Telegram grant was revoked"); };
    const audio = await this.withSession(scope.sessionId, async () => {
      await checkGrant();
      const { client } = await this.authorizedSession(scope.sessionId);
      const peer = loadPeer(scope.peer);
      const [message] = await client.getMessages(peer, {ids:[turn.id]});
      if (!(message instanceof Api.Message) || message.id !== turn.id || utils.getPeerId(message.peerId) !== scope.chatId) return;
      const voice = invitationVoiceDocument(message);
      if (message.date !== turn.date || Boolean(message.out) !== (turn.speaker === "owner") ||
        (turn.senderId && message.senderId?.toString() !== turn.senderId) ||
        (scope.peer.kind === "user" && !message.out && message.fromId && utils.getPeerId(message.fromId) !== scope.chatId) ||
        message.message || voice?.id !== turn.voiceDocumentId) {
        // The selected reader can reread the edited turn before advancing its high-water mark.
        // The archive reader verifies by ID periodically and separately queues changed material.
        if (!scope.userId && (voice || message.message)) throw new ConflictException("Telegram invitation message changed");
        return;
      }
      if (!voice) return;
      if (userVoiceOnly) {
        if (!(message.fromId instanceof Api.PeerUser) || message.fromId.userId.toString()!==turn.senderId || message.post) return;
        const sender=message.sender ?? await message.getSender();
        if (!(sender instanceof Api.User) || sender.id.toString()!==turn.senderId || sender.bot || sender.self || sender.deleted) return;
        await checkGrant();
      }
      return this.downloadFile(client,message,voice.size);
    },false);
    if (audio) await checkGrant();
    return audio;
  }


  async transcribeInvitationVoice(scope: {sessionId:string;chatId:string;grantId:string;peer:Peer;userId?:string},
    turn:{id:number;voiceDocumentId:string;date:number;speaker:"owner"|"contact";senderId?:string}) {
    const audio=await this.readInvitationVoice(scope,turn);
    if (!audio) return "";
    if (!this.invitationVoice) throw new ServiceUnavailableException("Telegram voice transcription unavailable");
    try {
      return (await this.invitationVoice.transcribe(audio)).trim();
    } catch (error) {
      if (error instanceof HttpException && [400,413].includes(error.getStatus())) return "";
      throw error;
    }
  }

  async readPortraitAttachment(job: PortraitAttachmentJob, signal: AbortSignal, stillAuthorized: () => Promise<boolean>): Promise<Buffer | undefined> {
    return this.withSession(job.session_id, async () => {
      if (!await stillAuthorized()) return;
      signal.throwIfAborted();
      const {client} = await this.authorizedSession(job.session_id);
      const stop = () => { void client.destroy().catch(() => undefined); };
      signal.throwIfAborted();
      signal.addEventListener("abort", stop, {once:true});
      try {
        const peer = loadPeer({kind:"user", id:job.chat_id, hash:job.access_hash});
        const [message] = await client.getMessages(peer, {ids:[job.message_id]});
        if (!(message instanceof Api.Message) || message.id !== job.message_id || utils.getPeerId(message.peerId) !== job.chat_id) return;
        const file = portraitAttachment(message);
        if (!file || file.id !== job.attachment.id || file.size !== job.attachment.size ||
            file.name !== job.attachment.name || file.mime !== job.attachment.mime) return;
        if (!await stillAuthorized()) return;
        signal.throwIfAborted();
        return await this.downloadFile(client, message, file.size, signal);
      } finally {
        signal.removeEventListener("abort", stop);
      }
    }, false);
  }

  async readBackgroundPage(cursor: ContextCursor, limit: number, signal: AbortSignal) {
    return this.withSession(cursor.session_id, async () => {
      const { client } = await this.authorizedSession(cursor.session_id);
      if (!await this.sessionStore.isContextGrantActive(cursor.user_id, cursor.session_id, cursor.chat_id, cursor.grant_id)) {
        throw new ForbiddenException("Telegram grant was revoked");
      }
      const stop = () => { void client.destroy().catch(() => undefined); };
      signal.throwIfAborted();
      signal.addEventListener("abort", stop, { once: true });
      try {
        const page=await readContextPage(client,cursor,limit);
        const token=this.operations.getStore()?.live?.token ?? this.operations.getStore()?.token;
        if (this.inbox && token && page.accessHash) {
          await this.inbox.acknowledge(cursor.session_id,token,cursor.chat_id,0,page.messages.flatMap(m=>
            m.outgoing && m.actionReplyToId ? [m.actionReplyToId] : []));
          await this.inbox.reconcileRead(client,cursor.session_id,token,cursor.chat_id,
            loadPeer({kind:"user",id:cursor.chat_id,hash:page.accessHash}));
        }
        return page;
      } finally {
        signal.removeEventListener("abort", stop);
      }
    }, false);
  }

  async readContactHistory(sessionId: string, ids: string[]) {
    return this.withSession(sessionId, async () => {
      const histories = new Map<string, string>();
      for (const id of ids) {
        const { client, dialog, next } = await this.selectedDialog(sessionId, id);
        if (!dialog && next) throw new ConflictException("Open more pages in the Telegram chat selector to resolve this chat.");
        if (!dialog || dialog.type !== "user" || !(dialog.peer instanceof Api.InputPeerUser) || dialog.peer.userId.toString() !== id) {
          throw new ForbiddenException("Select a private user dialog for meeting history");
        }
        const messages = await client.getMessages(dialog.peer, { limit: 30 });
        const lines: string[] = [];
        let remaining = 20_000;
        for (const message of messages) {
          if (!(message instanceof Api.Message) || !(message.peerId instanceof Api.PeerUser)
            || message.peerId.userId.toString() !== id || !message.message?.trim()) continue;
          const speaker = message.out ? "Вы" : "Собеседник";
          const line = `${new Date(message.date * 1000).toISOString()} · ${speaker}: ${message.message.trim()}`;
          if (line.length > remaining) break;
          lines.push(line);
          remaining -= line.length + 1;
        }
        histories.set(id, lines.reverse().join("\n"));
      }
      return histories;
    });
  }

  async listVoiceSamples(sessionId: string, chatId?: string, offsetId?: number, paged = false, dialogCursor?: string) {
    return this.withSession(sessionId, async () => {
      if (chatId === undefined) {
        const selected = await this.selectedDialogs(sessionId);
        return { chats: selected.map(({ id, title }) => ({ id, title })) };
      }
      const { client, dialog, next } = await this.selectedDialog(sessionId, chatId, dialogCursor);
      if (!dialog) {
        if (paged && next) return { samples: [], lookup_cursor: next };
        throw new NotFoundException("Telegram chat is unavailable. Locate the chat in the dialog list.");
      }
      const limit = 50;
      const messages = await client.getMessages(dialog.peer, { limit: limit + (paged ? 1 : 0),
        ...(offsetId && { offsetId }), filter: new Api.InputMessagesFilterVoice() });
      const rows = messages.slice(0, limit);
      const before = rows.at(-1)?.id;
      return { samples: rows.flatMap((message) => {
        const info = voiceInfo(message, chatId);
        if (!info || info.size > MAX_PROFILE_AUDIO_BYTES) return [];
        return [{ id: message.id, date: new Date(message.date * 1000).toISOString(),
          duration: info.duration, forwarded: Boolean(message.fwdFrom) }];
      }), ...(paged && { next_before: messages.length > limit && before !== offsetId ? before ?? null : null }) };
    });
  }

  async downloadVoiceSample(sessionId: string, chatId: string, messageId: number): Promise<Buffer> {
    return this.withSession(sessionId, async () => {
      const { client, dialog } = await this.selectedDialog(sessionId, chatId);
      if (!dialog) throw new NotFoundException("Locate the chat in the dialog list before importing its voice message.");
      const [message] = await client.getMessages(dialog.peer, { ids: [messageId] });
      const info = voiceInfo(message, chatId);
      if (!info || message.id !== messageId) throw new NotFoundException("Voice message of 1–30 seconds not found in this chat");
      if (info.size > MAX_PROFILE_AUDIO_BYTES) throw new PayloadTooLargeException("Voice message is too large");

      return this.downloadFile(client,message,info.size);
    });
  }

  private async downloadFile(client: TelegramClient<StringSession>, message: Api.Message, size: number,
    signal = AbortSignal.timeout(30_000)) {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of client.iterDownload(message, { limit: size + 1, signal })) {
      bytes += chunk.length;
      if (bytes > size) throw new BadGatewayException("Telegram file size does not match the message");
      chunks.push(chunk);
    }
    if (bytes !== size) throw new BadGatewayException("Incomplete Telegram file");
    return Buffer.concat(chunks, bytes);
  }

  async readEnrollmentPage(sessionId: string, chatId: string, before: number | null, stillAuthorized: () => Promise<boolean>,
    dialogCursor?: string | null, fetchAudio = true): Promise<EnrollmentPage> {
    const skip = {name:null, before:null, skip:true};
    if (!/^[1-9]\d*$/.test(chatId)) return skip;
    const check = async () => {
      if (!await stillAuthorized()) throw new ForbiddenException("Telegram enrollment grant was revoked");
    };
    await check();
    return this.withSession(sessionId, async () => {
      const {client,user} = await this.authorizedSession(sessionId);
      if (user.id === chatId) return skip;
      await check();
      const cursor: EnrollmentCursor | null = dialogCursor ? JSON.parse(dialogCursor) : null;
      let peer: Api.TypeInputPeer;
      let entity: unknown;
      if (cursor && "target" in cursor) {
        if (cursor.target.kind !== "user" || cursor.target.id !== chatId) throw new Error("Enrollment peer changed");
        peer = loadPeer(cursor.target);
        try { entity = await client.getEntity(peer); }
        catch (error) {
          // A stale access hash needs a fresh dialog lookup. Preserve progress through the voice history.
          if (this.errorCode(error) === "PEER_ID_INVALID" || this.errorCode(error) === "USER_ID_INVALID")
            return {name:null,before,dialogCursor:null};
          throw error;
        }
      } else {
        const dialogs = await client.getDialogs({limit:DIALOG_PAGE_SIZE+1,...(cursor && {
          ignorePinned:true,offsetPeer:loadPeer(cursor.peer),offsetId:cursor.id,...(cursor.date && {offsetDate:cursor.date}),
        })});
        const page = dialogs.slice(0,DIALOG_PAGE_SIZE);
        const dialog = page.find(d => d.id?.toString() === chatId);
        if (!dialog) {
          const last = page.at(-1);
          if (!last || dialogs.length <= DIALOG_PAGE_SIZE) return {name:null,before:null};
          const next = JSON.stringify({peer:storePeer(last.inputEntity),id:last.dialog.topMessage,date:last.date || 0});
          return {name:null,before,dialogCursor:next === dialogCursor ? null : next};
        }
        peer = dialog.inputEntity;
        entity = dialog.entity;
      }
      if (!(peer instanceof Api.InputPeerUser) || peer.userId.toString() !== chatId ||
          !(entity instanceof Api.User) || entity.id.toString() !== chatId || entity.bot || entity.self || entity.deleted) return skip;
      const name = [entity.firstName,entity.lastName].filter(Boolean).join(" ") || entity.username || chatId;
      const target = JSON.stringify({target:storePeer(peer)});
      if (!fetchAudio) return {name,before,dialogCursor:target};
      await check();
      const rows = await client.getMessages(peer,{limit:DIALOG_PAGE_SIZE+1,filter:new Api.InputMessagesFilterVoice(),
        ...(before && {offsetId:before})});
      const page = rows.slice(0,DIALOG_PAGE_SIZE);
      for (const message of page) {
        if (!(message instanceof Api.Message) || message.out || message.fwdFrom || message.viaBotId ||
            ("viaBusinessBotId" in message && message.viaBusinessBotId) || message.senderId?.toString() !== chatId ||
            !(message.peerId instanceof Api.PeerUser) || message.peerId.userId.toString() !== chatId) continue;
        const info = voiceInfo(message,chatId);
        if (!info || info.size > MAX_PROFILE_AUDIO_BYTES) continue;
        await check();
        const audio = await this.downloadFile(client,message,info.size);
        await check();
        return {name,audio,before:message.id,dialogCursor:target};
      }
      return {name,before:rows.length>DIALOG_PAGE_SIZE ? page.at(-1)!.id : null,dialogCursor:target};
    },false);
  }

  private async selectedDialog(sessionId: string, chatId: string, cursor?: string) {
    const selected = await this.sessionStore.getSelectedChatIds(sessionId);
    if (!selected.includes(chatId)) throw new ForbiddenException("Select this Telegram chat before reading its messages");
    const { client } = await this.authorizedSession(sessionId);
    const cached = (await this.recalledDialogs(sessionId,[chatId])).get(chatId);
    if (cached) return { client, dialog: cached, next: null };
    const page = await this.readDialogPage(sessionId, client, cursor);
    return { client, dialog: page.dialogs.find((row) => row.id === chatId), next: page.next };
  }

  async search(sessionId: string, query: string, limit = 20) {
    return this.withSession(sessionId, async () => {
      const active = await this.authorizedSession(sessionId);
      const needle = query.trim();
      if (needle.length < 2) throw new Error("Search requires at least 2 characters");
      const max = this.clamp(limit, 1, 50);
      const result = await active.client.invoke(
        new Api.contacts.Search({ q: needle, limit: max, broadcasts: false, bots: false })
      );
      if (!(result instanceof Api.contacts.Found)) return [];

      const entries = [...result.users, ...result.chats].map((entity) => this.toEntityEntry(entity));
      this.rememberEntities(active, entries);
      return entries.map(({ entity: _entity, ...entry }) => entry).slice(0, max);
    });
  }

  async getRecentMessages(sessionId: string, chatNames: string[], limit = 20, allowedChatIds?: string[]) {
    return this.withSession(sessionId, async () => {
      const active = await this.authorizedSession(sessionId);
      if (!Array.isArray(chatNames) || chatNames.length < 1 || chatNames.length > 10)
        throw new Error("Provide 1 to 10 chat names");
      const perChat = this.clamp(limit, 1, 50);
      const selectedIds = allowedChatIds ? new Set(allowedChatIds) : undefined;
      const dialogs = await active.client.getDialogs({ limit: 200 });
      const output = [];

      for (const requestedName of chatNames) {
        const query = requestedName.trim().replace(/^@/, "").toLocaleLowerCase();
        if (!query) continue;
        const matches = dialogs.filter((dialog) => {
          if (selectedIds && !selectedIds.has(dialog.id?.toString() || "")) return false;
          const title = (dialog.title || dialog.name || "").toLocaleLowerCase();
          const username = ((dialog.entity as { username?: string } | undefined)?.username || "")
            .replace(/^@/, "")
            .toLocaleLowerCase();
          const id = dialog.id?.toString() || "";
          return title === query || username === query || id === requestedName.trim();
        });
        if (matches.length !== 1) {
          output.push({
            requested: requestedName,
            error: matches.length ? "Chat name is ambiguous" : "Chat not found in the account's dialogs",
            candidates: matches.slice(0, 5).map((item) => ({ id: item.id?.toString(), title: item.title || item.name })),
          });
          continue;
        }
        const dialog = matches[0];
        const messages = await active.client.getMessages(dialog.entity, { limit: perChat });
        output.push({
          chat: dialog.title || dialog.name || requestedName,
          messages: messages
            .filter((message) => typeof message.message === "string" && message.message.trim())
            .map((message) => ({
              id: message.id,
              date: message.date ? new Date(message.date * 1000).toISOString() : undefined,
              text: message.message,
              senderId: message.senderId?.toString(),
            })),
        });
      }
      return output;
    });
  }

  async sendContextualReply(sessionId:string, ownerId:string, grantId:string, chatId:string, accessHash:string,
    messageId:number, original:string, text:string, randomId:bigint, approve:()=>Promise<void>, voiceDocumentId?:string|null, group?:{peer:Peer;senderId:string|null}) {
    let phase = "acquire_connection";
    return this.withSession(sessionId, async () => {
      phase = "verify_grant";
      if (!(group ? await this.sessionStore.isInvitationGrantActive(sessionId,chatId,grantId)
        : await this.sessionStore.isContextGrantActive(ownerId,sessionId,chatId,grantId)))
        throw new ForbiddenException("Telegram chat access changed");
      const {client}=await this.authorizedSession(sessionId, 15_000);
      const peer=group ? loadPeer(group.peer) : new Api.InputPeerUser({userId:bigInt(chatId),accessHash:bigInt(accessHash)});
      if (utils.getPeerId(peer)!==chatId) throw new ConflictException("Telegram dialog changed");
      // Telegram's by-ID lookup can return a different dialog's message for a user peer.
      phase = "read_original";
      const [row]=await client.getMessages(peer,{ids:[messageId]});
      if (!(row instanceof Api.Message) || row.id!==messageId || row.out || row.fwdFrom || row.viaBotId ||
        ("viaBusinessBotId" in row && row.viaBusinessBotId) || utils.getPeerId(row.peerId)!==chatId ||
        (group ? row.post || row.noforwards || row.ttlPeriod || (row.senderId?.toString() ?? null)!==group.senderId
          : row.fromId && utils.getPeerId(row.fromId)!==chatId) ||
        (voiceDocumentId ? Boolean(row.message) || invitationVoiceDocument(row)?.id !== voiceDocumentId
          : row.message?.replaceAll("\u0000","").trim()!==original))
        throw new ConflictException("Incoming Telegram message changed or was deleted");
      phase = "approve";
      await approve();
      phase = "send_rpc";
      // RANDOM_ID_DUPLICATE can mean Telegram is still processing the original request.
      // Mark delivery confirmed only after the RPC succeeds.
      await client.invoke(new Api.messages.SendMessage({peer, replyTo:new Api.InputReplyToMessage({replyToMsgId:messageId}),
        message:text,randomId:bigInt(randomId.toString())}));
    },false,true).catch(error=>{
      const details=replyFailure(error);
      this.logger.warn({event:"telegram_reply_dispatch_failed",grant_id:grantId,message_id:messageId,phase,...details});
      if (details.retry_after_seconds && phase !== "send_rpc") throw telegramCooldown(details.retry_after_seconds);
      throw error;
    });
  }

  async sendMessage(sessionId: string, recipient: string, message: string) {
    return this.withSession(sessionId, async () => {
      const active = await this.authorizedSession(sessionId);
      const target = recipient.trim();
      const text = message.trim();
      if (!target) throw new Error("Telegram recipient not specified");
      if (!text || text.length > 4096)
        throw new Error("Message text must be 1 to 4096 characters");
      const entity = await this.resolveRecipient(sessionId, active, target);
      const sent = await active.client.sendMessage(entity as never, { message: text });
      return {
        sent: true,
        messageId: sent.id,
        recipient: target,
        date: sent.date ? new Date(sent.date * 1000).toISOString() : undefined,
      };
    });
  }

  private async withSession<T>(sessionId: string, task: () => Promise<T>, useSelector = true, waitForReply = false): Promise<T> {
    if (this.operations.getStore()?.sessionId === sessionId) return task();
    const shared=this.liveConnections?.run(sessionId,live=>this.operations.run({sessionId,useSelector,live},task),waitForReply);
    if (shared) return shared;
    return this.operations.run({ sessionId, useSelector }, async () => {
      const scope = this.operations.getStore()!;
      let floodSeconds = 0;
      try {
        return await task();
      } catch (error) {
        const seconds = Number((error as {seconds?: number})?.seconds);
        if (Number.isSafeInteger(seconds) && seconds > 0) floodSeconds = seconds;
        const invalid = ["AUTH_KEY_UNREGISTERED", "AUTH_KEY_INVALID", "AUTH_KEY_DUPLICATED", "SESSION_REVOKED", "SESSION_EXPIRED"];
        if (scope.token && invalid.includes(this.errorCode(error) ?? "")) await this.sessionStore.revokeById(sessionId);
        throw error;
      } finally {
        clearTimeout(scope.timer);
        try {
          if (scope.active) await scope.active.client.destroy();
        } finally {
          if (scope.token) await this.sessionStore.releaseConnection(sessionId, scope.token, floodSeconds);
        }
      }
    });
  }

  private async authorizedSession(sessionId: string, replyWaitMs?: number): Promise<ActiveTelegramSession> {
    this.assertConfigured();
    const scope = this.operations.getStore();
    if (!scope || scope.sessionId !== sessionId) throw new Error("Telegram connection scope missing");
    if (scope.active) return scope.active;
    if (scope.live) {
      scope.active={...scope.live,entities:scope.useSelector ? this.selectorFor(sessionId) : new Map()};
      return scope.active;
    }
    const stored = await this.sessionStore.getById(sessionId);
    if (!stored) throw new ServiceUnavailableException("Telegram session expired or revoked");
    scope.token = await this.sessionStore.claimConnection(sessionId, replyWaitMs);
    const client = paceTelegramClient(new TelegramClient(new StringSession(stored.telegramSession), this.apiId, this.apiHash, {
      connectionRetries: 1, requestRetries: 1, autoReconnect: false, floodSleepThreshold: 0, catchUp: false,
    }), this.sessionStore.apiQueue);
    scope.active = { client, user: stored.user, entities: new Map() };
    // Close the main MTProto socket before its database lease can be reassigned after a stalled request.
    scope.timer = setTimeout(() => { void client.destroy().catch(() => undefined); }, 90_000);
    scope.timer.unref();
    await client.connect();
    if (scope.useSelector) scope.active.entities=this.selectorFor(sessionId);
    return scope.active;
  }

  private selectorFor(sessionId:string) {
    let selector = this.selectors.get(sessionId);
    if (!selector) selector = new Map();
    this.selectors.delete(sessionId);
    this.selectors.set(sessionId, selector);
    if (this.selectors.size > 64) this.selectors.delete(this.selectors.keys().next().value!);
    return selector;
  }

  private rememberEntities(active: ActiveTelegramSession, entries: DialogEntry[]) {
    for (const { id, entity } of entries) {
      if (entity instanceof Api.User || entity instanceof Api.Chat || entity instanceof Api.Channel) {
        try { active.entities.set(id, utils.getInputPeer(entity)); } catch { /* Telegram can omit access hashes. */ }
      }
    }
    while (active.entities.size > 2000) active.entities.delete(active.entities.keys().next().value!);
  }

  private async resolveRecipient(
    sessionId: string,
    active: ActiveTelegramSession,
    target: string
  ): Promise<unknown> {
    if (active.entities.has(target)) return active.entities.get(target);
    const normalized = target.replace(/^@/, "").toLocaleLowerCase();
    const searchResults = await this.search(sessionId, normalized, 10);
    const exact = searchResults.filter((entry) =>
      entry.username?.toLocaleLowerCase() === normalized ||
      entry.title.toLocaleLowerCase() === normalized ||
      entry.id === target
    );
    if (exact.length === 1) return active.entities.get(exact[0].id);
    if (exact.length > 1) throw new Error("Recipient is ambiguous; specify username or ID");

    const dialogs = await active.client.getDialogs({ limit: 200 });
    const matches = dialogs.filter((dialog) => {
      const title = (dialog.title || dialog.name || "").toLocaleLowerCase();
      const username = ((dialog.entity as { username?: string } | undefined)?.username || "")
        .replace(/^@/, "")
        .toLocaleLowerCase();
      return title === normalized || username === normalized || dialog.id?.toString() === target;
    });
    if (matches.length !== 1) throw new Error(matches.length ? "Recipient is ambiguous" : "Recipient not found");
    return matches[0].entity;
  }

  private toDialog(dialog: { id?: { toString(): string }; title?: string; name?: string; entity?: unknown; isUser?: boolean; isGroup?: boolean; isChannel?: boolean }): DialogEntry {
    const entity = dialog.entity as { username?: string } | undefined;
    const id = dialog.id?.toString() || "";
    return {
      id,
      title: dialog.title || dialog.name || id,
      ...(entity?.username ? { username: entity.username } : {}),
      type: dialog.isUser ? "user" : dialog.isChannel ? "channel" : dialog.isGroup ? "group" : "chat",
      entity,
    };
  }

  private toEntityEntry(entity: Api.TypeUser | Api.TypeChat): DialogEntry {
    const item = entity as unknown as {
      id?: { toString(): string } | number;
      username?: string;
      firstName?: string;
      lastName?: string;
      title?: string;
      className?: string;
    };
    const id = item.id?.toString() || "";
    const title = item.title || [item.firstName, item.lastName].filter(Boolean).join(" ") || item.username || id;
    return {
      id,
      title,
      ...(item.username ? { username: item.username } : {}),
      type: item.username && !item.title ? "user" : item.className?.includes("Channel") ? "channel" : "group",
      entity,
    };
  }

  private toUser(user: Api.TypeUser): TelegramUserInfo {
    const item = user as Api.User;
    return {
      id: item.id.toString(),
      ...(item.username ? { username: item.username } : {}),
      ...(item.firstName ? { firstName: item.firstName } : {}),
    };
  }

  private assertConfigured() {
    if (!this.configured)
      throw new ServiceUnavailableException(
        "Set TELEGRAM_API_ID, TELEGRAM_API_HASH and TELEGRAM_SESSION_ENCRYPTION_KEY in .env"
      );
  }

  private clamp(value: number, min: number, max: number) {
    return Math.max(min, Math.min(max, Math.floor(Number.isFinite(value) ? value : min)));
  }

  private errorCode(error: unknown) {
    const value = error as { errorMessage?: string; message?: string } | null;
    return value?.errorMessage || value?.message?.replace(/\s.*/, "");
  }

  private errorMessage(error: unknown) {
    return error instanceof Error ? error.message : "Unknown Telegram error";
  }

  async onModuleDestroy() {
    this.selectors.clear();
  }
}

function voiceInfo(message: Api.Message | undefined, chatId: string) {
  if (message?.chatId?.toString() !== chatId || !(message.media instanceof Api.MessageMediaDocument)) return;
  const document = message.media.document;
  if (!(document instanceof Api.Document)) return;
  const attribute = document.attributes.find((attr): attr is Api.DocumentAttributeAudio =>
    attr instanceof Api.DocumentAttributeAudio && attr.voice === true);
  if (!attribute || !Number.isFinite(attribute.duration) || attribute.duration < 1 || attribute.duration > 30) return;
  const size = Number(document.size.toString());
  if (!Number.isSafeInteger(size) || size <= 0) return;
  return { size, duration: attribute.duration };
}
