import { BadRequestException } from "@nestjs/common";
import { record, stringField } from "../common/validation";

export type Packet = { request_id: string; text: string } | { request_id: string; audio: string; sample_rate: number };
export function parsePacket(raw: unknown, maxBytes = 1024 * 1024): Packet {
  const data = record(raw);
  const request_id = stringField(data.request_id, "request_id", 80);
  if (!/^[A-Za-z0-9_-]+$/.test(request_id)) throw new BadRequestException("Invalid request_id");
  if (data.text !== undefined && data.audio !== undefined) throw new BadRequestException("Provide text or audio");
  if (data.text !== undefined) return { request_id, text: stringField(data.text, "text", 12000) };
  if (typeof data.audio !== "string" || !data.audio.length || data.audio.length > 4 * Math.ceil(maxBytes / 3) ||
      data.audio.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data.audio))
    throw new BadRequestException("Expected base64 PCM16 mono");
  const bytes = Buffer.from(data.audio, "base64");
  if (bytes.length > maxBytes || bytes.length % 2 || bytes.toString("base64") !== data.audio)
    throw new BadRequestException("Invalid PCM16");
  if (data.sample_rate !== 16000 && data.sample_rate !== 24000)
    throw new BadRequestException("sample_rate: 16000 or 24000");
  return { request_id, audio: data.audio, sample_rate: data.sample_rate };
}

export function wavFromPcm(audio: string | Buffer, rate: number): Buffer {
  const pcm = typeof audio === "string" ? Buffer.from(audio, "base64") : audio;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.writeUInt32LE(36 + pcm.length, 4); header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
