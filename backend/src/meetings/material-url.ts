import { BadRequestException } from "@nestjs/common";
import { mcpFetch, mcpHttpsUrl } from "../mcp/mcp-http";

const MAX_URL_LENGTH = 2048;
const MAX_BYTES = 1024 * 1024;
const MAX_TEXT_LENGTH = 200_000;
const TIMEOUT_MS = 10_000;

export class MaterialUrlError extends Error {}

export function parseMaterialUrl(value: unknown): string {
  if (typeof value !== "string" || value.length > MAX_URL_LENGTH) {
    throw new BadRequestException("Provide a public HTTPS URL up to 2048 characters");
  }
  try {
    const input = value.trim();
    if (!input || /[\x00-\x1f\x7f]/.test(input)) throw new Error();
    const url = mcpHttpsUrl(input, true).href;
    if (url.length > MAX_URL_LENGTH) throw new Error();
    return url;
  } catch {
    throw new BadRequestException("Provide a public HTTPS URL without credentials or fragment");
  }
}

export async function fetchMaterialUrl(url: string, signal?: AbortSignal): Promise<string> {
  const target = parseMaterialUrl(url);
  const deadline = AbortSignal.timeout(TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;

  let response: Response;
  try {
    response = await mcpFetch(target, {
      headers: { Accept: "text/plain, text/markdown" },
      signal: requestSignal,
    });
  } catch {
    throw materialFetchError(requestSignal);
  }

  try {
    if (!response.ok || response.status === 206 || !response.body) {
      throw new MaterialUrlError("Failed to fetch text from the link");
    }

    const [mediaType, ...parameters] = (response.headers.get("content-type") ?? "").split(";");
    const charsetParameters = parameters
      .map((parameter) => parameter.trim().toLowerCase())
      .filter((parameter) => /^charset\b/.test(parameter));
    const supportedMediaType = ["text/plain", "text/markdown"].includes(mediaType.trim().toLowerCase());
    if (!supportedMediaType || charsetParameters.length > 1
      || charsetParameters.some((parameter) => !/^charset\s*=\s*(?:utf-8|"utf-8")$/.test(parameter))) {
      throw new MaterialUrlError("The link must point to a UTF-8 text file in TXT or Markdown format");
    }
    if (Number(response.headers.get("content-length")) > MAX_BYTES) {
      throw new MaterialUrlError("File at the link exceeds 1 MiB");
    }

    return await readMaterialText(response.body, requestSignal);
  } finally {
    if (response.body && !response.body.locked) await response.body.cancel().catch(() => undefined);
  }
}

async function readMaterialText(body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let decoded = "";

  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        signal.throwIfAborted();
        chunk = await reader.read();
      } catch {
        throw materialFetchError(signal);
      }
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > MAX_BYTES) throw new MaterialUrlError("File at the link exceeds 1 MiB");
      decoded += decodeMaterialText(decoder, chunk.value);
      if (decoded.length > MAX_TEXT_LENGTH) throw new MaterialUrlError("Text at the link exceeds 200,000 characters");
    }

    decoded += decodeMaterialText(decoder);
    const text = decoded.replace(/\r\n?/g, "\n").trim();
    if (!text || text.includes("\0")) throw new MaterialUrlError("No readable text found at the link");
    return text;
  } finally {
    reader.releaseLock();
  }
}

function decodeMaterialText(decoder: TextDecoder, chunk?: Uint8Array): string {
  try {
    return decoder.decode(chunk, { stream: chunk !== undefined });
  } catch {
    throw new MaterialUrlError("Text at the link has invalid UTF-8 encoding");
  }
}

function materialFetchError(signal: AbortSignal): Error {
  return new MaterialUrlError(signal.aborted ? "Link fetch was interrupted" : "Failed to load text from the link");
}
