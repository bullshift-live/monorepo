import { Injectable, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { GmailMailbox } from "@prisma/client";
import { DatabaseService } from "../database/database.service";
import { GoogleProviderService } from "./google-provider.service";
import { GoogleTokenCipher } from "./google-token-cipher";

export class GmailRequestError extends Error {
  constructor(readonly status:number, readonly retryMs=0) { super("Gmail request failed"); }
}

@Injectable()
export class GmailApi {
  private readonly cipher = new GoogleTokenCipher();
  private readonly tokens = new Map<string,{token:string;until:number;credential:string}>();
  constructor(private readonly db:DatabaseService, private readonly google:GoogleProviderService) {}

  async access(box:GmailMailbox) {
    if (box.revoked) throw new NotFoundException("Reconnect Gmail");
    const cached = this.tokens.get(box.id);
    if (cached && cached.until > Date.now() && cached.credential === box.refreshToken) return cached.token;
    const refreshed = await this.google.refreshCalendarAccess(this.cipher.decrypt(box.refreshToken),"gmail");
    if (refreshed.status === "reauthorization_required") {
      await this.invalidate(box);
      throw new NotFoundException("Reconnect Gmail");
    }
    if (refreshed.status !== "ready") throw new GmailRequestError(503,refreshed.retryAfterMs);
    for (const [key,value] of this.tokens) if (value.until <= Date.now()) this.tokens.delete(key);
    this.tokens.set(box.id,{token:refreshed.value,until:Date.now()+5*60_000,credential:box.refreshToken});
    return refreshed.value;
  }

  async invalidate(box:GmailMailbox) {
    this.tokens.delete(box.id);
    await this.db.gmailMailbox.updateMany({where:{id:box.id,refreshToken:box.refreshToken},data:{revoked:true}});
  }

  async request<T>(box:GmailMailbox,path:string,params:Record<string,string>={},body?:object,dispatchToken?:string):Promise<T> {
    const token = dispatchToken ?? await this.access(box);
    const url = new URL("https://gmail.googleapis.com/gmail/v1/users/me/"+path);
    url.search = new URLSearchParams(params).toString();
    let response:Response;
    try {
      response = await fetch(url,{headers:{Authorization:"Bearer "+token,...(body && {"Content-Type":"application/json"})},
        method:body ? "POST" : "GET",body:body && JSON.stringify(body),redirect:"error",signal:AbortSignal.timeout(7000)});
    } catch {throw new GmailRequestError(503);}
    if (response.status === 401) {
      this.tokens.delete(box.id);
      throw new GmailRequestError(401);
    }
    if (!response.ok) {
      const delay = response.headers.get("retry-after") || "";
      const retryMs = /^\d+$/.test(delay) ? Number(delay)*1000 : Math.max(0,Date.parse(delay)-Date.now()) || 0;
      if (response.status === 403) {
        const data = await response.json().catch(()=>null);
        if (!dispatchToken && data?.error?.errors?.some((e:{reason:string}) => e.reason === "insufficientPermissions")) await this.invalidate(box);
      }
      throw new GmailRequestError(response.status,retryMs);
    }
    return response.json() as Promise<T>;
  }

  async mailbox(userId:string) {
    const box = await this.db.gmailMailbox.findUnique({where:{userId}});
    if (!box || box.revoked) throw new NotFoundException("Reconnect Gmail");
    return box;
  }

  async labels(userId:string) {
    const box = await this.mailbox(userId);
    try {
      const result = await this.request<{labels?:{id:string;name:string;type:string}[]}>(box,"labels");
      return {items:(result.labels ?? []).filter(l => l.type === "user").map(({id,name}) => ({id,name}))};
    } catch {throw new ServiceUnavailableException("Gmail labels unavailable");}
  }
}
