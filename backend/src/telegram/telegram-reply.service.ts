import { replyDocuments } from "./reply-documents";
import { BadGatewayException, HttpException, ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { DatabaseService } from "../database/database.service";
import { OpenRouterContextLengthError, OpenRouterService } from "../llm/openrouter.service";
import { PeopleService } from "../people/people.service";
import { listPersonCommitments } from "../people/chat-actions";
import { TelegramClientService } from "./telegram-client.service";
import { composeTelegramReply, quickReplyChoices, quickReplyInstructions, quickReplySchema, replyInstructions, type ReplyTurn } from "./telegram-reply-context";

type Scope = {user_id:string; person_id:string; session_id:string; grant_id:string; chat_id:string};
type Target = Scope & {reply_to_id:number|null;id:number; text:string; access_hash:string|null; high_id:number;voice_document_id:string|null;revision:string};
type Draft = {id:string; text:string; dispatch_started:boolean; sent:boolean; source_digest:string; random_id:bigint};
const digest = (text:string) => createHash("sha256").update(text).digest("hex");
const draftView = (d:Draft) => ({id:d.id, text:d.text, status:d.sent ? "sent" : d.dispatch_started ? "pending" : "draft"});
// A checked voice document and its nonempty transcript can be replied to independently of portrait extraction.
export const replySource = Prisma.sql`(m.portrait_source_verified OR (m.voice_document_id IS NOT NULL AND NOT m.outgoing))`;
export const replyRevision = Prisma.sql`encode(sha256(convert_to(m.body,'UTF8') ||
  CASE WHEN m.voice_document_id IS NULL THEN ''::bytea ELSE decode('00','hex') || convert_to(m.voice_document_id,'UTF8') END),'hex')`;
const visible = Prisma.sql`(${replySource} AND m.invitation_eligible AND btrim(m.body)<>'' OR m.portrait_source_verified AND m.portrait_attachment_text IS NOT NULL)`;
const incoming = Prisma.sql`${replySource} AND m.invitation_eligible AND NOT m.outgoing AND btrim(m.body)<>''`;
function scope(user:string, person:string, grant?:string) {
  return Prisma.sql`g.user_id=${user}::uuid AND g.person_id=${person}::uuid ${grant ? Prisma.sql`AND g.grant_id=${grant}::uuid` : Prisma.empty}`;
}
const chat = Prisma.sql`telegram_portrait_grants g JOIN telegram_context_messages m USING (user_id,session_id,chat_id)`;

@Injectable()
export class TelegramReplyService {
  constructor(private readonly db:DatabaseService, private readonly people:PeopleService, private readonly llm:OpenRouterService,
    private readonly telegram:TelegramClientService) {}

  async list(user:string, person:string, before?:number, grant?:string) {
    // A contact normally has one personal dialog. Keep a pagination cursor pinned to its original grant.
    const [source] = await this.db.$queryRaw<{grant_id:string;backfilling:boolean}[]>`
      SELECT g.grant_id,(NOT c.checked OR c.before_id IS NOT NULL) AS backfilling
      FROM telegram_portrait_grants g JOIN telegram_context_cursors c USING(grant_id)
      WHERE ${scope(user,person,grant)} ORDER BY c.portrait_bootstrap_at DESC,g.grant_id LIMIT 1`;
    if (!source) {
      if (grant) throw new NotFoundException("Telegram chat access changed");
      return {grant_id:null, items:[], next_before:null, backfilling:false};
    }
    const rows = await this.db.$queryRaw<{id:number;text:string;sent_at:Date}[]>`
      SELECT m.message_id AS id,m.body AS text,m.sent_at FROM ${chat}
      WHERE ${scope(user,person,source.grant_id)} AND ${incoming} AND m.message_id < ${before ?? 2147483648}::bigint
      ORDER BY m.message_id DESC LIMIT 21`;
    return {...source, items:rows.slice(0,20), next_before:rows.length>20 ? rows[19].id : null};
  }

  private async target(user:string, person:string, grant:string, id:number) {
    const [row] = await this.db.$queryRaw<Target[]>`SELECT g.*,m.action_reply_to_id AS reply_to_id,m.message_id AS id,m.body AS text,c.access_hash,m.voice_document_id,${replyRevision} AS revision,
      (SELECT max(h.message_id) FROM telegram_context_messages h WHERE h.user_id=g.user_id
        AND h.session_id=g.session_id AND h.chat_id=g.chat_id) AS high_id FROM ${chat} JOIN telegram_context_cursors c USING(grant_id)
      WHERE ${scope(user,person,grant)} AND ${incoming} AND m.message_id=${id}`;
    if (!row) throw new NotFoundException("Incoming Telegram message is no longer available");
    return row;
  }

  private async *history(t:Target, quick:boolean):AsyncGenerator<ReplyTurn> {
    // Glasses options are latency sensitive. Anchor the window to the notification
    // so a later burst cannot push the conversation we are replying to out of view.
    if (quick) {
      const rows = await this.db.$queryRaw<ReplyTurn[]>`SELECT m.message_id AS id,
        CASE WHEN NOT m.invitation_eligible THEN 'attachment' WHEN m.outgoing THEN 'owner' ELSE 'contact' END AS speaker,
        m.sent_at, left(CASE WHEN m.invitation_eligible THEN m.body ELSE '' END,2048) AS text,
        m.action_reply_to_id AS reply_to_id,left(m.portrait_attachment_text,1024) AS attachment FROM ${chat}
        WHERE ${scope(t.user_id,t.person_id,t.grant_id)} AND ${visible} AND m.message_id<=${t.id}
        ORDER BY (m.message_id=${t.reply_to_id}::int) DESC, m.message_id DESC LIMIT 64`;
      yield* rows.sort((a,b)=>a.id-b.id);
      return;
    }
    let after=0;
    for (;;) {
      const rows = await this.db.$queryRaw<ReplyTurn[]>`SELECT m.message_id AS id,
        CASE WHEN NOT m.invitation_eligible THEN 'attachment' WHEN m.outgoing THEN 'owner' ELSE 'contact' END AS speaker,
        m.sent_at, CASE WHEN m.invitation_eligible THEN m.body ELSE '' END AS text,
        m.action_reply_to_id AS reply_to_id, m.portrait_attachment_text AS attachment FROM ${chat}
        WHERE ${scope(t.user_id,t.person_id,t.grant_id)} AND ${visible}
        AND m.message_id>${after} AND m.message_id<=${t.high_id} ORDER BY m.message_id LIMIT 256`;
      for (const row of rows) yield row;
      if (rows.length<256) return;
      after=rows.at(-1)!.id;
    }
  }

  private async metadata(t:Target, quick:boolean) {
    const roster = Prisma.sql`SELECT m.id FROM meetings m WHERE m.user_id=${t.user_id}::uuid AND (
      m.person_id=${t.person_id}::uuid OR EXISTS (SELECT 1 FROM meeting_participants r
        WHERE r.meeting_id=m.id AND r.person_id=${t.person_id}::uuid))`;
    const [person, portrait, reports, tasks, agreements, documents, decisions, knowledge_documents] = await Promise.all([
      this.people.get(t.user_id,t.person_id), this.people.telegramPortrait(t.user_id,t.person_id),
      this.db.$queryRaw<{title:string; summary:string}[]>`
        WITH roster AS (${roster})
        SELECT m.title, CASE WHEN jsonb_typeof(COALESCE(r.reviewed_payload,r.payload)->'summary')='string'
          THEN left(COALESCE(r.reviewed_payload,r.payload)->>'summary',3000) ELSE '' END AS summary
        FROM roster JOIN meetings m ON m.id=roster.id JOIN meeting_reports r ON r.meeting_id=m.id
        WHERE r.status='ready' AND r.confirmed_at IS NOT NULL ORDER BY r.confirmed_at DESC,r.id DESC LIMIT 20`,
      listPersonCommitments(this.db,t.user_id,t.person_id,"open",0,100),
      this.people.telegramAgreements(t.user_id,t.person_id),
      this.db.$queryRaw<{title:string; excerpt:string}[]>`
        WITH roster AS (${roster}), docs AS (
          SELECT k.id,k.title,p.text,k.created_at,p.ordinal FROM knowledge_passages p JOIN knowledge_items k ON k.id=p.item_id
          WHERE k.user_id=${t.user_id}::uuid AND k.enabled AND k.status='ready' AND k.kind='document' AND (
            k.person_id=${t.person_id}::uuid OR EXISTS (SELECT 1 FROM meeting_knowledge_sources s JOIN roster r ON r.id=s.meeting_id
              WHERE s.item_id=k.id AND s.user_id=k.user_id))
          UNION ALL
          SELECT f.id,f.title,left(f.content,24000),f.created_at,0 FROM meeting_materials f JOIN roster r ON r.id=f.meeting_id
            WHERE f.status='ready' AND f.origin_key IS NULL AND f.type IN ('file','note','url') AND f.content IS NOT NULL
        ) SELECT title,left(text,3000) AS excerpt FROM docs
        ORDER BY ts_rank(to_tsvector('simple',text),plainto_tsquery('simple',${t.text})) DESC,created_at DESC,id,ordinal LIMIT 24`,
      this.db.$queryRaw<{title:string}[]>`SELECT k.title FROM knowledge_items k WHERE k.user_id=${t.user_id}::uuid
        AND k.person_id=${t.person_id}::uuid AND k.kind='decision' AND k.enabled AND k.status='ready'
        AND (k.source_id IS NULL OR EXISTS (SELECT 1 FROM knowledge_items src WHERE src.id=k.source_id
          AND src.user_id=k.user_id AND src.kind='document' AND src.enabled AND src.status='ready'))
        AND (k.call_event_id IS NULL OR EXISTS (SELECT 1 FROM knowledge_call_evidence e WHERE e.user_id=k.user_id
          AND e.person_id=k.person_id AND e.event_id=k.call_event_id))
        AND (k.telegram_message_id IS NULL OR (k.telegram_grant_id=${t.grant_id}::uuid AND EXISTS (
          SELECT 1 FROM knowledge_telegram_evidence e WHERE e.user_id=k.user_id AND e.person_id=k.person_id
            AND e.grant_id=k.telegram_grant_id AND e.message_id=k.telegram_message_id)))
        ORDER BY k.created_at DESC,k.id LIMIT 100`,
      quick ? replyDocuments(this.db,t.user_id,t.text) : [],
    ]);
    return {knowledge_documents,name:person.name, notes:person.notes, portrait:portrait.summary, documents, decisions, reports,
      agreements:agreements.slice(0,100).map(a=>a.text), tasks:tasks.map(r=>({who:r.who,what:r.what,due_date:r.due_date}))};
  }

  async draft(user:string, person:string, grant:string, id:number, quick=false) {
    const target = await this.target(user,person,grant,id);
    const existing = await this.db.$queryRaw<Draft[]>`SELECT * FROM telegram_reply_drafts WHERE
      grant_id=${grant}::uuid AND person_id=${person}::uuid AND message_id=${id} AND dispatch_started`;
    if (existing[0]) return draftView(existing[0]);
    if (!this.llm.isConfigured()) throw new ServiceUnavailableException("Reply model is not configured");
    const context = await this.metadata(target,quick);
    const contextRevision = digest(JSON.stringify(context));
    const assertCurrent = async () => {
      if ((await this.target(user,person,grant,id)).revision!==target.revision) throw new ConflictException("Telegram message changed");
      if (digest(JSON.stringify(await this.metadata(target,quick)))!==contextRevision)
        throw new ConflictException("Contact context changed; prepare the reply again");
    };
    let alternatives:string[] = [];
    const text = await composeTelegramReply(this.history(target,quick),{id,text:target.text}, context,async (task,input)=>{
      await assertCurrent();
      const summary=task==="summary", key=summary?"summary":"text";
      try {
        const choices=quick && !summary;
        const result=await this.llm.completeJson(replyInstructions + (summary
          ? " Summarize ALL history so far for the target reply. Keep ownership, material facts, dates, unresolved questions and short authentic examples of the owner's phrasing."
          : choices ? " "+quickReplyInstructions : " Return only the proposed reply in text."), JSON.stringify(input),{
          model:process.env.TELEGRAM_PORTRAIT_MODEL?.trim() || "google/gemini-3.8-flash", schemaName:"telegram_reply_"+key,
          schema:choices?quickReplySchema:{type:"object",properties:{[key]:{type:"string"}},additionalProperties:false,required:[key]},maxTokens:summary?4096:2048,
        },AbortSignal.timeout(120_000));
        if (choices) {
          const [text,...other]=quickReplyChoices(result);
          alternatives=other;
          return {text};
        }
        return result;
      } catch(error) {
        if (error instanceof OpenRouterContextLengthError) throw error;
        throw new BadGatewayException("Telegram reply generation failed",{cause:error});
      }
    });
    await assertCurrent();
    const row=await this.saveDraft(target,text);
    return {...draftView(row), ...(quick && {options:[...new Set([row.text,...(row.dispatch_started?[]:alternatives)])]})};
  }

  async fixedDraft(user:string,person:string,grant:string,id:number,revision:string,text:string) {
    const target=await this.target(user,person,grant,id);
    if (target.revision!==revision) throw new ConflictException("Telegram message changed");
    return draftView(await this.saveDraft(target,text));
  }

  private async saveDraft(target:Target,text:string) {
    const [row] = await this.db.$queryRaw<Draft[]>`INSERT INTO telegram_reply_drafts
      (id,grant_id,person_id,message_id,source_digest,text,random_id)
      SELECT ${randomUUID()}::uuid,g.grant_id,g.person_id,m.message_id,${target.revision},${text},${randomBytes(8).readBigInt64BE()}
      FROM ${chat} WHERE ${scope(target.user_id,target.person_id,target.grant_id)} AND ${incoming} AND m.message_id=${target.id} AND ${replyRevision}=${target.revision}
      ON CONFLICT(grant_id,person_id,message_id) DO UPDATE SET
        id=CASE WHEN NOT telegram_reply_drafts.dispatch_started AND telegram_reply_drafts.source_digest<>excluded.source_digest
          THEN excluded.id ELSE telegram_reply_drafts.id END,
        text=CASE WHEN telegram_reply_drafts.dispatch_started THEN telegram_reply_drafts.text ELSE excluded.text END,
        source_digest=CASE WHEN telegram_reply_drafts.dispatch_started THEN telegram_reply_drafts.source_digest ELSE excluded.source_digest END
      RETURNING *`;
    if (!row) throw new ConflictException("Telegram chat or message changed");
    return row;
  }

  private async findDraft(user:string, person:string, draftId:string) {
    const [d] = await this.db.$queryRaw<(Draft & {grant_id:string;message_id:number})[]>`
      SELECT d.* FROM telegram_reply_drafts d JOIN telegram_portrait_grants g ON g.grant_id=d.grant_id AND g.person_id=d.person_id
      WHERE ${scope(user,person)} AND d.id=${draftId}::uuid`;
    if (!d) throw new NotFoundException("Telegram reply unavailable");
    return d;
  }

  async status(user:string, person:string, draftId:string) {
    return draftView(await this.findDraft(user,person,draftId));
  }

  async send(user:string, person:string, draftId:string, text:string) {
    const d=await this.findDraft(user,person,draftId);
    if (d.dispatch_started && d.text!==text) throw new ConflictException("A different reply was already submitted");
    if (d.sent) return {status:"sent"};
    const pendingSource = "Delivery is unconfirmed and the original message changed. Check the Telegram chat.";
    const t = await this.target(user,person,d.grant_id,d.message_id).catch(error=>{
      if (d.dispatch_started && error instanceof NotFoundException) throw new ConflictException(pendingSource);
      throw error;
    });
    if (t.revision!==d.source_digest) throw new ConflictException(d.dispatch_started ? pendingSource : "Telegram message changed; prepare a new reply");
    if (!t.access_hash) throw new ServiceUnavailableException("Telegram chat is still syncing");
    // Freeze the user's exact approved payload before the network call. All retries (including on another replica)
    // reuse this random_id and text, even if Telegram delivered the message before the original HTTP response was lost.
    const check = async () => {
      const [current] = await this.db.$queryRaw<{id:string}[]>`UPDATE telegram_reply_drafts AS d SET dispatch_started=true,text=${text}
        FROM ${chat} WHERE d.id=${draftId}::uuid AND d.grant_id=g.grant_id AND d.person_id=g.person_id
        AND ${scope(user,person,d.grant_id)} AND ${incoming} AND m.message_id=d.message_id AND ${replyRevision}=${t.revision}
        AND d.source_digest=${d.source_digest} AND (NOT d.dispatch_started OR d.text=${text}) RETURNING d.id`;
      if (!current) throw new ConflictException("Telegram chat, message or approved reply changed");
    };
    try {
      await this.telegram.sendContextualReply(t.session_id,user,t.grant_id,t.chat_id,t.access_hash,d.message_id,t.text,text,d.random_id,check,t.voice_document_id);
    } catch(error) {
      if (d.dispatch_started && error instanceof ConflictException) throw new ConflictException(pendingSource);
      if (error instanceof HttpException) throw error;
      throw new BadGatewayException("Telegram delivery was not confirmed; retry with the same reply");
    }
    await this.db.$executeRaw`UPDATE telegram_reply_drafts SET sent=true WHERE id=${draftId}::uuid AND dispatch_started AND text=${text}`;
    return {status:"sent"};
  }
}
