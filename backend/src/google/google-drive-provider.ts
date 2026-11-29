import {
  ForbiddenException, HttpException, NotFoundException, PayloadTooLargeException,
  ServiceUnavailableException, UnsupportedMediaTypeException,
} from "@nestjs/common";
import { MATERIAL_FILE_MAX_BYTES, parseMaterialFile } from "../meetings/material-file";

const DRIVE_FILE = "https://www.googleapis.com/auth/drive.file";
const GOOGLE_DOC = "application/vnd.google-apps.document";
const TEXT_LIMIT = 1024 * 1024;
const MIME: Record<string, string> = {
  "text/plain": ".txt", "text/markdown": ".md", "text/x-markdown": ".md",
  "application/pdf": ".pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
};

async function readGoogle(url: URL, options: RequestInit, limit: number, tokenInfo = false): Promise<Buffer> {
  try {
    const response = await fetch(url, { ...options, redirect: "error", cache: "no-store" });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403 || (tokenInfo && response.status === 400)) {
        throw new ForbiddenException("Google access expired or was denied. Choose the file again.");
      }
      if (response.status === 404) throw new NotFoundException("Google Drive file is unavailable");
      throw new ServiceUnavailableException("Google Drive is unavailable");
    }
    if (Number(response.headers.get("content-length")) > limit) {
      await response.body?.cancel();
      throw new PayloadTooLargeException("Google Drive response exceeds the size limit");
    }
    if (!response.body) throw new ServiceUnavailableException("Google Drive returned an empty response");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > limit) {
          await reader.cancel();
          throw new PayloadTooLargeException("Google Drive response exceeds the size limit");
        }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    return Buffer.concat(chunks, bytes);
  } catch (error) {
    if (error instanceof HttpException) throw error;
    throw new ServiceUnavailableException("Google Drive request failed");
  }
}

function json(bytes: Buffer): Record<string, unknown> {
  try {
    const result: unknown = JSON.parse(bytes.toString("utf8"));
    if (result && typeof result === "object" && !Array.isArray(result)) return result as Record<string, unknown>;
  } catch { /* Report a generic error without Google's response. */ }
  throw new ServiceUnavailableException("Invalid response from Google");
}

export async function checkDriveToken(token: string, clientId: string, subject: string, signal: AbortSignal) {
  const info = json(await readGoogle(new URL("https://oauth2.googleapis.com/tokeninfo"), {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" }, signal,
  }, 16 * 1024, true));
  const scopes = typeof info.scope === "string" ? info.scope.split(/\s+/) : [];
  if (info.aud !== clientId || (info.azp !== undefined && info.azp !== clientId) || info.sub !== subject
      || !Number.isFinite(Number(info.expires_in)) || Number(info.expires_in) <= 0 || !scopes.includes("openid")
      || !scopes.includes(DRIVE_FILE) || scopes.some(scope => scope.startsWith("https://www.googleapis.com/auth/drive") && scope !== DRIVE_FILE)) {
    throw new ForbiddenException("Choose the file with the linked Google account and the requested permissions");
  }
}

export async function downloadDriveFile(id: string, key: string | undefined, token: string, signal: AbortSignal, maxBytes?: number) {
  const url = new URL(`https://www.googleapis.com/drive/v3/files/${id}`);
  const headers = { Authorization: `Bearer ${token}`, ...(key && { "X-Goog-Drive-Resource-Keys": `${id}/${key}` }) };
  url.searchParams.set("supportsAllDrives", "true");
  url.searchParams.set("fields", "id,name,mimeType,size,trashed,capabilities(canDownload),isAppAuthorized");
  const meta = json(await readGoogle(url, { headers, signal }, 16 * 1024));
  if (meta.id !== id || meta.trashed === true || meta.isAppAuthorized !== true) throw new NotFoundException("Selected Drive file is unavailable");
  if (!meta.capabilities || (meta.capabilities as Record<string, unknown>).canDownload !== true) {
    throw new ForbiddenException("Downloading this Drive file is disabled");
  }
  const exporting = meta.mimeType === GOOGLE_DOC;
  const mime = exporting ? "text/plain" : meta.mimeType;
  if (typeof mime !== "string" || !Object.hasOwn(MIME, mime)) throw new UnsupportedMediaTypeException("Choose Google Docs, TXT, Markdown, PDF or DOCX");
  const limit = maxBytes ?? (mime.startsWith("text/") ? TEXT_LIMIT : MATERIAL_FILE_MAX_BYTES);
  if (!exporting && Number(meta.size) > limit) throw new PayloadTooLargeException("Drive file exceeds the size limit");
  const name = (typeof meta.name === "string" ? meta.name : "").replace(/[\\/\u0000-\u001f\u007f-\u009f]/g, " ").trim() || "Google Drive";
  const ext = mime === "text/plain" && !exporting && name.toLowerCase().endsWith(".md") ? ".md" : MIME[mime];
  const stem = (name.toLowerCase().endsWith(ext) ? name.slice(0, -ext.length) : name).trim() || "Google Drive";
  url.search = "";
  if (exporting) {
    url.pathname += "/export";
    url.searchParams.set("mimeType", "text/plain");
  } else {
    url.searchParams.set("alt", "media");
    url.searchParams.set("supportsAllDrives", "true");
  }
  const buffer = await readGoogle(url, { headers, signal }, limit);
  return { originalname: stem.slice(0, 255 - ext.length) + ext, mimetype: mime, buffer };
}

export async function readDriveMaterial(id: string, key: string | undefined, token: string, signal: AbortSignal) {
  return parseMaterialFile(await downloadDriveFile(id, key, token, signal));
}
