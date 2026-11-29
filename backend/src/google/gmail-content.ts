export type GmailPart = {
  mimeType?: string; filename?: string; headers?: {name:string; value:string}[];
  body?: {data?:string;attachmentId?:string}; parts?: GmailPart[];
};
export type GmailMail = {
  id:string; threadId:string; labelIds?:string[]; internalDate:string; snippet?:string; payload?:GmailPart;
};
export function header(part:GmailPart | undefined, key:string) {
  return part?.headers?.find(h => h.name.toLowerCase() === key.toLowerCase())?.value ?? "";
}
function address(value:string) {
  if (/[\r\n\0]/.test(value)) return "";
  const match = value.trim().match(/^(?:[^<>]*<([^<>,;\s]+)>|([^<>,;\s]+))$/);
  const email = match?.[1] ?? match?.[2] ?? "";
  return /^[A-Za-z0-9.!#$%&'*+/=?^_\x60{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(email) ? email : "";
}
export function recipient(mail:GmailMail) {
  return address(header(mail.payload,"Reply-To")) || address(header(mail.payload,"From"));
}
export function eligible(labels:string[], prefs:{gmailFilter:string;gmailLabelIds:string[]}) {
  if (!labels.includes("UNREAD") || !labels.includes("INBOX") ||
      ["DRAFT","SENT","TRASH","SPAM"].some(label => labels.includes(label))) return false;
  if (prefs.gmailFilter === "labels") return prefs.gmailLabelIds.some(id => labels.includes(id));
  // Primary is represented by CATEGORY_PERSONAL. Uncategorized inbox mail also appears in Primary.
  return prefs.gmailFilter === "all" || !["CATEGORY_SOCIAL","CATEGORY_PROMOTIONS","CATEGORY_UPDATES","CATEGORY_FORUMS"].some(id => labels.includes(id));
}
function entities(value:string) {
  const named:Record<string,string> = {amp:"&",lt:"<",gt:">",quot:'"',apos:"'",nbsp:" "};
  return value.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[\da-f]+);/gi,(whole,key:string) => {
    if (!key.startsWith("#")) return named[key.toLowerCase()] ?? whole;
    const n = key[1].toLowerCase() === "x" ? parseInt(key.slice(2),16) : Number(key.slice(1));
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
  });
}
function htmlText(value:string, stripQuotes:boolean) {
  if (stripQuotes) value = value.replace(/<blockquote\b[^>]*>[\s\S]*?<\/blockquote\s*>/gi,"");
  return entities(value.replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,"")
    .replace(/<(br\b[^>]*|\/(?:p|div|li|tr|section))>/gi,"\n").replace(/<[^>]+>/g,""));
}
function decode(part:GmailPart) {
  const data = Buffer.from(part.body?.data ?? "","base64url");
  const charset = /charset\s*=\s*["']?([^ "';]+)/i.exec(header(part,"Content-Type"))?.[1] || "utf-8";
  try {return new TextDecoder(charset).decode(data);} catch {return data.toString("utf8");}
}
function partText(part:GmailPart,stripQuotes:boolean):string {
  if (part.filename || /^attachment\b/i.test(header(part,"Content-Disposition"))) return "";
  if (part.mimeType === "text/plain") return decode(part);
  if (part.mimeType === "text/html") return htmlText(decode(part),stripQuotes);
  const parts = part.parts ?? [];
  if (part.mimeType === "multipart/alternative") {
    const plain = parts.find(p => p.mimeType === "text/plain");
    return (plain && partText(plain,stripQuotes)) || parts.map(p => partText(p,stripQuotes)).find(Boolean) || "";
  }
  return parts.map(p => partText(p,stripQuotes)).filter(Boolean).join("\n");
}
export function bodyText(mail:GmailMail,stripQuotes=false) {
  return (mail.payload && partText(mail.payload,stripQuotes) || mail.snippet || "").replace(/\r\n?/g,"\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g,"").replace(/\n[ \t]+/g,"\n").replace(/\n{3,}/g,"\n\n").trim();
}
export function currentText(mail:GmailMail) {
  return bodyText(mail,true).split(/^\s*(?:On .{1,500} wrote:|-----Original Message-----|-- )\s*$/im)[0]
    .split("\n").filter(line => !line.trimStart().startsWith(">")).join("\n").trim();
}
export function isAnswered(mail:GmailMail, thread:GmailMail[]) {
  return thread.some(m => m.labelIds?.includes("SENT") && !m.labelIds.includes("DRAFT") && Number(m.internalDate) > Number(mail.internalDate));
}
export function wireReply(mail:GmailMail, to:string, draft:string, text:string) {
  const sourceId = header(mail.payload,"Message-ID").trim();
  if (!/^<[^<>\s]+@[^<>\s]+>$/.test(sourceId) || !address(to)) throw new Error("Missing reply headers");
  const refs = (header(mail.payload,"References").match(/<[^<>\s]+@[^<>\s]+>/g) ?? []).slice(-12);
  const subject = header(mail.payload,"Subject").replace(/[\r\n]/g," ");
  const encoded = Buffer.from(subject,"utf8").toString("base64");
  const lines = ["To: "+to,"Subject: =?UTF-8?B?"+encoded+"?=","In-Reply-To: "+sourceId,
    "References: "+[...new Set([...refs,sourceId])].join(" "),"Message-ID: <"+draft+"@bullshift.invalid>",
    "MIME-Version: 1.0","Content-Type: text/plain; charset=UTF-8","Content-Transfer-Encoding: base64","",
    Buffer.from(text).toString("base64").match(/.{1,76}/g)?.join("\r\n") ?? ""];
  return Buffer.from(lines.join("\r\n")).toString("base64url");
}

export async function loadTextParts(mail:GmailMail,load:(attachmentId:string)=>Promise<string>) {
  async function visit(part:GmailPart):Promise<void> {
    if (part.filename || /^attachment\b/i.test(header(part,"Content-Disposition"))) return;
    if (part.body?.attachmentId && !part.body.data && ["text/plain","text/html"].includes(part.mimeType ?? "")) {
      part.body.data = await load(part.body.attachmentId);
    }
    for (const child of part.parts ?? []) await visit(child);
  }
  if (mail.payload) await visit(mail.payload);
}
