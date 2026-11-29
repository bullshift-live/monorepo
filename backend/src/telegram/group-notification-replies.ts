import { replyDocuments } from "./reply-documents";
import { BadGatewayException, ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseService } from "../database/database.service";
import { OpenRouterService } from "../llm/openrouter.service";
import type { Peer } from "./telegram-context-page";
import { TelegramClientService } from "./telegram-client.service";
import { quickReplyChoices, quickReplyInstructions, quickReplySchema, replyInstructions } from "./telegram-reply-context";

type QuotedMessage = {id:number;text:string;link_preview:string|null};
type GroupMessage = {reply_to_id:number|null;link_preview:string|null;quoted:QuotedMessage|null;id:string;grant_id:string;session_id:string;chat_id:string;message_id:number;sender_id:string|null;
  sender_name:string|null;title:string;peer:Peer;body:string;voice_document_id:string|null;approved_text:string|null;
  draft_id:string|null;random_id:bigint|null;sent:boolean};

@Injectable()
export class GroupNotificationReplies {
  constructor(private readonly db:DatabaseService, private readonly llm:OpenRouterService, private readonly tg:TelegramClientService) {}

  private async target(user:string,id:string) {
    const [item] = await this.db.$queryRaw<GroupMessage[]>`SELECT n.*,meta.reply_to_id,meta.link_preview,
      CASE WHEN parent.id IS NOT NULL THEN jsonb_build_object('id',parent.message_id,'text',left(parent.body,4096),
        'link_preview',parent.link_preview) END AS quoted
      FROM telegram_active_group_notification_messages n JOIN telegram_group_notification_messages meta USING(id)
      LEFT JOIN telegram_group_notification_messages parent ON parent.grant_id=n.grant_id AND parent.message_id=meta.reply_to_id
      WHERE n.id=${id}::uuid AND n.user_id=${user}::uuid AND NOT n.outgoing`;
    if (!item) throw new NotFoundException("Group message unavailable");
    return item;
  }

  private async draftId(user:string,item:GroupMessage) {
    const [row] = await this.db.$queryRaw<{draft_id:string}[]>`UPDATE telegram_group_notification_messages m
      SET draft_id=coalesce(m.draft_id,${randomUUID()}::uuid),random_id=coalesce(m.random_id,${randomBytes(8).readBigInt64BE()})
      FROM telegram_active_group_notification_messages n WHERE n.id=m.id AND n.id=${item.id}::uuid
      AND n.user_id=${user}::uuid RETURNING m.draft_id`;
    if (!row) throw new NotFoundException("Group message unavailable");
    return row.draft_id;
  }

  async options(user:string,id:string) {
    const item=await this.target(user,id);
    if (item.approved_text && item.draft_id) return {id:item.draft_id,status:item.sent?"sent":"pending",text:item.approved_text,options:[item.approved_text]};
    if (!this.llm.isConfigured()) throw new ServiceUnavailableException("Reply model unavailable");
    const rows=await this.db.$queryRaw<{id:number;sender:string;speaker:string;text:string}[]>`SELECT message_id AS id,
      coalesce(sender_name,sender_id,'') AS sender, CASE WHEN outgoing THEN 'owner' ELSE 'participant' END AS speaker, body AS text
      FROM telegram_active_group_notification_messages WHERE user_id=${user}::uuid AND grant_id=${item.grant_id}::uuid
      AND message_id<=${item.message_id} ORDER BY message_id DESC LIMIT 100`;
    const messages=rows.reverse();
    const knowledge_documents=await replyDocuments(this.db,user,item.body);
    const input={knowledge_documents,group:item.title,target:{id:item.message_id,text:item.body,reply_to_id:item.reply_to_id,quoted:item.quoted,link_preview:item.link_preview,sender:item.sender_name||item.sender_id},
      messages,owner_style_examples:messages.filter(m=>m.speaker==="owner").slice(-16).map(m=>m.text.slice(0,320))};
    const raw=await this.llm.completeJson(replyInstructions+" Write for the public group chat. "+quickReplyInstructions,
      JSON.stringify(input),{model:process.env.TELEGRAM_PORTRAIT_MODEL?.trim()||"google/gemini-3.8-flash",
      schemaName:"telegram_group_reply",schema:quickReplySchema,maxTokens:2048},AbortSignal.timeout(120000));
    let options:string[];
    try { options=quickReplyChoices(raw); }
    catch (cause) { throw new BadGatewayException("Invalid reply options",{cause}); }
    if (JSON.stringify(knowledge_documents)!==JSON.stringify(await replyDocuments(this.db,user,item.body)))
      throw new ConflictException("Knowledge documents changed during reply generation");
    return {id:await this.draftId(user,item),status:"draft",text:options[0],options};
  }

  async send(user:string,id:string,text:string,selectedDraft?:string) {
    const item=await this.target(user,id);
    const draft=selectedDraft ?? await this.draftId(user,item);
    const current=await this.target(user,id);
    if (current.draft_id!==draft || current.random_id===null) throw new ConflictException("Group reply draft changed");
    if (current.approved_text!==null && current.approved_text!==text) throw new ConflictException("A different reply was already submitted");
    if (current.sent) return {status:"sent"};
    const approve=async () => {
      const count=await this.db.$executeRaw`UPDATE telegram_group_notification_messages m SET approved_text=${text}
        FROM telegram_active_group_notification_messages n WHERE m.id=n.id AND n.id=${id}::uuid AND n.user_id=${user}::uuid
        AND m.draft_id=${draft}::uuid AND (m.approved_text IS NULL OR m.approved_text=${text})`;
      if (!count) throw new ConflictException("Group reply access changed");
    };
    await this.tg.sendContextualReply(item.session_id,user,item.grant_id,item.chat_id,"",item.message_id,item.body,
      text,current.random_id,approve,item.voice_document_id,{peer:item.peer,senderId:item.sender_id});
    await this.db.$executeRaw`UPDATE telegram_group_notification_messages SET sent=true,dismissed=true WHERE id=${id}::uuid AND draft_id=${draft}::uuid`;
    return {status:"sent"};
  }
}
