import "reflect-metadata";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { AppConfigService } from "../src/config/app-config.service";
import { OpenRouterService } from "../src/llm/openrouter.service";
import { WhisperService } from "../src/transcription/whisper.service";
import { TelegramInvitationVoiceService } from "../src/telegram/telegram-invitation-voice.service";

test("invitation voice converts Telegram Opus to 16kHz WAV and uses the configured transcription provider", async t => {
  const note = execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "sine=duration=0.5", "-c:a", "libopus", "-f", "ogg", "pipe:1"]);
  const config = new AppConfigService();
  const whisper = new WhisperService(config);
  const router = new OpenRouterService(config, { fetch });
  const local = t.mock.method(whisper, "transcribe", async () => "готов");
  const remote = t.mock.method(router, "transcribeAudio", async () => "готов");
  const service = new TelegramInvitationVoiceService(config, router, whisper);
  for (const mode of ["whisper", "openrouter"]) {
    Object.assign(config, { audioBackend: mode });
    assert.equal(await service.transcribe(note), "готов");
  }
  for (const mock of [local, remote]) {
    assert.equal(mock.mock.callCount(), 1);
    const [audio] = mock.mock.calls[0].arguments;
    assert.equal(audio.mimeType, "audio/wav");
    const wav = Buffer.from(audio.buffer);
    assert.equal(wav.toString("ascii", 0, 4), "RIFF");
    assert.equal(wav.readUInt32LE(24), 16000);
  }
  await assert.rejects(service.transcribe(Buffer.from("bad media")));
  assert.equal(remote.mock.callCount(), 1);
});

test("a silent voice note completes without blocking the following Telegram messages", async () => {
  const pcm = Buffer.alloc(3200);
  const { wavFromPcm } = await import("../src/assistant/packet");
  const config = Object.assign(new AppConfigService(), { audioBackend: "openrouter", openRouterKey: "test" });
  let response: object = { text: " " };
  const router = new OpenRouterService(config, { fetch: async () => Response.json(response) });
  const voice = new TelegramInvitationVoiceService(config, router, new WhisperService(config));
  const wav = wavFromPcm(pcm, 16000);
  assert.equal(await voice.transcribe(wav), "");
  response = { error: "upstream failed" };
  await assert.rejects(voice.transcribe(wav));
});
