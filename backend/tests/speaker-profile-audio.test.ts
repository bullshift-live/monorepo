import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { decodeSpeakerAudio } from "../src/people/audio-decode";

function fixture(format: string, seconds: number): Buffer {
  return execFileSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
    "-t", String(seconds), "-ac", "2", ...(format === "webm" || format === "ogg" ? ["-c:a", "libopus"] : []),
    "-f", format, "pipe:1",
  ], { maxBuffer: 8 * 1024 * 1024 });
}

test("speaker decoder reads WAV, MP3, OGG and WebM through local pipes and returns mono 16kHz s16le", async () => {
  for (const format of ["wav", "mp3", "ogg", "webm"]) {
    const pcm = await decodeSpeakerAudio(fixture(format, 1.5));
    assert.ok(Math.abs(pcm.length - 48_000) < 4_000, format);
    assert.equal(pcm.length % 2, 0);
    assert.ok(pcm.some((value) => value !== 0));
  }
});

test("speaker decoder rejects playlists, broken media, excessive decoded duration and oversized input", async () => {
  await assert.rejects(decodeSpeakerAudio(Buffer.from("#EXTM3U\nhttps://example.test/remote")), /WAV, MP3, OGG or WebM/);
  await assert.rejects(decodeSpeakerAudio(Buffer.from("OggS")), /Could not decode/);
  await assert.rejects(decodeSpeakerAudio(fixture("ogg", 31)), /30 seconds/);
  await assert.rejects(decodeSpeakerAudio(Buffer.alloc(10 * 1024 * 1024 + 1)), /10 MiB/);
});
