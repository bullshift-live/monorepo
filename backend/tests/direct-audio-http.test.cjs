require("reflect-metadata");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { once } = require("node:events");
const WebSocket = require("ws");

test("OpenRouter STT and text model work through HTTP, live socket and durable SDK packets", async () => {
  process.env.VOICE_DIAGNOSTICS_ENABLED = "true";
  const requests = [];
  const provider = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push({ path: req.url, body: JSON.parse(raw) });
    if (req.url === "/v1/audio/transcriptions") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ text: "Сколько ждать поставку?", usage: { seconds: 0.5 } }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write('data: {"choices":[{"delta":{"content":"Уточните сроки."}}]}\n\n');
    res.end('data: [DONE]\n\n');
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  process.env.AUDIO_BACKEND = "openrouter";
  process.env.OPENROUTER_API_KEY = "test-key";
  process.env.OPENROUTER_BASE_URL = `http://127.0.0.1:${provider.address().port}/v1`;
  process.env.OPENROUTER_MODEL = "google/gemini-3.8-flash";
  process.env.OPENROUTER_STT_MODEL = "openai/whisper-1";
  process.env.APP_DB_PATH = "memory://direct-audio-http";
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { RealtimeGateway } = require("../dist/realtime/realtime.gateway");
  const { WhisperService } = require("../dist/transcription/whisper.service");
  const { AuthService } = require("../dist/auth/auth.service");
  const { wavFromPcm } = require("../dist/assistant/packet");
  const app = await NestFactory.create(AppModule, { logger: false });
  app.get(WhisperService).transcribe = async () => { throw new Error("Whisper must not be called"); };
  const sockets = [];
  const pcm = Buffer.alloc(14400);
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(3000, i);
  async function connect(path) {
    const socket = new WebSocket((await app.getUrl()).replace("http", "ws") + path);
    sockets.push(socket);
    const events = [];
    socket.on("message", raw => events.push(JSON.parse(raw.toString())));
    await once(socket, "open");
    return {
      socket, events,
      send: body => socket.send(JSON.stringify(body)),
      wait: async type => {
        for (let i = 0; i < 1000; i++) {
          const index = events.findIndex(event => event.type === type);
          if (index >= 0) return events.splice(index, 1)[0];
          const error = events.find(event => event.type === "error" || event.type === "request.error");
          if (error) throw new Error(JSON.stringify(error));
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        throw new Error(`Timeout waiting for ${type}: ${JSON.stringify(events)}`);
      },
    };
  }
  try {
    await app.listen(0, "127.0.0.1");
    app.get(RealtimeGateway).attach(app.getHttpServer());
    const base = await app.getUrl();
    const health = await (await fetch(base + "/api/health")).json();
    assert.equal(health.audioBackend, "openrouter");
    assert.equal(health.whisperEndpoint, null);

    const form = new FormData();
    form.append("audio", new Blob([wavFromPcm(pcm.toString("base64"), 24000)], { type: "audio/wav" }), "speech.wav");
    const response = await fetch(base + "/api/voice", { method: "POST", body: form });
    const output = await response.text();
    assert.match(output, /event: token/);
    assert.match(output, /Уточните сроки/);
    assert.match(output, /event: done/);
    assert.match(output, /event: transcript/);
    assert.match(output, /Сколько ждать поставку\?/);
    assert.doesNotMatch(output, /event: error/);

    const live = await connect("/api/voice/live");
    live.send({ type: "configure" });
    await live.wait("ready");
    live.send({ type: "input_audio_buffer.append", audio: pcm.toString("base64") });
    live.send({ type: "stop" });
    assert.equal((await live.wait("assistant_token")).text, "Уточните сроки.");
    await live.wait("session_done");
    assert.equal((await live.wait("transcript")).text, "Сколько ждать поставку?");

    const account = await app.get(AuthService).authenticateIdentity({ provider: "telegram", subject: "direct-owner", name: "Owner" });
    const sdk = await connect("/api/assistant/live");
    sdk.send({ type: "session.start", access_token: account.access_token });
    await sdk.wait("session.ready");
    await sdk.wait("session.resumed");
    sdk.send({ type: "input_audio_buffer.append", request_id: "audio-1", seq: 0, sample_rate: 24000, audio: pcm.toString("base64") });
    await sdk.wait("audio.accepted");
    const commit = { type: "input_audio_buffer.commit", request_id: "audio-1", frame_count: 1 };
    sdk.send(commit);
    await sdk.wait("request.accepted");
    const result = await sdk.wait("response");
    assert.equal(result.transcript, "Сколько ждать поставку?");
    assert.equal(result.text, "Уточните сроки.");
    sdk.send({ type: "input_audio_buffer.append", request_id: "audio-2", seq: 0, sample_rate: 24000, audio: pcm.toString("base64") });
    await sdk.wait("audio.accepted");
    sdk.send({ type: "input_audio_buffer.commit", request_id: "audio-2", frame_count: 1 });
    await sdk.wait("request.accepted");
    await sdk.wait("response");
    sdk.send(commit);
    assert.equal((await sdk.wait("request.accepted")).duplicate, true);
    assert.equal(requests.length, 8);
    for (const request of requests.filter(request => request.path === "/v1/audio/transcriptions")) {
      assert.equal(request.body.model, "openai/whisper-1");
      assert.equal(request.body.input_audio.format, "wav");
      assert.equal(Buffer.from(request.body.input_audio.data, "base64").toString("ascii", 0, 4), "RIFF");
    }
    const secondPacketChat = requests[7];
    assert.equal(secondPacketChat.path, "/v1/chat/completions");
    assert.ok(secondPacketChat.body.messages.some(item => item.role === "user" && item.content === "Сколько ждать поставку?"));
    assert.ok(secondPacketChat.body.messages.some(item => item.role === "assistant" && item.content === "Уточните сроки."));
  } finally {
    for (const socket of sockets) socket.terminate();
    await app.close();
    await new Promise(resolve => provider.close(resolve));
  }
});

test("voice diagnostics are closed by default while the product socket and health endpoint stay available", async () => {
  delete process.env.VOICE_DIAGNOSTICS_ENABLED;
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { RealtimeGateway } = require("../dist/realtime/realtime.gateway");
  const app = await NestFactory.create(AppModule, { logger: false });
  let sdk;
  try {
    await app.listen(0,"127.0.0.1");
    app.get(RealtimeGateway).attach(app.getHttpServer());
    const base = await app.getUrl();
    assert.equal((await fetch(base+"/api/health")).status,200);
    assert.equal((await fetch(base+"/api/voice",{method:"POST"})).status,404);
    const diagnostic = new WebSocket(base.replace("http","ws")+"/api/voice/live");
    await assert.rejects(once(diagnostic,"open"), /404/);
    sdk = new WebSocket(base.replace("http","ws")+"/api/meetings/fixture/live");
    await once(sdk,"open");
  } finally {
    sdk?.terminate();
    await app.close();
  }
});
