import { BadRequestException } from "@nestjs/common";
import type { RawData } from "ws";

const HEADER_BYTES = 19;
const MAX_PCM_BYTES = 1024 * 1024;

/** v1: version, 16 UUID bytes, uint16 BE sequence, then mono 16 kHz PCM16LE. */
export function decodeAudioFrame(raw: RawData) {
  const frame = Buffer.isBuffer(raw) ? raw
    : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw);
  const pcmBytes = frame.length - HEADER_BYTES;
  if (frame[0] !== 1 || pcmBytes <= 0 || pcmBytes > MAX_PCM_BYTES || pcmBytes % 2 !== 0) {
    throw new BadRequestException("Invalid binary audio frame");
  }

  const seq = frame.readUInt16BE(17);
  if (seq >= 1000) throw new BadRequestException("Invalid frame number");
  const uuid = frame.toString("hex", 1, 17);
  return {
    request_id: [uuid.slice(0, 8), uuid.slice(8, 12), uuid.slice(12, 16), uuid.slice(16, 20), uuid.slice(20)].join("-"),
    seq,
    sample_rate: 16000,
    audio: frame.toString("base64", HEADER_BYTES),
  };
}
