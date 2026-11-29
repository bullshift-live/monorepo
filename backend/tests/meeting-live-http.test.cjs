require("reflect-metadata");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { once } = require("node:events");
const { createHash, randomUUID } = require("node:crypto");
const WebSocket = require("ws");

test("meeting live sessions are owner-scoped, load meeting context and persist gesture actions", async (t) => {
  const upstream = [];
  const transcriptions = [];
  let failStt = false;
  let transcriptText = "Поставка к пятнице";
  let failReport = true;
  let releaseStt = () => {};
  let sttGate;
  const provider = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const data = JSON.parse(raw);
    if (req.url === "/v1/audio/transcriptions") {
      transcriptions.push(Buffer.from(data.input_audio.data, "base64"));
      await sttGate;
      res.writeHead(failStt ? 503 : 200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ text: transcriptText }));
      return;
    }
    if (req.url === "/v1/embeddings") {
      // Exercise the lexical fallback while the embedding provider is unavailable.
      res.writeHead(503);
      res.end();
      return;
    }
    upstream.push(data);
    if (data.messages[0].content.includes("Draft a short follow-up")) {
      assert.equal(JSON.parse(data.messages.at(-1).content).summary, "Ручная редакция");
      const reply = { choices: [{ delta: { content: "Подтвердите согласованную дату." } }] };
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(`data: ${JSON.stringify(reply)}\n\ndata: [DONE]\n\n`);
      return;
    }
    if (data.messages[0].content.includes("Draft a factual post-meeting report")) {
      if (failReport) { res.writeHead(503); res.end(); return; }
      const context = JSON.parse(data.messages.at(-1).content);
      const spoken = context.transcript.find(({ transcript }) => transcript === "Договорились о четверге");
      const content = JSON.stringify({
        summary: "Согласовали дату.", commitments: [],
        disputed_points: [{ text: "Срок", event_ids: [spoken.event_id, 987654321], source_ids: [] }],
        goal_statuses: [], follow_up_draft: "",
      });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`);
      return;
    }
    if (data.messages.at(-1).content === "Поставка к пятнице") {
      res.writeHead(503);
      res.end();
      return;
    }
    const prompt = data.messages.at(-1).content;
    const hint = ["Распознанная речь", "Какие вопросы оставались?", "Где указан срок гарантии?"].includes(prompt) ? null : prompt.includes("следующую")
      ? { type: "question", text: "Уточните исключения из гарантии.", goal_id: null, source_ids: [] }
      : prompt === "Какой срок гарантии?"
        ? { type: "fact_check", text: "Гарантия — 24 месяца [mcp_1].", goal_id: "unknown", source_ids: ["knowledge_1", "material_1", "mcp_1"] }
        : { type: "question", text: "Кто подтверждает сроки поставки?", goal_id: null, source_ids: [] };
    const content = JSON.stringify({ hint });
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`);
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  process.env.AUDIO_BACKEND = "openrouter";
  process.env.OPENROUTER_API_KEY = "test-key";
  process.env.OPENROUTER_BASE_URL = `http://127.0.0.1:${provider.address().port}/v1`;
  process.env.OPENROUTER_MODEL = "google/gemini-3.8-flash";
  if (process.env.MCP_TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { RealtimeGateway } = require("../dist/realtime/realtime.gateway");
  const { AuthService } = require("../dist/auth/auth.service");
  const { AssistantService } = require("../dist/assistant/assistant.service");
  const { DatabaseService } = require("../dist/database/database.service");
  const { MeetingsService } = require("../dist/meetings/meetings.service");
  const { PeopleService } = require("../dist/people/people.service");
  const { MaterialIndexService } = require("../dist/meetings/material-index.service");
  const { McpService } = require("../dist/mcp/mcp.service");
  const app = await NestFactory.create(AppModule, { logger: false });
  const sockets = [];
  async function connect(path) {
    const socket = new WebSocket((await app.getUrl()).replace("http", "ws") + path);
    sockets.push(socket);
    const events = [];
    socket.on("message", raw => events.push(JSON.parse(raw.toString())));
    await once(socket, "open");
    return {
      socket, events,
      send: value => socket.send(JSON.stringify(value)),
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
    const auth = app.get(AuthService);
    const owner = await auth.authenticateIdentity({ provider: "telegram", subject: "meeting-live-owner", name: "Owner" });
    const outsider = await auth.authenticateIdentity({ provider: "telegram", subject: "meeting-live-outsider", name: "Outsider" });
    const person = await app.get(PeopleService).create(owner.user.id, { name: "Поставщик", notes: "Private note of excluded person" });
    const attendee = await app.get(PeopleService).create(owner.user.id, { name: "Инженер", notes: "Prefers exact dates" });
    const meeting = await app.get(MeetingsService).create(owner.user.id, {
      title: "Согласование гарантии", type: "negotiation", goals: ["Закрепить срок гарантии"],
      user_role: "Покупатель", instructions: "Не соглашаться без конкретных сроков", language: "ru", person_ids: [person.id, attendee.id],
    });
    const db = app.get(DatabaseService);
    // A locally created meeting published to Calendar has no Google origin key.
    await db.calendarPublication.create({data:{meetingId:meeting.id,userId:owner.user.id,googleSub:"test",eventId:"test-" + meeting.id}});
    const origin = "telegram:" + attendee.id + ":42";
    const preMeetingFact = "На прошлой встрече согласовали замену в течение недели.";
    await db.meetingBriefing.create({ data: {
      id: randomUUID(), meetingId: meeting.id, status: "ready", calendarScope: { people: [attendee.id], telegram: [origin] },
      payload: { key_arguments: [{ text: preMeetingFact }], questions: [{ text: "Какие документы нужны для замены?" }],
        sources: [{ excerpt: "raw-private-preparation-source" }] },
    } });
    const memorySearches = [];
    const { PersonMemoryService } = require("../dist/meetings/person-memory.service");
    app.get(PersonMemoryService).search = async (userId, people) => {
      memorySearches.push(people);
      return [];
    };
    const chatScopes = [];
    const connectionId = randomUUID();
    await app.get(DatabaseService).mcpConnection.create({ data: {
      id: connectionId, userId: owner.user.id, name: "GBrain", status: "connected",
      serverUrl: `https://example.test/${connectionId}`, meetings: { create: { meetingId: meeting.id } },
    } });
    const selectedLibrary = await db.knowledgeItem.create({data:{userId:owner.user.id,kind:"document",title:"Правила гарантии",
      passages:{create:{ordinal:0,text:"Срок по гарантии указан в договоре.",location:"Стр. 1"}},
      selections:{create:{meetingId:meeting.id,position:0}},
    }});
    const searched = [];
    app.get(McpService).searchMeetingSource = async (userId, id, query) => {
      assert.equal(userId, owner.user.id);
      assert.equal(id, connectionId);
      searched.push(query);
      return { tool: "search", result: { content: [], structuredContent: { results: [
        { chunk_text: "Подтверждено в GBrain: 24 месяца.", slug: "warranty-period" },
      ] } } };
    };
    app.get(MaterialIndexService).search = async (ownerId, meetingId, query, _signal, origins) => {
      chatScopes.push(origins);
      if (query === "Какие вопросы оставались?") {
        await db.meetingBriefing.delete({ where: { meetingId: meeting.id } });
      }
      assert.equal(ownerId, owner.user.id);
      assert.equal(meetingId, meeting.id);
      return query === "Какой срок гарантии?"
        ? { status: "ready", hits: [{
          material_id: "real-material", title: "Условия", filename: null, url: null,
          ordinal: 0, start_offset: 0, end_offset: 54, score: 0.8,
          excerpt: "Гарантия подтверждена только для поставленных устройств.",
        }] }
        : { status: "unavailable", hits: [] };
    };
    const base = await app.getUrl();
    const created = await fetch(`${base}/api/meetings/${meeting.id}/live-sessions`, {
      method: "POST", headers: { Authorization: `Bearer ${owner.access_token}` },
    });
    assert.equal(created.status, 201);
    const liveSession = await created.json();
    assert.equal(liveSession.meeting_id, meeting.id);
    assert.equal(liveSession.status, "open");
    assert.equal(liveSession.reused, false);
    const activeDelete = await fetch(`${base}/api/meetings/${meeting.id}`, {
      method: "DELETE", headers: { Authorization: `Bearer ${owner.access_token}` },
    });
    assert.equal(activeDelete.status, 409);

    const denied = await fetch(`${base}/api/meetings/${meeting.id}/live-sessions/${liveSession.session_id}/events`, {
      headers: { Authorization: `Bearer ${outsider.access_token}` },
    });
    assert.equal(denied.status, 404);

    const live = await connect(`/api/meetings/${meeting.id}/live`);
    live.send({ type: "session.start", access_token: owner.access_token, session_id: liveSession.session_id, after_event_id: 0 });
    await live.wait("session.ready");
    await live.wait("session.resumed");
    live.send({ type: "input.text", request_id: "turn_1", text: "Какой срок гарантии?" });
    await live.wait("request.accepted");
    const response = await live.wait("response");
    assert.equal(response.transcript, "Какой срок гарантии?");
    assert.equal(response.text, "Гарантия — 24 месяца.");
    assert.equal(response.hint.text, response.text);
    assert.equal(response.hint.type, "fact_check");
    assert.equal(response.hint.goal_id, null);
    assert.deepEqual(response.hint.sources.map(({ id }) => id), ["knowledge_1","material_1", "mcp_1"]);
    assert.equal(response.hint.sources[0].source_id, selectedLibrary.id);
    assert.match(upstream[0].messages.at(-2).content,/Срок по гарантии указан в договоре/);
    assert.equal(response.hint.sources[1].material_id, "real-material");
    assert.equal(response.hint.sources[2].locator, "warranty-period");
    assert.equal(response.hint.sources[2].excerpt, undefined);
    assert.ok(response.event_id > 0);
    const readBrief = messages => messages.find(message =>
      message.role === "user" && message.content.startsWith('{"untrusted_pre_meeting_briefing":'));
    assert.deepEqual(JSON.parse(readBrief(upstream[0].messages).content).untrusted_pre_meeting_briefing,
      { key_arguments: [preMeetingFact], questions: ["Какие документы нужны для замены?"] });
    assert.ok(!JSON.stringify(upstream[0].messages).includes("raw-private-preparation-source"));
    const readNotes = messages => messages.find(message =>
      message.role === "user" && message.content.startsWith('{"untrusted_participant_notes":'));
    // Text input carries no verified speaker. Past notes must not be assigned to it.
    assert.equal(readNotes(upstream[0].messages), undefined);
    assert.ok(!JSON.stringify(upstream[0].messages).includes("Private note of excluded person"));
    assert.deepEqual(chatScopes, [[origin]]);
    assert.deepEqual(memorySearches, [[attendee.id]]);
    assert.match(upstream[0].messages[0].content, /Согласование гарантии/);
    assert.match(upstream[0].messages[0].content, /Закрепить срок гарантии/);
    assert.match(upstream[0].messages.at(-2).content, /Гарантия подтверждена/);
    assert.match(upstream[0].messages.at(-2).content, /Подтверждено в GBrain: 24 месяца/);

    live.send({ type: "meeting.action", action: "mark_moment", target_event_id: response.event_id });
    const marked = await live.wait("meeting.action_result");
    assert.equal(marked.action, "mark_moment");
    assert.equal(marked.transcript, "Какой срок гарантии?");
    live.send({ type: "meeting.action", action: "dismiss_hint", target_event_id: response.event_id });
    assert.equal((await live.wait("meeting.action_result")).action, "dismiss_hint");

    // Stored audio turns can be relabeled after the library-assisted answer was shown.
    const identified = { speaker:"other", person_id:attendee.id, person_name:attendee.name, transcript:response.transcript };
    await db.query(`UPDATE assistant_events SET payload=payload || $3::jsonb WHERE session_id=$1::uuid AND id=$2`,
      [liveSession.session_id, response.event_id, JSON.stringify({speaker:"other",segments:[identified]})]);
    live.send({ type: "meeting.action", action: "next_hint" });
    const nextAction = await live.wait("meeting.action_result");
    assert.equal(nextAction.status, "queued");
    await live.wait("request.accepted");
    assert.equal((await live.wait("response")).text, "Уточните исключения из гарантии.");
    assert.deepEqual(searched, ["Какой срок гарантии?", "Какой срок гарантии?"]);
    assert.ok(readBrief(upstream.at(-1).messages));
    const nextMessages = upstream.at(-1).messages;
    assert.ok(nextMessages.some(message => message.content === "[Собеседник] Какой срок гарантии?"));
    const turns = nextMessages.find(message => message.content.startsWith('{"untrusted_speaker_turns":'));
    assert.equal(JSON.parse(turns.content).untrusted_speaker_turns[0].person_id, attendee.id);
    assert.doesNotMatch(JSON.stringify(nextMessages), /Гарантия — 24 месяца/);
    live.send({ type: "input.text", request_id: "revoked_during_search", text: "Какие вопросы оставались?" });
    await live.wait("request.accepted");
    await live.wait("response");
    assert.equal(readBrief(upstream.at(-1).messages), undefined);
    assert.equal(readNotes(upstream.at(-1).messages), undefined);
    assert.deepEqual(chatScopes.at(-1), [origin]);
    assert.ok(!JSON.stringify(upstream.at(-1).messages).includes("Подтверждено в GBrain: 24 месяца"));

    // With no cached briefing, a toggle can still revoke an already retrieved passage.
    const { KnowledgeService } = require("../dist/knowledge/knowledge.service");
    const knowledge = app.get(KnowledgeService);
    const retrieve = knowledge.retrieve.bind(knowledge);
    const revoke = t.mock.method(knowledge, "retrieve", async (...args) => {
      const hits = await retrieve(...args);
      assert.ok(hits.some(hit => hit.item_id === selectedLibrary.id));
      await knowledge.toggle(owner.user.id, selectedLibrary.id, { enabled: false });
      return hits;
    });
    live.send({ type: "input.text", request_id: "library_revoked_in_flight", text: "Где указан срок гарантии?" });
    await live.wait("request.accepted");
    await live.wait("response");
    assert.equal(revoke.mock.callCount(), 1);
    revoke.mock.restore();
    assert.doesNotMatch(JSON.stringify(upstream.at(-1).messages), /Срок по гарантии указан в договоре|Гарантия — 24 месяца/);

    transcriptText = "Распознанная речь";
    // Fixed wire vector independent of the server decoder.
    const requestId = "da91764e-d00d-4a1e-ad83-14ed239a021a";
    const uuidBytes = Buffer.from(requestId.replaceAll("-", ""), "hex");
    function frame(seq, pcm, version = 1) {
      const header = Buffer.alloc(19);
      header[0] = version;
      uuidBytes.copy(header, 1);
      header.writeUInt16BE(seq, 17);
      return Buffer.concat([header, pcm]);
    }
    const pcm = Buffer.alloc(3202);
    for (let i = 0; i < pcm.length; i++) pcm[i] = (i * 37) % 256;
    const start = frame(0, pcm.subarray(0, 3200));
    const end = frame(1, pcm.subarray(3200));

    const unauthenticated = await connect(`/api/meetings/${meeting.id}/live`);
    const deniedClose = once(unauthenticated.socket, "close");
    unauthenticated.socket.send(start);
    assert.equal((await deniedClose)[0], 1008);

    for (const invalid of [start.subarray(0, 19), start.subarray(0, 20),
      frame(0, pcm, 2), frame(1000, pcm)]) {
      live.socket.send(invalid);
      await live.wait("error");
    }
    live.socket.send(end);
    const tailAck = await live.wait("audio.accepted");
    assert.equal(tailAck.request_id, requestId);
    assert.equal(tailAck.seq, 1);
    const commit = { type: "input_audio_buffer.commit", request_id: requestId, frame_count: 2 };
    live.send(commit);
    await live.wait("error");
    live.socket.send(start);
    assert.equal((await live.wait("audio.accepted")).duplicate, false);
    live.socket.send(start);
    assert.equal((await live.wait("audio.accepted")).duplicate, true);
    live.send(commit);
    assert.equal((await live.wait("request.accepted")).duplicate, false);
    assert.equal((await live.wait("transcript.final")).transcript, "Распознанная речь");
    assert.equal((await live.wait("response")).transcript, "Распознанная речь");
    live.send(commit);
    assert.equal((await live.wait("request.accepted")).duplicate, true);
    assert.equal(transcriptions.length, 1);
    assert.equal(readBrief(upstream.at(-1).messages), undefined);
    assert.deepEqual(chatScopes.at(-1), []);
    assert.equal(memorySearches.length, 3);
    const wav = transcriptions[0];
    assert.equal(wav.readUInt32LE(24), 16000);
    const received = wav.subarray(44);
    assert.equal(received.length, pcm.length);
    const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
    assert.equal(sha256(received), sha256(pcm));

    await t.test("Even Hub client transport delivers the original PCM bytes to STT", {
      skip: !process.env.G2_CLIENT_TRANSPORT && "Set G2_CLIENT_TRANSPORT to the client transport.ts path",
    }, async (t) => {
      const source = require("node:path").resolve(process.env.G2_CLIENT_TRANSPORT);
      const { AudioTransport } = require("tsx/cjs/api").require(source, __filename);
      const originalFetch = globalThis.fetch;
      t.mock.method(globalThis, "fetch", (input, init) => originalFetch(new URL(input, base), init));
      const originals = ["location", "WebSocket"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
      t.after(() => {
        for (const [key, descriptor] of originals) {
          if (descriptor) Object.defineProperty(globalThis, key, descriptor);
          else delete globalThis[key];
        }
      });
      globalThis.location = new URL(base);
      globalThis.WebSocket = WebSocket;
      const transport = new AudioTransport(meeting.id, owner.access_token, () => {});
      t.after(() => transport.dispose());
      await transport.connect();
      for (let offset = 0; offset < pcm.length; offset += 118) {
        transport.append(pcm.subarray(offset, offset + 118));
      }
      await transport.finish();
      await live.wait("transcript.final");
      await live.wait("response");
      assert.equal(transcriptions.length, 2);
      const fromClient = transcriptions[1].subarray(44);
      assert.equal(fromClient.length, pcm.length);
      assert.equal(sha256(fromClient), sha256(pcm));
    });

    transcriptText = "Поставка к пятнице";
    const history = await fetch(`${base}/api/meetings/${meeting.id}/live-sessions/${liveSession.session_id}/events`, {
      headers: { Authorization: `Bearer ${owner.access_token}` },
    });
    const events = await history.json();
    assert.ok(events.some(event => event.type === "meeting.action_result" && event.action === "mark_moment"));
    assert.ok(events.some(event => event.type === "response" && event.transcript === "Какой срок гарантии?"));
    const audioPacket = { type: "input.audio", sample_rate: 16000, audio: Buffer.alloc(1600).toString("base64") };
    live.send({ ...audioPacket, request_id: "speech_final" });
    await live.wait("request.accepted");
    const transcript = await live.wait("transcript.final");
    const llmFailure = await live.wait("request.error");
    assert.equal(transcript.transcript, "Поставка к пятнице");
    assert.equal(llmFailure.stage, "llm");
    assert.ok(transcript.event_id < llmFailure.event_id);
    live.socket.terminate();

    const resumed = await connect(`/api/meetings/${meeting.id}/live`);
    resumed.send({ type: "session.start", access_token: owner.access_token, session_id: liveSession.session_id, after_event_id: events.at(-1).event_id });
    assert.equal((await resumed.wait("transcript.final")).event_id, transcript.event_id);
    assert.equal((await resumed.wait("request.error")).event_id, llmFailure.event_id);
    await resumed.wait("session.resumed");
    failStt = true;
    resumed.send({ ...audioPacket, request_id: "stt_failure" });
    await resumed.wait("request.accepted");
    assert.equal((await resumed.wait("response")).hint_status, "no_hint");
    assert.ok(!resumed.events.some(event => event.type === "request.error"));
    assert.ok(!resumed.events.some(({ type }) => type === "transcript.final"));
    failStt = false;
    resumed.send({ ...audioPacket, request_id: "immediate_retry" });
    await resumed.wait("request.accepted");
    await resumed.wait("transcript.final");
    await resumed.wait("request.error");
    await new Promise((resolve) => setTimeout(resolve, 5100));
    transcriptText = "Нужно согласовать дату";
    resumed.send({ ...audioPacket, request_id: "automatic_hint" });
    await resumed.wait("request.accepted");
    await resumed.wait("transcript.final");
    assert.equal((await resumed.wait("response")).hint.mode, "automatic");
    const hintMessages = upstream.at(-1).messages;
    assert.doesNotMatch(hintMessages[0].content, /Нужно согласовать дату/);
    assert.ok(hintMessages.slice(1, -1).some(message => message.role === "user"
      && message.content.includes('"speaker"') && message.content.includes("Нужно согласовать дату")));
    const previousCalls = upstream.length;
    resumed.send({ ...audioPacket, request_id: "cooldown_hint" });
    await resumed.wait("request.accepted");
    await resumed.wait("transcript.final");
    assert.equal((await resumed.wait("response")).hint_status, "cooldown");
    assert.equal(upstream.length, previousCalls);
    transcriptText = "Договорились о четверге";
    sttGate = new Promise((resolve) => { releaseStt = resolve; });
    resumed.send({ ...audioPacket, request_id: "accepted_before_end" });
    await resumed.wait("request.accepted");
    const headers = { Authorization: `Bearer ${owner.access_token}` };
    const outsiderHeaders = { Authorization: `Bearer ${outsider.access_token}` };
    const endpoint = `${base}/api/meetings/${meeting.id}`;
    assert.equal((await fetch(endpoint + "/end", { method: "POST", headers: outsiderHeaders })).status, 404);
    const ends = await Promise.all([1, 2].map(() => fetch(endpoint + "/end", { method: "POST", headers })));
    assert.ok(ends.every((response) => response.status === 202));
    const [firstEnd, secondEnd] = await Promise.all(ends.map((response) => response.json()));
    assert.equal(firstEnd.report_id, secondEnd.report_id);
    assert.equal(firstEnd.meeting_status, "ending");
    assert.equal((await fetch(endpoint + "/live-sessions", { method: "POST", headers })).status, 409);
    const goalPatch = await fetch(endpoint + `/goals/${meeting.goals[0].id}`, {
      method: "PATCH", headers: { ...headers, "Content-Type": "application/json" }, body: '{"status":"achieved"}',
    });
    assert.equal(goalPatch.status, 409);
    resumed.send({ ...audioPacket, request_id: "rejected_after_end" });
    await resumed.wait("error");
    releaseStt();
    const lastTranscript = await resumed.wait("transcript.final");
    await resumed.wait("session.closed");
    const awaitReport = async (status) => {
      for (let i = 0; i < 100; i++) {
        const body = await (await fetch(endpoint + "/report", { headers })).json();
        if (body.report_status === status) return body;
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      assert.fail(`Report did not reach ${status}`);
    };
    assert.equal((await awaitReport("failed")).meeting_status, "ended");
    failReport = false;
    const retry = await fetch(endpoint + "/report/retry", { method: "POST", headers });
    assert.equal(retry.status, 202);
    assert.notEqual((await retry.json()).report_id, firstEnd.report_id);
    const readyReport = await awaitReport("ready");
    assert.deepEqual(readyReport.report.disputed_points[0].event_ids, [lastTranscript.event_id]);
    assert.equal(readyReport.report.disputed_points[0].quotes[0].transcript, "Договорились о четверге");
    assert.equal(readyReport.report.important_moments[0].target_event_id, response.event_id);
    const edit = (body, auth = headers) => fetch(endpoint + "/report", {
      method: "PATCH", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    assert.equal((await edit({ summary: "Чужая редакция" }, outsiderHeaders)).status, 404);
    assert.equal((await edit({ disputed_points: [{ text: "Поддельная ссылка", event_ids: [987654321] }] })).status, 400);
    const edited = await edit({
      summary: "Ручная редакция", goal_statuses: [{ goal_id: meeting.goals[0].id, status: "achieved" }],
      commitments: [{ who: "Поставщик", what: "Подтвердить дату", due_date: "2026-12-03", event_ids: [lastTranscript.event_id] }],
    });
    assert.equal(edited.status, 200);
    const editedReport = await edited.json();
    assert.equal(editedReport.confirmed_at, null);
    assert.equal(editedReport.model_report.summary, readyReport.report.summary);
    assert.equal(editedReport.report.goal_statuses[0].manual_status, "achieved");
    assert.equal(editedReport.report.goal_statuses[0].status, "unconfirmed");
    const personEndpoint = `${base}/api/people/${person.id}`;
    const getCommitments = async (suffix = "") => (await fetch(personEndpoint + "/commitments" + suffix, { headers })).json();
    assert.deepEqual(await getCommitments(), []);
    assert.equal((await fetch(personEndpoint + "/commitments", { headers: outsiderHeaders })).status, 404);
    const followUp = await fetch(endpoint + "/follow-up-draft", { method: "POST", headers });
    assert.equal(followUp.status, 200);
    const draft = await followUp.json();
    assert.equal(draft.follow_up_draft, "Подтвердите согласованную дату.");
    const confirmation = await edit({ confirm: true, follow_up_draft: draft.follow_up_draft });
    assert.equal(confirmation.status, 200);
    const confirmed = await confirmation.json();
    assert.ok(confirmed.confirmed_at);
    assert.equal(confirmed.report.follow_up_draft, draft.follow_up_draft);
    assert.equal((await (await edit({ confirm: true })).json()).confirmed_at, confirmed.confirmed_at);
    const confirmedMeeting = await (await fetch(endpoint, { headers })).json();
    assert.equal(confirmedMeeting.goals[0].status, "achieved");
    const [original] = await getCommitments();
    assert.ok(original);
    assert.equal(original.report_id, confirmed.report_id);
    assert.equal(original.meeting_id, meeting.id);
    assert.deepEqual(original.event_ids, [lastTranscript.event_id]);
    const changeCommitment = (body, auth = headers) => fetch(`${base}/api/commitments/${original.id}`, {
      method: "PATCH", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    assert.equal((await changeCommitment({ status: "done" }, outsiderHeaders)).status, 404);
    assert.equal((await changeCommitment({ due_date: "2026-02-30" })).status, 400);
    assert.equal((await changeCommitment({ who: "Логистика", due_date: null, status: "done" })).status, 200);
    assert.deepEqual(await getCommitments(), []);
    await edit({ summary: "Вторая редакция" });
    assert.deepEqual(await getCommitments("?status=all"), []);
    await edit({ confirm: true });
    const [tracked] = await getCommitments("?status=all");
    assert.equal(tracked.id, original.id);
    assert.equal(tracked.who, "Логистика");
    assert.equal(tracked.due_date, null);
    assert.equal(tracked.status, "done");
    const card = await (await fetch(personEndpoint, { headers })).json();
    assert.deepEqual(card.recent_reports.map(({ summary }) => summary), ["Вторая редакция"]);
    assert.deepEqual(card.open_commitments, []);
    const removed = await fetch(`${base}/api/meetings/${meeting.id}`, {
      method: "DELETE", headers: { Authorization: `Bearer ${owner.access_token}` },
    });
    assert.equal(removed.status, 200);
    assert.deepEqual(await getCommitments("?status=all"), []);
    const orphanSession = await fetch(`${base}/api/assistant/sessions/${liveSession.session_id}`, {
      headers: { Authorization: `Bearer ${owner.access_token}` },
    });
    assert.equal(orphanSession.status, 404);
    const deletedEvents = await fetch(`${base}/api/meetings/${meeting.id}/live-sessions/${liveSession.session_id}/events`, {
      headers: { Authorization: `Bearer ${owner.access_token}` },
    });
    assert.equal(deletedEvents.status, 404);

    const expiredMeeting = await app.get(MeetingsService).create(owner.user.id, { title: "Expired", goals: ["Close"] });
    const expiredSession = await app.get(AssistantService).createForMeeting(owner.user.id, expiredMeeting.id);
    await app.get(DatabaseService).query("UPDATE assistant_sessions SET expires_at=now()-interval '1 second',status='open' WHERE id=$1::uuid", [expiredSession.id]);
    const expiredRemove = await fetch(`${base}/api/meetings/${expiredMeeting.id}`, {
      method: "DELETE", headers: { Authorization: `Bearer ${owner.access_token}` },
    });
    assert.equal(expiredRemove.status, 200);

    const empty = await app.get(MeetingsService).create(owner.user.id, { title: "Без записи", goals: ["Обсудить"] });
    const emptyEndpoint = `${base}/api/meetings/${empty.id}`;
    const upstreamBeforeEmpty = upstream.length;
    assert.equal((await fetch(emptyEndpoint + "/end", { method: "POST", headers })).status, 202);
    let emptyReport;
    for (let i = 0; i < 100; i++) {
      emptyReport = await (await fetch(emptyEndpoint + "/report", { headers })).json();
      if (emptyReport.report_status === "ready") break;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.equal(emptyReport.report_status, "ready");
    assert.match(emptyReport.report.summary, /без записанных реплик/);
    assert.equal(upstream.length, upstreamBeforeEmpty);
  } finally {
    releaseStt();
    for (const socket of sockets) socket.terminate();
    await app.close();
    await new Promise(resolve => provider.close(resolve));
  }
});
