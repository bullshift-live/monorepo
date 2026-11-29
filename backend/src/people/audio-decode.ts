import { BadRequestException, PayloadTooLargeException, ServiceUnavailableException } from "@nestjs/common";
import { spawn } from "node:child_process";

export const SPEAKER_UPLOAD_BYTES = 10 * 1024 * 1024;
export const SPEAKER_SAMPLE_RATE = 16_000;
export const MAX_SAMPLE_SECONDS = 30;
export const MAX_ENROLLMENT_SECONDS = 60;
let activeDecoders = 0;

function inputFormat(file: Buffer) {
  if (["RIFF", "RF64"].includes(file.toString("ascii", 0, 4)) && file.toString("ascii", 8, 12) === "WAVE") return "wav";
  if (file.toString("ascii", 0, 4) === "OggS") return "ogg";
  if (file.length >= 4 && file.readUInt32BE(0) === 0x1a45dfa3) return "matroska";
  if (file.toString("ascii", 0, 3) === "ID3" || (file[0] === 0xff && (file[1] & 0xe0) === 0xe0)) return "mp3";
  throw new BadRequestException("Upload a WAV, MP3, OGG or WebM audio file.");
}

export async function decodeSpeakerAudio(file: Buffer, maxSeconds = MAX_SAMPLE_SECONDS): Promise<Buffer> {
  if (!Buffer.isBuffer(file) || !file.length) throw new BadRequestException("Audio file is required.");
  if (file.length > SPEAKER_UPLOAD_BYTES) throw new PayloadTooLargeException("Audio file exceeds 10 MiB.");
  const maxBytes = maxSeconds * SPEAKER_SAMPLE_RATE * 2;
  const format = inputFormat(file);
  if (activeDecoders >= 3) throw new ServiceUnavailableException("Audio decoder is busy. Try again later.");
  activeDecoders++;
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      // Force the demuxer and restrict both input and output to pipes. Uploaded bytes never become filenames.
      const child = spawn("ffmpeg", [
        "-hide_banner", "-loglevel", "error", "-nostdin", ...(format === "wav" ? [] : ["-xerror"]),
        "-max_alloc", "33554432", "-threads", "1", "-protocol_whitelist", "pipe",
        "-f", format, "-i", "pipe:0", "-map", "0:a:0", "-vn", "-sn", "-dn",
        "-ac", "1", "-ar", String(SPEAKER_SAMPLE_RATE), "-f", "s16le", "pipe:1",
      ], { stdio: ["pipe", "pipe", "ignore"], timeout: 8000, killSignal: "SIGKILL" });
      const chunks: Buffer[] = [];
      let bytes = 0;
      child.stdin.on("error", () => { /* A rejected input can close the pipe early. */ });
      child.on("error", () => reject(new ServiceUnavailableException("Audio decoder is unavailable.")));
      child.stdout.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes <= maxBytes) chunks.push(chunk);
        else child.kill("SIGKILL");
      });
      child.on("close", (code) => {
        if (bytes > maxBytes) reject(new BadRequestException(`Audio sample must be at most ${maxSeconds} seconds.`));
        else if (code !== 0 || !bytes) reject(new BadRequestException("Could not decode audio sample."));
        else resolve(Buffer.concat(chunks, bytes));
      });
      child.stdin.end(file);
    });
  } finally {
    activeDecoders--;
  }
}
