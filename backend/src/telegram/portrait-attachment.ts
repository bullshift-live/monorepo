import { BadRequestException } from "@nestjs/common";
import { posix } from "node:path";
import { Api, utils } from "teleproto";
import { extractBinary, KNOWLEDGE_BYTES, validateFile } from "../knowledge/knowledge-file";
import type { OpenRouterService } from "../llm/openrouter.service";

export type PortraitAttachment = { id: string; name: string; mime: string; size: number };
export const portraitAttachmentByteLimit = KNOWLEDGE_BYTES;
const formats: Record<string,string> = {
  ".jpg":"image/jpeg", ".jpeg":"image/jpeg", ".png":"image/png", ".webp":"image/webp",
  ".txt":"text/plain", ".md":"text/markdown", ".markdown":"text/markdown", ".pdf":"application/pdf",
  ".docx":"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

export function portraitAttachment(row: Api.Message): PortraitAttachment | undefined {
  const media = row.media;
  if (row.noforwards || row.ttlPeriod || row.viaBotId || ("viaBusinessBotId" in row && row.viaBusinessBotId)) return;
  if (!(media instanceof Api.MessageMediaDocument || media instanceof Api.MessageMediaPhoto) || media.ttlSeconds) return;
  if (media instanceof Api.MessageMediaPhoto && media.photo instanceof Api.Photo && media.photo.sizes.length) {
    const size = Number(utils.getFileInfo(media).size);
    if (size > 0 && size <= KNOWLEDGE_BYTES) return { id:String(media.photo.id), name:"photo.jpg", mime:"image/jpeg", size };
  }
  if (!(media instanceof Api.MessageMediaDocument && media.document instanceof Api.Document)) return;
  const doc = media.document;
  if (doc.attributes.some(attr => attr instanceof Api.DocumentAttributeSticker || attr instanceof Api.DocumentAttributeAnimated)) return;
  const size = Number(doc.size);
  if (!Number.isSafeInteger(size) || size <= 0 || size > KNOWLEDGE_BYTES) return;
  const declared = doc.mimeType.toLowerCase();
  const defaultExt = Object.keys(formats).find(ext => formats[ext] === declared);
  const filename = doc.attributes.find(attr => attr instanceof Api.DocumentAttributeFilename)?.fileName;
  const name = posix.basename((filename || (defaultExt ? "file" + defaultExt : "")).replaceAll("\\","/")).trim();
  if (!name || name.length > 255 || /[\p{Cc}]/u.test(name)) return;
  const mime = formats[posix.extname(name).toLowerCase()];
  if (!mime || !(declared === mime || declared === "application/octet-stream" ||
      (mime === "text/markdown" && ["text/plain","text/x-markdown"].includes(declared)))) return;
  return { id:String(doc.id), name, mime, size };
}

export async function extractPortraitAttachment(attachment: PortraitAttachment, bytes: Buffer,
  llm: Pick<OpenRouterService,"describeAttachment">, model: string, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!bytes.length || bytes.length > KNOWLEDGE_BYTES) throw new BadRequestException("Invalid attachment size");
  let text: string;
  if (attachment.mime.startsWith("image/") || attachment.mime === "application/pdf") {
    // Send PDFs with their rendered pages: a text layer may contain just a
    // running header while the actual manual consists of scans and diagrams.
    text = await llm.describeAttachment(model, attachment.mime, attachment.name, bytes, signal);
  } else {
    const file = validateFile({originalname:attachment.name,mimetype:attachment.mime,buffer:bytes});
    if (file.extension === ".docx") {
      text = await extractBinary(file.extension,file.buffer);
    } else {
      try { text = new TextDecoder("utf-8",{fatal:true}).decode(bytes); }
      catch { throw new BadRequestException("Invalid UTF-8 document"); }
    }
  }
  const cleaned = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g," ").trim();
  return cleaned.length <= 16_000 ? cleaned : cleaned.slice(0,15_980).replace(/[\uD800-\uDBFF]$/u,"") + "\n[Текст сокращён]";
}
