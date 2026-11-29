import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import type { GmailMailbox, Prisma } from "@prisma/client";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseService } from "../database/database.service";
import { chunkMaterial } from "../meetings/material-chunks";
import { GmailApi, GmailRequestError } from "./gmail-api.service";
import { currentText, header, loadTextParts, type GmailMail } from "./gmail-content";

type Document = {id:string; content:null | {title:string; location:string; text:string; date:Date}};
type MessageRef = {id:string};
type HistoryEntry = { messages?:MessageRef[]; messagesAdded?:{message:MessageRef}[]; messagesDeleted?:{message:MessageRef}[];
  labelsAdded?:{message:MessageRef}[]; labelsRemoved?:{message:MessageRef}[] };
type Page = {nextPageToken?:string; historyId?:string; history?:HistoryEntry[]; messages?:MessageRef[]};

@Injectable()
export class GmailKnowledgeWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(GmailKnowledgeWorker.name);
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;

  constructor(private readonly db:DatabaseService, private readonly api:GmailApi) {}

  onModuleInit() {
    this.timer = setInterval(() => {
      if (!this.active) this.active = this.tick().catch(() => this.logger.warn("Gmail knowledge sync will retry"))
        .finally(() => { this.active = undefined; });
    }, 2000);
    this.timer.unref();
  }
  async onModuleDestroy() { clearInterval(this.timer); await this.active; }

  async tick() {
    const claim = randomUUID();
    const [box] = await this.db.$queryRaw<GmailMailbox[]>`UPDATE "GmailMailbox" SET "knowledgeClaim"=${claim}::uuid,
      "knowledgeDue"=now()+interval '3 minutes' WHERE id=(SELECT id FROM "GmailMailbox"
      WHERE "knowledgeEnabled" AND NOT revoked AND "knowledgeDue"<=now() ORDER BY "knowledgeDue",id
      LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`;
    if (!box) return;
    const owned = {id:box.id,knowledgeClaim:claim,knowledgeEnabled:true,revoked:false};
    try {
      const baseline = box.knowledgeHistory ?? box.knowledgeBaseline ??
        (await this.api.request<{historyId:string}>(box,"profile")).historyId;
      const params = {maxResults:"8",...(box.knowledgePage && {pageToken:box.knowledgePage})};
      let page:Page;
      try {
        page = box.knowledgeHistory
          ? await this.api.request<Page>(box,"history",{...params,startHistoryId:box.knowledgeHistory})
          : await this.api.request<Page>(box,"messages",{...params,q:"-in:spam -in:trash -in:drafts"});
      } catch (error) {
        if (!(error instanceof GmailRequestError && (error.status===404 || error.status===400) && (box.knowledgeHistory || box.knowledgePage))) throw error;
        await this.db.$transaction(async tx => {
          const reset = await tx.gmailMailbox.updateMany({where:owned,data:{knowledgeClaim:null,knowledgeDue:new Date(),
            knowledgeHistory:null,knowledgeBaseline:null,knowledgePage:null}});
          if (reset.count) await tx.knowledgeItem.updateMany({where:{gmailMailboxId:box.id},data:{status:"processing"}});
        });
        return;
      }
      const ids = new Set(page.messages?.map(m => m.id));
      for (const entry of page.history ?? []) {
        for (const m of entry.messages ?? []) ids.add(m.id);
        for (const events of [entry.messagesAdded,entry.messagesDeleted,entry.labelsAdded,entry.labelsRemoved]) {
          for (const event of events ?? []) ids.add(event.message.id);
        }
      }
      const documents: Document[] = [];
      for (const id of ids) documents.push(await this.read(box,id));
      const history = page.nextPageToken ? box.knowledgeHistory : box.knowledgeHistory ? page.historyId : baseline;
      if (!page.nextPageToken && !history) throw new Error("Missing Gmail history cursor");
      await this.db.$transaction(async tx => {
        const saved = await tx.gmailMailbox.updateMany({where:owned,data:{knowledgeClaim:null,knowledgeFailures:0,
          knowledgeDue:new Date(Date.now()+(page.nextPageToken ? 0 : 30000)),knowledgePage:page.nextPageToken ?? null,
          knowledgeBaseline:page.nextPageToken ? baseline : null,knowledgeHistory:history}});
        if (!saved.count) return;
        for (const doc of documents) await this.save(tx,box,doc);
        if (!box.knowledgeHistory && !page.nextPageToken)
          await tx.knowledgeItem.deleteMany({where:{gmailMailboxId:box.id,status:"processing"}});
      },{timeout:30000});
    } catch (error) {
      const retry = Math.max(error instanceof GmailRequestError ? error.retryMs : 0,5000 * 2**Math.min(7,box.knowledgeFailures));
      await this.db.gmailMailbox.updateMany({where:owned,data:{knowledgeClaim:null,knowledgeFailures:{increment:1},
        knowledgeDue:new Date(Date.now()+Math.min(86400000,retry))}});
      this.logger.warn("Gmail knowledge page deferred");
    }
  }

  private async read(box:GmailMailbox,id:string):Promise<Document> {
    const path = "messages/"+encodeURIComponent(id);
    let mail:GmailMail;
    try { mail = await this.api.request<GmailMail>(box,path,{format:"full"}); }
    catch (err) { if (err instanceof GmailRequestError && err.status===404) return {id,content:null}; throw err; }
    if (mail.labelIds?.some(label => ["SPAM","TRASH","DRAFT"].includes(label))) return {id,content:null};
    await loadTextParts(mail,async part => (await this.api.request<{data:string}>(box,path+"/attachments/"+encodeURIComponent(part))).data);
    const sender = header(mail.payload,"From");
    const title = (header(mail.payload,"Subject") || sender || "Gmail").slice(0,512);
    const location = [sender,header(mail.payload,"To"),header(mail.payload,"Cc")].filter(Boolean).join(" → ").slice(0,1024);
    const text = [title,location,currentText(mail)].join("\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g,"").slice(0,200000);
    return {id, content:{title:title.replaceAll("\0",""), location:location.replaceAll("\0",""), text, date:new Date(Number(mail.internalDate))}};
  }

  private async save(tx:Prisma.TransactionClient, box:GmailMailbox, doc:Document) {
    const originKey = "gmail:"+box.id+":"+doc.id;
    const where = {userId_originKey:{userId:box.userId,originKey}};
    const data = doc.content;
    if (!data) {
      await tx.knowledgeItem.deleteMany({where:{gmailMailboxId:box.id,originKey}});
      return;
    }
    const contentDigest = createHash("sha256").update(data.text).digest("hex");
    const old = await tx.knowledgeItem.findUnique({where,select:{id:true,status:true,contentDigest:true}});
    if (old?.contentDigest === contentDigest) {
      if (old.status !== "ready") await tx.knowledgeItem.update({where,data:{status:"ready"}});
      return;
    }
    const item = await tx.knowledgeItem.upsert({where,create:{gmailMailboxId:box.id,userId:box.userId,originKey,
      kind:"document",title:data.title,contentDigest,createdAt:data.date},update:{title:data.title,contentDigest,status:"ready"}});
    if (old) await tx.knowledgePassage.deleteMany({where:{itemId:item.id}});
    await tx.knowledgePassage.createMany({data:chunkMaterial(data.text).map(({ordinal,content}) =>
      ({itemId:item.id,ordinal,text:content,location:"Gmail · "+data.location}))});
  }
}
