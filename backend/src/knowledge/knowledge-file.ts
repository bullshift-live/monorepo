import { BadRequestException, PayloadTooLargeException, ServiceUnavailableException, UnsupportedMediaTypeException } from "@nestjs/common";
import { execFile } from "node:child_process";
import { posix, resolve } from "node:path";
import { chunkMaterial } from "../meetings/material-chunks";

export const KNOWLEDGE_BYTES = 20 * 1024 * 1024;
export type KnowledgeFile = Pick<Express.Multer.File, "originalname" | "buffer" | "mimetype">;
const mimeTypes: Record<string, string[]> = {
  ".txt": ["text/plain"],
  ".markdown": ["text/plain", "text/markdown", "text/x-markdown"],
  ".md": ["text/plain", "text/markdown", "text/x-markdown"],
  ".pdf": ["application/pdf"],
  ".docx": ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
};

// Multipart parsers expose raw UTF-8 filename bytes as Latin-1 for browser uploads.
export function browserFilename(raw: string) {
  if (/[^\u0000-\u00ff]/.test(raw)) return raw;
  try { return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(raw, "latin1")); }
  catch { return raw; }
}

export function validateFile(file?: KnowledgeFile) {
  if (!file || !Buffer.isBuffer(file.buffer)) throw new BadRequestException("Choose a document");
  if (file.buffer.length > KNOWLEDGE_BYTES) throw new PayloadTooLargeException("Documents must be 20 MiB or smaller");
  const title = posix.basename(file.originalname.replaceAll("\\", "/")).trim();
  if (!title || title.length > 255 || /[\u0000-\u001f\u007f-\u009f]/.test(title)) throw new BadRequestException("Invalid file name");
  const extension = posix.extname(title).toLowerCase();
  const types = mimeTypes[extension];
  if (!types || !(types.includes(file.mimetype.toLowerCase()) || file.mimetype === "application/octet-stream")) {
    throw new UnsupportedMediaTypeException("Choose a PDF, DOCX, TXT or Markdown document");
  }
  return { title, extension, buffer: file.buffer };
}

let activeParsers = 0;
export function extractBinary(extension: string, buffer: Buffer): Promise<string> {
  if (activeParsers >= 3) throw new ServiceUnavailableException("Document parsers are busy. Try again shortly.");
  activeParsers++;
  return new Promise<string>((done, fail) => {
    const child = execFile("python3", ["-I", resolve(__dirname, "../../scripts/extract-knowledge.py"), extension], {
      env: { PATH: process.env.PATH, LANG: "C.UTF-8" }, timeout: 12_000, killSignal: "SIGKILL", maxBuffer: KNOWLEDGE_BYTES,
    }, (error, output) => {
      if (error) fail(new BadRequestException("Unable to extract this document within the processing limits"));
      else done(output);
    });
    child.stdin!.on("error", () => { /* Child exit callback reports the parse failure. */ });
    child.stdin!.end(buffer);
  }).finally(() => { activeParsers--; });
}

export async function documentPassages(file: ReturnType<typeof validateFile>) {
  let content: string;
  if (file.extension === ".pdf" || file.extension === ".docx") content = await extractBinary(file.extension, file.buffer);
  else {
    try { content = new TextDecoder("utf-8", { fatal: true }).decode(file.buffer); }
    catch { throw new BadRequestException("Text files must contain UTF-8 text"); }
  }
  const pages = file.extension === ".pdf" ? content.split("\f", 10002) : [content];
  if (pages.length > 10001) throw new PayloadTooLargeException("Document exceeds the page limit");
  const passages: { text: string; location: string }[] = [];
  for (const [index, page] of pages.entries()) {
    const normalized = page.replace(/\r\n?/g, "\n");
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(normalized)) throw new BadRequestException("Invalid document text");
    for (const chunk of chunkMaterial(normalized, KNOWLEDGE_BYTES)) {
      const offset = `chars ${chunk.startOffset + 1}–${chunk.endOffset}`;
      passages.push({ text: chunk.content, location: file.extension === ".pdf" ? `p. ${index + 1}, ${offset}` : offset });
    }
  }
  if (!passages.length) throw new BadRequestException("Document contains no extractable text");
  return passages;
}
