import { GmailMeetingSuggestions } from "./gmail-meeting-suggestions";
import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { GmailMailbox, GmailMessage, Prisma } from "@prisma/client";
import { DatabaseService } from "../database/database.service";
import { GlassesPreferencesService } from "../notifications/glasses-preferences.service";
import { eligible, header, isAnswered, recipient, type GmailMail } from "./gmail-content";
import { GmailApi, GmailRequestError } from "./gmail-api.service";

type Ref = {id:string;threadId:string};
type History = {messages?:Ref[]; messagesAdded?:{message:Ref}[];messagesDeleted?:{message:Ref}[]};
type Page = {historyId?:string;nextPageToken?:string;messages?:Ref[];history?:History[]};
const everything = {gmailFilter:"all",gmailLabelIds:[]};

export function gmailCard(message:GmailMessage,alert=false) {
  return {id:message.id,name:message.name,subject:message.subject,text:message.preview,recipient:message.recipient,
    sent_at:message.sentAt.toISOString(),alert};
}

@Injectable()
export class GmailSync implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(GmailSync.name);
  private timer?: ReturnType<typeof setInterval>;
  private pending?: Promise<void>;

  constructor(private readonly db:DatabaseService,private readonly api:GmailApi,private readonly prefs:GlassesPreferencesService,
    private readonly suggestions:GmailMeetingSuggestions) {}

  onApplicationBootstrap() {
    this.timer = setInterval(() => {
      this.pending ??= this.backgroundSync().catch(() => this.logger.warn("Gmail meeting suggestion sync will retry"))
        .finally(() => { this.pending = undefined; });
    }, 15000);
    this.timer.unref();
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    await this.pending;
  }

  private async backgroundSync() {
    const boxes = await this.db.gmailMailbox.findMany({
      where: { revoked: false, due: { lte: new Date() } }, orderBy: [{ due: "asc" }, { id: "asc" }], take: 4,
    });
    await Promise.all(boxes.map(box => this.sync(box)));
    await this.suggestions.scan();
  }

  async inbox(userId:string,since:Date) {
    const mailbox = await this.db.gmailMailbox.findUnique({where:{userId}});
    if (!mailbox || mailbox.revoked) return {connected:false,items:[]};
    if (mailbox.due <= new Date()) await this.sync(mailbox);
    const [current,prefs,rows] = await Promise.all([
      this.db.gmailMailbox.findFirst({where:{id:mailbox.id,revoked:false},select:{id:true}}),this.prefs.get(userId),
      this.db.gmailMessage.findMany({where:{mailboxId:mailbox.id,handled:false,sentAt:{gte:since},labels:{hasEvery:["UNREAD","INBOX"]}},
        orderBy:[{sentAt:"desc"},{id:"asc"}]})]);
    if (!current) return {connected:false,items:[]};
    return {connected:true,items:rows.filter(row => eligible(row.labels,prefs)).map(row =>
      gmailCard(row,row.live && prefs.enabled && prefs.gmailEnabled && row.sentAt.getTime() >= prefs.gmailAlertsSince))};
  }

  private async sync(box:GmailMailbox) {
    const claim = randomUUID();
    const locked = await this.db.gmailMailbox.updateMany({where:{id:box.id,due:{lte:new Date()},cursor:box.cursor,page:box.page,revoked:false,claim:box.claim},
      data:{claim,due:new Date(Date.now()+90_000)}});
    if (!locked.count) return;
    try {
      await this.page(box,claim);
    } catch (err) {
      const failure = err instanceof GmailRequestError ? err : undefined;
      const reset = !!(box.cursor || box.page) && [400,404,410].includes(failure?.status ?? 0);
      const delay = Math.min(86_400_000,Math.max(failure?.retryMs ?? 0,5000*2**Math.min(box.failures,6)));
      await this.db.$transaction(async tx => {
        const owner = await tx.gmailMailbox.updateMany({where:{id:box.id,claim},data:{claim:null,due:new Date(Date.now()+(reset?0:delay)),
          failures:reset?0:box.failures+1,...(reset && {cursor:null,page:null,baseline:null,scanned:0})}});
        if (reset && owner.count) await tx.gmailMessage.updateMany({where:{mailboxId:box.id},data:{labels:[],live:false}});
      });
    }
  }

  private async page(box:GmailMailbox,claim:string) {
    const paged:Record<string,string> = {maxResults:"10",...(box.page && {pageToken:box.page})};
    const baseline = box.cursor || box.baseline || (await this.api.request<{historyId:string}>(box,"profile")).historyId;
    if (!baseline) throw new Error("Missing Gmail history cursor");
    const page = box.cursor
      ? await this.api.request<Page>(box,"history",{...paged,startHistoryId:box.cursor})
      : await this.api.request<Page>(box,"messages",{...paged,q:"in:inbox is:unread -in:spam -in:trash -in:sent -in:drafts"});
    const history = page.history ?? [];
    const added = new Set(history.flatMap(h => (h.messagesAdded ?? []).map(v => v.message.id)));
    const deleted = history.flatMap(h => (h.messagesDeleted ?? []).map(v => v.message.id));
    const threads = new Set((page.messages ?? []).concat(history.flatMap(h => [...(h.messages ?? []), ...(h.messagesAdded ?? []).map(entry => entry.message)])).map(m => m.threadId).filter(Boolean));
    const results:{thread:string;messages:GmailMail[]}[] = [];
    const ids = [...threads];
    for (let i=0;i<ids.length;i+=3) {
      results.push(...await Promise.all(ids.slice(i,i+3).map(async thread => {
        try {
          const data = await this.api.request<{messages?:GmailMail[]}>(box,"threads/"+encodeURIComponent(thread),
            {format:"metadata",fields:"messages(id,threadId,snippet,labelIds,internalDate,payload/headers)"});
          return {thread,messages:data.messages ?? []};
        } catch (err) {
          if (err instanceof GmailRequestError && err.status === 404) return {thread,messages:[]};
          throw err;
        }
      })));
    }
    const scanned = box.scanned + (page.messages?.length ?? 0);
    const more = page.nextPageToken && (box.cursor || scanned < 100) ? page.nextPageToken : null;
    const cursor = more ? box.cursor : box.cursor ? page.historyId : baseline;
    if (!more && !cursor) throw new Error("Missing next Gmail history cursor");
    await this.db.$transaction(async tx => {
      const owner = await tx.gmailMailbox.updateMany({where:{id:box.id,claim,revoked:false},data:{
        cursor,baseline:more ? baseline : null,page:more,scanned:more ? scanned : 0,claim:null,failures:0,due:new Date(Date.now()+(more?0:5000))}});
      if (!owner.count) return;
      if (deleted.length) await tx.gmailMessage.updateMany({where:{mailboxId:box.id,source:{in:deleted}},data:{labels:[]}});
      for (const result of results) await this.saveThread(tx,box.id,result.thread,result.messages,added);
    },{timeout:20000});
  }

  private async saveThread(tx:Prisma.TransactionClient,mailboxId:string,thread:string,messages:GmailMail[],added:Set<string>) {
    const pending = messages.filter(m => eligible(m.labelIds ?? [],everything) && !isAnswered(m,messages));
    await tx.gmailMessage.updateMany({where:{mailboxId,thread,source:{notIn:pending.map(m=>m.id)}},data:{labels:[]}});
    const newInbox = messages.filter(m => added.has(m.id) && (m.labelIds ?? []).includes("INBOX")
      && !(m.labelIds ?? []).some(label => ["SENT", "DRAFT", "SPAM", "TRASH"].includes(label)));
    const tracked = new Map([...pending, ...newInbox].map(message => [message.id, message]));
    const pendingIds = new Set(pending.map(message => message.id));
    for (const m of tracked.values()) {
      const fields = {thread,labels:pendingIds.has(m.id) ? m.labelIds ?? [] : [],name:header(m.payload,"From").slice(0,512),recipient:recipient(m),
        subject:header(m.payload,"Subject").slice(0,1024),preview:(m.snippet ?? "").slice(0,700),sentAt:new Date(Number(m.internalDate))};
      await tx.gmailMessage.upsert({where:{mailboxId_source:{mailboxId,source:m.id}},
        update:fields,create:{id:randomUUID(),mailboxId,source:m.id,live:added.has(m.id),meetingScanDue:added.has(m.id) ? new Date() : null,...fields}});
    }
  }
}
