import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { Api, TelegramClient, utils } from "teleproto";
import { DatabaseService } from "../database/database.service";
import { AppConfigService } from "../config/app-config.service";

export const liveAccount = Prisma.sql`s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
  AND EXISTS (SELECT FROM app_users u JOIN auth_identities a ON a.user_id=u.id
    WHERE u.id=s.app_owner_id AND u.personal_telegram_enabled AND a.provider='telegram'
    AND a.subject=s.telegram_user->>'id')`;

@Injectable()
export class TelegramLiveInbox {
  constructor(
    private db: DatabaseService,
    private config: AppConfigService,
  ) {}

  async recover(session: string, token: string, chat?: string) {
    const scope = Prisma.sql`c.session_id=${session}::uuid AND s.id=c.session_id AND s.live_owned AND s.connection_token=${token}::uuid
      AND (s.live_rpc_after IS NULL OR s.live_rpc_after<=now()) AND ${liveAccount}
      ${chat ? Prisma.sql`AND c.chat_id=${chat}` : Prisma.empty}`;
    await this.db.$transaction([
      this.db
        .$executeRaw`UPDATE telegram_context_cursors c SET next_at=least(next_at,now()) FROM telegram_sessions s
        WHERE ${scope} AND c.failures=0`,
      this.db
        .$executeRaw`UPDATE telegram_personal_invitation_cursors c SET next_at=least(next_at,now()) FROM telegram_sessions s
        WHERE ${scope} AND c.failures=0 AND c.lease_token IS NULL`,
    ]);
  }

  async acknowledge(session:string,token:string,chat:string,readMax:number,replied:number[] = []) {
    if (!readMax && !replied.length) return;
    await this.db.$executeRaw`UPDATE telegram_selected_chats g SET
      inbox_read_max=greatest(g.inbox_read_max,${readMax}::int),
      inbox_replied_ids=ARRAY(SELECT DISTINCT id FROM unnest(g.inbox_replied_ids || ${replied}::int[]) id
        WHERE id>greatest(g.inbox_read_max,${readMax}::int) ORDER BY id)
      FROM telegram_sessions s WHERE s.id=g.session_id AND g.session_id=${session}::uuid AND g.chat_id=${chat}
        AND s.connection_token=${token}::uuid AND s.connection_expires_at>clock_timestamp() AND ${liveAccount}
        AND (g.inbox_read_max<${readMax} OR NOT (g.inbox_replied_ids @> ${replied}::int[]))`;
  }

  // History polling also repairs read receipts missed during a disconnect. Avoid
  // extra Telegram requests for dialogs without pending cards or on every history page.
  async reconcileRead(client:TelegramClient,session:string,token:string,chat:string,peer:Api.TypeInputPeer) {
    const due=await this.db.$executeRaw`UPDATE telegram_selected_chats g SET inbox_check_after=now()+interval '1 minute'
      FROM telegram_sessions s WHERE s.id=g.session_id AND s.id=${session}::uuid AND g.chat_id=${chat}
        AND s.connection_token=${token}::uuid AND s.connection_expires_at>now() AND ${liveAccount}
        AND (g.inbox_check_after IS NULL OR g.inbox_check_after<=now())
        AND EXISTS (SELECT FROM telegram_reply_notification_sources n WHERE n.user_id=s.app_owner_id AND NOT n.dismissed
          AND (EXISTS (SELECT FROM telegram_context_cursors c WHERE c.grant_id=n.grant_id AND (c.session_id,c.chat_id)=(g.session_id,g.chat_id))
            OR EXISTS (SELECT FROM telegram_personal_invitation_cursors c WHERE c.grant_id=n.grant_id AND (c.session_id,c.chat_id)=(g.session_id,g.chat_id))))`;
    if (!due) return;
    const result=await client.invoke(new Api.messages.GetPeerDialogs({peers:[peer]}));
    for (const dialog of result.dialogs) if (dialog instanceof Api.Dialog && utils.getPeerId(dialog.peer)===chat)
      await this.acknowledge(session,token,chat,dialog.readInboxMaxId);
  }

  async receive(session: string, token: string, message: Api.Message) {
    const chat = utils.getPeerId(message.peerId);
    if (message.out) {
      const target = sameChatReply(message,chat);
      if (target) await this.acknowledge(session,token,chat,0,[target]);
    }
    if (
      message.fwdFrom ||
      message.viaBotId ||
      message.noforwards ||
      message.ttlPeriod ||
      ("viaBusinessBotId" in message && message.viaBusinessBotId) ||
      message.post
    )
      return;
    const date = new Date(message.date * 1000);
    const text = message.message?.replaceAll("\u0000", "").trim();
    const scope = Prisma.sql`s.id=${session}::uuid AND s.live_owned AND s.connection_token=${token}::uuid
      AND s.connection_expires_at>clock_timestamp() AND ${liveAccount}
      AND g.chat_id=${chat} AND date_trunc('second',g.created_at)<=${date}`;
    // Media enrichment and gap recovery use the same durable per-dialog history
    // cursors. A pushed message must never advance a cursor past missing IDs.
    if (!text) {
      if (message.media instanceof Api.MessageMediaDocument) await this.recover(session, token, chat);
      return;
    }
    if (message.peerId instanceof Api.PeerUser) {
      if (!message.out && message.fromId && utils.getPeerId(message.fromId) !== chat) return;
      await this.db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT set_config('app.personal_invitation_mode',CASE WHEN EXISTS
          (SELECT FROM telegram_personal_invitation_cursors WHERE session_id=${session}::uuid AND chat_id=${chat} AND owns_invitations)
          THEN 'rules' ELSE ${this.config.telegramInvitationMode}::text END,true)`;
        await tx.$executeRaw`INSERT INTO telegram_context_messages
          (user_id,session_id,chat_id,message_id,sent_at,outgoing,body,invitation_eligible,portrait_source_verified,action_reply_to_id)
          SELECT s.app_owner_id,s.id,g.chat_id,${message.id},${date},${!!message.out},${text},true,true,${sameChatReply(message,chat) ?? null}::int
          FROM telegram_sessions s JOIN telegram_selected_chats g ON g.session_id=s.id
          JOIN telegram_portrait_grants p ON (p.user_id,p.session_id,p.chat_id)=(s.app_owner_id,s.id,g.chat_id)
          JOIN telegram_context_cursors c ON c.grant_id=p.grant_id
          WHERE ${scope} AND c.checked AND c.high_id<${message.id}
          ON CONFLICT (user_id,session_id,chat_id,message_id) DO NOTHING`;
      });
    } else if (message.peerId instanceof Api.PeerChat || message.peerId instanceof Api.PeerChannel) {
      const sender =
        message.sender instanceof Api.User
          ? [message.sender.firstName, message.sender.lastName].filter(Boolean).join(" ")
          : null;
      await this.db.$executeRaw`INSERT INTO telegram_group_notification_messages
        (grant_id,session_id,chat_id,message_id,sent_at,outgoing,body,sender_id,sender_name,reply_to_id,link_preview)
        SELECT c.grant_id,s.id,g.chat_id,${message.id},${date},${!!message.out},${text},${message.senderId?.toString() ?? null},${sender},
          ${sameChatReply(message,chat) ?? null}::int,${linkPreview(message)}
        FROM telegram_sessions s JOIN telegram_selected_chats g ON g.session_id=s.id
        JOIN telegram_personal_invitation_cursors c USING(session_id,chat_id)
        WHERE ${scope} AND c.peer->>'kind' IN ('chat','channel') AND c.high_id<${message.id}
        ON CONFLICT (grant_id,message_id) DO NOTHING`;
    }
  }
}

export function sameChatReply(message:Api.Message,chat:string) {
  const reply=message.replyTo;
  if (!(reply instanceof Api.MessageReplyHeader) || reply.replyToScheduled || reply.replyToEphemeral ||
      (reply.replyToPeerId && utils.getPeerId(reply.replyToPeerId)!==chat)) return;
  if (reply.replyToMsgId && reply.replyToMsgId>0 && reply.replyToMsgId<message.id) return reply.replyToMsgId;
}

export function linkPreview(message:Api.Message) {
  const page=message.media instanceof Api.MessageMediaWebPage ? message.media.webpage : undefined;
  if (!(page instanceof Api.WebPage)) return null;
  return [page.url,page.title,page.description].filter(Boolean).join("\n").replaceAll("\u0000","").slice(0,1500);
}
