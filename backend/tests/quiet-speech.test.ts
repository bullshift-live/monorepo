import assert from "node:assert/strict";
import { test } from "node:test";
import { amplifyQuietSpeech } from "../src/transcription/quiet-speech";

function tone(rate: number, peak: number, hz = 250) {
  const pcm = Buffer.alloc(rate * 2);
  for (let n = 0; n < rate; n++) {
    pcm.writeInt16LE(Math.round(peak * Math.sin(2 * Math.PI * n * hz / rate)), n * 2);
  }
  return pcm;
}

test("mains hum stays below speaker activity while a low voice remains audible over the hum", () => {
  for (const rate of [16_000, 24_000]) {
    for (const hz of [50, 60]) {
      const hum = tone(rate, 45, hz); // 32 counts RMS, below the original speaker gate.
      const voice = tone(rate, 45, 75);
      const overtone = tone(rate, 25, 225);
      for (let byte = 0; byte < voice.length; byte += 2) {
        voice.writeInt16LE(voice.readInt16LE(byte) + overtone.readInt16LE(byte) + hum.readInt16LE(byte), byte);
      }
      const prepared = amplifyQuietSpeech(Buffer.concat([hum, hum, voice]), rate);
      assert.ok(prepared.subarray(0, hum.length * 2).equals(Buffer.concat([hum, hum])), "steady hum was amplified");
      assert.ok(rms(prepared.subarray(hum.length * 2)) > 4 * rms(voice));
    }
  }
});

function rms(pcm: Buffer) {
  let sum = 0;
  for (let n = 0; n < pcm.length; n += 2) sum += pcm.readInt16LE(n) ** 2;
  return Math.sqrt(sum / (pcm.length / 2));
}

for (const rate of [16_000, 24_000]) {
  test("quiet speech between louder turns is raised at " + rate + " Hz", () => {
    const quiet = tone(rate, 55); // -58.5 dBFS RMS, below the speaker activity gate.
    const normal = tone(rate, 4000);
    const loud = tone(rate, 9000);
    const original = Buffer.concat([normal, quiet, loud]);
    const processed = amplifyQuietSpeech(original, rate);
    assert.equal(processed.length, original.length);
    assert.ok(processed.subarray(0, normal.length).equals(normal));
    assert.ok(processed.subarray(normal.length + quiet.length).equals(loud));
    assert.ok(rms(processed.subarray(normal.length, normal.length + quiet.length)) > 4 * rms(quiet));
    assert.ok(original.subarray(normal.length, normal.length + quiet.length).equals(quiet));
  });
}

test("silence, DC offset and low-level broadband noise retain their original level", () => {
  const rate = 16_000;
  const noise = Buffer.alloc(rate * 2);
  let seed = 42;
  for (let n = 0; n < noise.length; n += 2) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    noise.writeInt16LE((seed >>> 25) - 64, n);
  }
  for (const pcm of [Buffer.alloc(rate * 2), Buffer.alloc(rate * 2, 37), tone(rate, 12), noise]) {
    assert.ok(amplifyQuietSpeech(pcm, rate).equals(pcm));
  }
});
