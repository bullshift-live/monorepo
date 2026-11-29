require("reflect-metadata");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { createServer } = require("node:http");
const { test } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const WebSocket = require("ws");

async function waitFor(read, name, timeout = 6000) {
  const deadline = performance.now() + timeout;
  do {
    const result = await read();
    if (result) return result;
    await delay(20);
  } while (performance.now() < deadline);
  assert.fail(`Timed out waiting for ${name}`);
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

test("OpenRouter deadlines and process restart preserve the final transcript without replay duplicates", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
  timeout: 50_000,
}, async (t) => {
  const databaseUrl = process.env.MCP_TEST_DATABASE_URL;
  const { DatabaseService } = require("../dist/database/database.service");
  const { AuthService } = require("../dist/auth/auth.service");
  const db = new DatabaseService({ datasourceUrl: databaseUrl });
  const children = new Set();
  const sockets = new Set();
  const sentinel = `fixture-sensitive-${randomUUID()}`;
  let owner;
  let hangStt = true;
  let captionOnly = false;
  let holdGeneration = true;
  let sttAborted = false;
  let sttCalls = 0;
  let retryAudio;
  let generationCalls = 0;
  let providerError;
  const transcriptText = "Согласовали срок поставки";
  const hintText = "Подтвердите дату письмом";

  const provider = createServer(async (request, response) => {
    try {
      const body = [];
      for await (const chunk of request) body.push(chunk);
      const payload = JSON.parse(Buffer.concat(body));
      if (request.url === "/v1/audio/transcriptions") {
        sttCalls++;
        assert.equal(payload.input_audio.format, "wav");
        response.setHeader("Content-Type", "application/json");
        if (captionOnly) {
          response.end(JSON.stringify({ text: "[outro jingle] [static]" }));
          return;
        }
        if (hangStt) {
          response.once("close", () => { sttAborted = true; });
          response.write(`{"text":"${sentinel}`);
          return;
        }
        if (!retryAudio) {
          retryAudio = payload.input_audio.data;
          response.writeHead(503);
          response.end();
          return;
        }
        assert.equal(payload.input_audio.data,retryAudio);
        response.end(JSON.stringify({ text: "[музыка] " + transcriptText }));
        return;
      }
      if (request.url === "/v1/embeddings") {
        response.writeHead(503);
        response.end();
        return;
      }
      assert.equal(request.url, "/v1/chat/completions");
      assert.equal(payload.messages.at(-1).content, transcriptText);
      generationCalls++;
      response.setHeader("Content-Type", "text/event-stream");
      if (holdGeneration) { response.flushHeaders(); return; }
      const hint = { type: "question", text: hintText, goal_id: null, source_ids: [] };
      const delta = { choices: [{ delta: { content: JSON.stringify({ hint }) } }] };
      response.end(`data: ${JSON.stringify(delta)}\n\ndata: [DONE]\n\n`);
    } catch (error) {
      providerError = error;
      response.writeHead(500).end();
    }
  });

  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    const pending = [...children];
    for (const child of pending) child.process.kill("SIGKILL");
    await Promise.all(pending.map(({ exited }) => exited));
    provider.closeAllConnections();
    if (provider.listening) await new Promise((resolve) => provider.close(resolve));
    try { if (owner) await db.appUser.deleteMany({ where: { id: owner.user.id } }); }
    finally { await db.$disconnect(); }
  });
  const providerPort = await listen(provider);

  async function startBackend(timeoutMs) {
    const reservation = createServer();
    const port = await listen(reservation);
    await new Promise((resolve) => reservation.close(resolve));
    const base = `http://127.0.0.1:${port}`;
    const processHandle = spawn(process.execPath, ["dist/main.js"], {
      env: {
        ...process.env, DATABASE_URL: databaseUrl, NODE_ENV: "test", HOST: "127.0.0.1", PORT: String(port),
        ASSISTANT_REQUEST_LEASE_MS: "3000", AUDIO_BACKEND: "openrouter", OPENROUTER_BASE_URL: `http://127.0.0.1:${providerPort}/v1`,
        OPENROUTER_API_KEY: "fixture-provider-key", UPSTREAM_TIMEOUT_MS: String(timeoutMs),
        GOOGLE_CLIENT_ID: "fixture-google-client", GOOGLE_CLIENT_SECRET: "fixture-google-secret",
        GOOGLE_REDIRECT_URI: `${base}/api/auth/google/callback`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const backend = { base, process: processHandle, output: "" };
    for (const stream of [processHandle.stdout, processHandle.stderr]) {
      stream.on("data", (part) => { backend.output += part; });
    }
    backend.exited = once(processHandle, "exit").finally(() => children.delete(backend));
    children.add(backend);
    await waitFor(async () => {
      if (processHandle.exitCode !== null) assert.fail(`Backend exited with code ${processHandle.exitCode}`);
      if (!backend.output.includes("Voice proxy listening")) return false;
      try { return (await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(500) })).ok; }
      catch { return false; }
    }, "backend readiness");
    return backend;
  }

  async function kill(backend) {
    assert.equal(backend.process.kill("SIGKILL"), true);
    const [, signal] = await backend.exited;
    assert.equal(signal, "SIGKILL");
  }

  async function request(backend, method, path, expected, body) {
    const response = await fetch(backend.base + path, {
      method, signal: AbortSignal.timeout(4000),
      headers: { Authorization: `Bearer ${owner.access_token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, expected, `${method} ${path}`);
    return response.json();
  }

  async function nextMeeting(backend) {
    const meeting = await request(backend, "POST", "/api/meetings", 201, {
      title: "Проверка восстановления", goals: ["Согласовать срок"],
    });
    const path = `/api/meetings/${meeting.id}`;
    const session = await request(backend, "POST", `${path}/live-sessions`, 201);
    return { path, id: session.session_id };
  }

  async function attach(backend, meeting) {
    const socket = new WebSocket(backend.base.replace(/^http/, "ws") + `${meeting.path}/live`);
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    const events = [];
    socket.on("message", (raw) => events.push(JSON.parse(raw)));
    await once(socket, "open", { signal: AbortSignal.timeout(4000) });
    const send = (value) => socket.send(JSON.stringify(value));
    const event = (type) => waitFor(() => events.find((item) => item.type === type), type);
    send({ type: "session.start", access_token: owner.access_token, session_id: meeting.id, after_event_id: 0 });
    await event("session.resumed");
    return { events, send, event };
  }

  owner = await new AuthService(db).authenticateIdentity({ provider: "telegram", name: "Recovery test", subject: randomUUID() });
  const pcm = Buffer.alloc(2400).toString("base64");
  const audio = (requestId) => ({ type: "input.audio", request_id: requestId, sample_rate: 16000, audio: pcm });
  const fastBackend = await startBackend(400);
  const timeoutMeeting = await nextMeeting(fastBackend);
  // A minute at 24 kHz must reach the calibration handler through the actual HTTP parser.
  // Silence lets us check the quality rejection without provisioning a model for this test.
  const calibration = await request(fastBackend, "POST",
    timeoutMeeting.path + "/live-sessions/" + timeoutMeeting.id + "/speaker-calibration", 400,
    {request_id:"minute", sample_rate:24000, audio:Buffer.alloc(60 * 24000 * 2).toString("base64")});
  assert.match(calibration.message, /one clearly audible speaker/);
  const headers = { Authorization: `Bearer ${owner.access_token}` };
  const start = await fetch(`${fastBackend.base}/api/auth/google/link`, { method: "POST", headers });
  assert.equal(start.status, 201);
  const flow = await start.json();
  const state = new URL(flow.authorization_url).searchParams.get("state");
  const cookie = start.headers.getSetCookie()[0].split(";")[0];
  const callbackQuery = new URLSearchParams({ state, error: sentinel });
  const callback = await fetch(`${fastBackend.base}/api/auth/google/callback?${callbackQuery}`, { headers: { cookie } });
  assert.equal(callback.status, 200);
  const callbackBody = await callback.text();
  assert.match(callbackBody, /Could not complete authorization/);
  assert.ok(!callbackBody.includes(sentinel));

  const form = new FormData();
  form.append("file", new Blob([Buffer.from(sentinel), Uint8Array.of(0xff)], { type: "text/plain" }), "broken.txt");
  const upload = await fetch(`${fastBackend.base}${timeoutMeeting.path}/materials`, { method: "POST", headers, body: form });
  assert.equal(upload.status, 400);
  const uploadBody = await upload.text();
  assert.match(uploadBody, /UTF-8/);
  assert.ok(!uploadBody.includes(sentinel));

  const timeoutSocket = await attach(fastBackend, timeoutMeeting);
  timeoutSocket.send(audio("timed_out"));
  await timeoutSocket.event("request.accepted");
  const receipt = await timeoutSocket.event("response");
  assert.equal(receipt.hint_status, "no_hint");
  assert.equal(receipt.text, "");
  assert.equal(timeoutSocket.events.some(event => event.type === "request.error"), false);
  await waitFor(() => sttAborted, "aborted upstream connection");
  assert.equal(sttCalls, 2);
  assert.equal(generationCalls, 0);
  assert.equal(timeoutSocket.events.some(({ type }) => type === "transcript.final"), false);
  assert.ok(fastBackend.output.includes("meeting_transcription"));
  assert.ok(!fastBackend.output.includes(sentinel));
  assert.ok(!JSON.stringify(receipt).includes(sentinel));
  captionOnly = true;
  timeoutSocket.send(audio("captions"));
  await waitFor(async () => (await db.assistantRequest.findUnique({
    where: {sessionId_requestId: {sessionId: timeoutMeeting.id, requestId: "captions"}},
  }))?.status === "completed", "silent packet completion");
  assert.equal(timeoutSocket.events.some(e => e.request_id === "captions" &&
    ["response","transcript.final","request.error"].includes(e.type)), false);
  assert.equal(generationCalls, 0);
  captionOnly = false;
  await kill(fastBackend);

  hangStt = false;
  const originalBackend = await startBackend(20000);
  const meeting = await nextMeeting(originalBackend);
  const original = await attach(originalBackend, meeting);
  const packet = audio("interrupted");
  original.send(packet);
  const transcript = await original.event("transcript.final");
  assert.equal(transcript.transcript, transcriptText);
  await waitFor(() => generationCalls === 1, "held generation request");
  const key = { sessionId_requestId: { sessionId: meeting.id, requestId: packet.request_id } };
  const persisted = await db.assistantRequest.findUniqueOrThrow({ where: key });
  assert.equal(persisted.status, "processing");
  assert.equal(persisted.packet, null);
  // A new replica must leave the live owner alone and receive its events even without local submissions.
  const observerBackend = await startBackend(10000);
  const observer = await attach(observerBackend, meeting);
  original.send({ type: "meeting.action", action: "mark_moment", target_event_id: transcript.event_id });
  const mark = await observer.event("meeting.action_result");
  assert.equal(mark.action, "mark_moment");
  const active = await db.assistantRequest.findUniqueOrThrow({ where: key });
  assert.equal(active.leaseToken, persisted.leaseToken);
  assert.equal(generationCalls, 1);
  await kill(observerBackend);
  await kill(originalBackend);

  holdGeneration = false;
  const restartedBackend = await startBackend(10000);
  const resumed = await attach(restartedBackend, meeting);
  const restored = await resumed.event("transcript.final");
  const answer = await resumed.event("response");
  assert.equal(restored.event_id, transcript.event_id);
  assert.ok(answer.event_id > restored.event_id);
  assert.equal(answer.transcript, transcriptText);
  assert.equal(answer.hint.text, hintText);
  assert.equal(resumed.events.filter(({ type }) => type === "transcript.final").length, 1);
  assert.equal(resumed.events.filter(({ type }) => type === "response").length, 1);

  resumed.send(packet);
  const duplicate = await resumed.event("request.accepted");
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.status, "completed");
  const history = await request(restartedBackend, "GET", `${meeting.path}/live-sessions/${meeting.id}/events`, 200);
  assert.deepEqual(history.map(({ event_id, type }) => [event_id, type]), [
    [transcript.event_id, "transcript.final"], [mark.event_id, "meeting.action_result"], [answer.event_id, "response"],
  ]);
  assert.equal(sttCalls, 5);
  assert.equal(generationCalls, 2);
  assert.equal(providerError, undefined);
});
