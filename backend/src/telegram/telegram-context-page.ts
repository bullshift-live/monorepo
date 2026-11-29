import { Api, TelegramClient } from "teleproto";
import { TELEGRAM_INVITATION_VOICE_MAX_BYTES, TELEGRAM_INVITATION_VOICE_MAX_SECONDS } from "./telegram-invitation-voice.service";
import bigInt from "big-integer";
import type { StringSession } from "teleproto/sessions";

import { portraitAttachment, type PortraitAttachment } from "./portrait-attachment";

export type Peer = { kind: "user" | "channel" | "chat" | "self"; id: string; hash?: string };
type DialogOffset = { peer: Peer; date: number; id: number };
export type ContextCursor = {
  user_id: string; session_id: string; chat_id: string; grant_id: string;
  invitation_since?: Date;
  attachment_rescan_resume?: number | null;
  reconcile_ids?: number[];
  high_id: number; before_id: number | null; read_older: boolean; failures: number;
  access_hash: string | null; dialog_offset: DialogOffset | null;
};
type ContextMessage = { id: number; date: Date; outgoing: boolean; body: string; actionReplyToId?: number; attachment?: PortraitAttachment; voiceDocumentId?: string; invitationEligible?: boolean; portraitSourceVerified?: boolean };
export type ContextPage = {
  accessHash: string | null; dialogOffset: DialogOffset | null; highId: number; beforeId: number | null;
  freshHead?: boolean | null; deletedIds?: number[]; attachmentRescanResume?: number | null;
  readOlder: boolean; messages: ContextMessage[]; backlog: boolean; readHistory: boolean;
};

export function storePeer(peer: Api.TypeInputPeer): Peer {
  if (peer instanceof Api.InputPeerUser) return { kind: "user", id: String(peer.userId), hash: String(peer.accessHash) };
  if (peer instanceof Api.InputPeerChannel) return { kind: "channel", id: String(peer.channelId), hash: String(peer.accessHash) };
  if (peer instanceof Api.InputPeerChat) return { kind: "chat", id: String(peer.chatId) };
  if (peer instanceof Api.InputPeerSelf) return { kind: "self", id: "" };
  throw new Error("Unsupported Telegram dialog offset");
}

export function loadPeer(peer: Peer): Api.TypeInputPeer {
  switch (peer.kind) {
    case "user": return new Api.InputPeerUser({userId: bigInt(peer.id), accessHash: bigInt(peer.hash!)});
    case "channel": return new Api.InputPeerChannel({channelId: bigInt(peer.id), accessHash: bigInt(peer.hash!)});
    case "chat": return new Api.InputPeerChat({chatId: bigInt(peer.id)});
    case "self": return new Api.InputPeerSelf();
  }
}

export function invitationVoiceDocument(row: Api.Message) {
  if (row.fwdFrom || row.noforwards || row.viaBotId || ("viaBusinessBotId" in row && row.viaBusinessBotId) ||
    !(row.media instanceof Api.MessageMediaDocument) || row.media.ttlSeconds || row.ttlPeriod || !(row.media.document instanceof Api.Document)) return;
  const doc = row.media.document;
  const size = Number(doc.size.toString());
  if (!Number.isSafeInteger(size) || size <= 0 || size > TELEGRAM_INVITATION_VOICE_MAX_BYTES) return;
  const audio = doc.attributes.find((attr): attr is Api.DocumentAttributeAudio =>
    attr instanceof Api.DocumentAttributeAudio && attr.voice === true);
  if (!audio || !Number.isFinite(audio.duration) || audio.duration < 0 || audio.duration > TELEGRAM_INVITATION_VOICE_MAX_SECONDS) return;
  return { id:doc.id.toString(), size };
}

function contextMessage(row: Api.Message | undefined, cursor: ContextCursor): ContextMessage | undefined {
  if (!(row instanceof Api.Message) || !(row.peerId instanceof Api.PeerUser) || row.peerId.userId.toString() !== cursor.chat_id) return;
  const body = row.message?.replaceAll("\u0000", "").trim() || "";
  const date = new Date(row.date * 1000);
  const invitationEligible = !row.fwdFrom && !row.viaBotId &&
    (!row.fromId || row.out || (row.fromId instanceof Api.PeerUser && row.fromId.userId.toString() === cursor.chat_id));
  const reply = row.replyTo;
  const replyId = reply instanceof Api.MessageReplyHeader && !reply.replyToScheduled && !reply.replyToEphemeral &&
    (!reply.replyToPeerId || (reply.replyToPeerId instanceof Api.PeerUser && reply.replyToPeerId.userId.toString() === cursor.chat_id))
    ? reply.replyToMsgId : undefined;
  const attachment = portraitAttachment(row);
  if (body || attachment) return { id: row.id, date, outgoing: Boolean(row.out), body, ...(attachment && {attachment}),
    ...(replyId && replyId > 0 && replyId < row.id ? {actionReplyToId:replyId} : {}),
    portraitSourceVerified: !("viaBusinessBotId" in row && row.viaBusinessBotId), invitationEligible: Boolean(body) && invitationEligible };
  if (!invitationEligible || !cursor.invitation_since || date < cursor.invitation_since) return;
  const voice = invitationVoiceDocument(row);
  if (voice) return { id:row.id,date,outgoing:Boolean(row.out),body:"",voiceDocumentId:voice.id,
    invitationEligible:true,portraitSourceVerified:false };
}

export async function readContextPage(client: TelegramClient<StringSession>, cursor: ContextCursor, limit: number): Promise<ContextPage> {
  const page: ContextPage = {
    accessHash: cursor.access_hash, dialogOffset: null, highId: cursor.high_id, beforeId: cursor.before_id,
    readOlder: cursor.read_older, freshHead: false, messages: [], backlog: false, readHistory: false,
  };
  let peer: Api.InputPeerUser;
  if (cursor.access_hash !== null) {
    peer = new Api.InputPeerUser({ userId: bigInt(cursor.chat_id), accessHash: bigInt(cursor.access_hash) });
  } else {
    const offset = cursor.dialog_offset;
    const dialogs = await client.getDialogs({ limit, ...(offset && { ignorePinned: true, offsetPeer: loadPeer(offset.peer),
      offsetId: offset.id, ...(offset.date > 0 && { offsetDate: offset.date }) }) });
    const found = dialogs.find(d => d.isUser && d.inputEntity instanceof Api.InputPeerUser &&
      d.inputEntity.userId.toString() === cursor.chat_id);
    if (!found || !(found.inputEntity instanceof Api.InputPeerUser)) {
      const last = dialogs.at(-1);
      if (dialogs.length === limit && last) {
        page.dialogOffset = { id: last.dialog.topMessage, date: last.date || 0, peer: storePeer(last.inputEntity) };
        page.backlog = JSON.stringify(page.dialogOffset) !== JSON.stringify(offset);
        if (!page.backlog) page.dialogOffset = null;
      }
      return page;
    }
    peer = found.inputEntity;
    page.accessHash = peer.accessHash.toString();
  }

  const older = cursor.read_older && cursor.before_id !== null;
  const forward = !older && cursor.high_id > 0;
  const rows = await client.getMessages(peer, { limit, ...(older ? { offsetId: cursor.before_id! } :
    forward ? { reverse: true, minId: cursor.high_id } : {}) });
  // Even service and media-only messages advance the cursor. A wrong recipient never contributes text.
  const ids = rows.map(row => row.id).filter(id => id > 0 &&
    (!older || id < cursor.before_id!) && (!forward || id > cursor.high_id));
  if (!forward && rows.length && !ids.length) throw new Error("Telegram history page did not advance");
  const messages = new Map<number, ContextMessage>();
  for (const row of rows) {
    const message = contextMessage(row,cursor);
    if (message && ids.includes(message.id)) messages.set(message.id,message);
  }
  if (cursor.attachment_rescan_resume != null) {
    const upper = cursor.attachment_rescan_resume;
    const archived = await client.getMessages(peer, {limit, ...(upper < 2_147_483_647 && {offsetId:upper+1})});
    const candidates = archived.filter(row => row.id > 0 && row.id <= upper);
    if (archived.length && !candidates.length) throw new Error("Telegram attachment rescan did not advance");
    const now = new Date();
    const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()-29);
    for (const row of candidates) {
      if (row.date * 1000 < monthStart || messages.has(row.id)) continue;
      const message = contextMessage(row,cursor);
      if (message?.attachment) messages.set(row.id,message);
    }
    const oldest = candidates.reduce((id,row) => Math.min(id,row.id),upper);
    page.attachmentRescanResume = !candidates.length || oldest <= 1 || candidates.some(row => row.date * 1000 < monthStart)
      ? null : oldest-1;
  }
  const audit = cursor.reconcile_ids ?? [];
  if (audit.length) {
    // The by-ID API returns one entry per requested ID; a missing message is represented by undefined.
    const current = await client.getMessages(peer, { ids: audit });
    if (current.length !== audit.length || current.some((row,i) => row && row.id !== audit[i])) {
      throw new Error("Incomplete Telegram message verification");
    }
    page.deletedIds = [];
    for (const [i,id] of audit.entries()) {
      const message = contextMessage(current[i],cursor);
      if (message) messages.set(id,message);
      else {
        page.deletedIds.push(id);
        messages.delete(id);
      }
    }
  }
  page.messages = [...messages.values()];
  // Only a complete forward read or the initial newest page can establish freshness.
  // An older history page preserves the previous deadline.
  page.freshHead = older ? null : !forward || rows.length < limit;
  page.readHistory = true;
  if (ids.length) page.highId = Math.max(cursor.high_id, ...ids);
  // Telegram can return a short nonempty page before the start of the dialog.
  // Keep the exclusive bookmark until an empty historical read confirms exhaustion.
  if (!forward) page.beforeId = ids.length ? Math.min(...ids) : null;
  page.readOlder = page.beforeId !== null && !older;
  // Recheck the live head immediately after confirming archive exhaustion.
  page.backlog = page.attachmentRescanResume != null || older || page.beforeId !== null || (forward && ids.length === limit);
  return page;
}
