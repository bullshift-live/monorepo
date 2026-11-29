require("reflect-metadata");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const WebSocket = require("ws");

test("four speakers, guest correction and cross-meeting recognition through the live API", {
  skip: !process.env.MCP_TEST_DATABASE_URL, timeout: 35_000,
}, async (t) => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  process.env.AUDIO_BACKEND = "openrouter";
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { AuthService } = require("../dist/auth/auth.service");
  const { DatabaseService } = require("../dist/database/database.service");
  const { OpenRouterService } = require("../dist/llm/openrouter.service");
  const { RealtimeGateway } = require("../dist/realtime/realtime.gateway");
  const { SpeakerEmbeddingService } = require("../dist/assistant/speaker-embedding.service");
  const app = await NestFactory.create(AppModule, { logger: false });
  const db = app.get(DatabaseService);
  const encoder = app.get(SpeakerEmbeddingService);
  const model = app.get(OpenRouterService);
  const users = [];
  const sockets = [];
  let address;
  const names = ["Владелец", "Анна", "Олег", "Илья"];
  function identity(pcm) { return Math.round(Math.abs(pcm.readInt16LE(0)) / 1000) - 1; }
  function samples(i) {
    const buf = Buffer.alloc(32_000);
    for (let b = 0; b < buf.length; b += 2) buf.writeInt16LE((b % 4 ? -1 : 1) * (i + 1) * 1000, b);
    return buf;
  }
  function vector(i) { return names.map((_name, n) => n === i ? 1 : 0); }
  t.mock.method(encoder, "extract", async pcm => Float32Array.from(vector(identity(pcm))));
  t.mock.method(model, "isConfigured", () => true);
  t.mock.method(model, "transcribeAudio", async ({ buffer }) => names[identity(buffer.subarray(44))] + " говорит");
  try {
    await app.listen(0, "127.0.0.1");
    app.get(RealtimeGateway).attach(app.getHttpServer());
    address = await app.getUrl();
    async function login() {
      const login = await app.get(AuthService).authenticateIdentity({ provider: "telegram", subject: randomUUID(), name: "Meeting test" });
      users.push(login.user.id);
      return login;
    }
    const owner = await login(), outsider = await login();
    const headers = token => ({ Authorization: "Bearer " + token, "Content-Type": "application/json" });
    async function api(path, method = "GET", body, token = owner.access_token) {
      const response = await fetch(address + path, { method, headers: headers(token), body: body && JSON.stringify(body) });
      const result = await response.json();
      return { status: response.status, result };
    }
    const profile = i => ({ [encoder.modelId]: { model: encoder.modelId, embedding: vector(i) } });
    await db.appUser.update({ where: { id: owner.user.id }, data: { speakerProfiles: profile(0) } });
    const people = [];
    for (const i of [1, 2, 3]) {
      people.push(await db.person.create({ data: { id: randomUUID(), userId: owner.user.id, name: names[i],
        speakerProfiles: i === 3 ? {} : profile(i) } }));
    }
    const mistaken = await db.person.create({ data: { id: randomUUID(), userId: owner.user.id, name: "Елена" } });
    people.push(mistaken);
    const conflict = await db.person.create({ data: { id: randomUUID(), userId: owner.user.id,
      name: "Не приглашён", speakerProfiles: profile(3) } });
    async function meeting(hintTypes = [], participants = people) {
      const { result: m, status } = await api("/api/meetings", "POST", {
        title: "Тест встречи", type: "negotiation", goals: ["Обсудить сроки"], person_ids: participants.map(p => p.id), hint_types: hintTypes,
      });
      assert.equal(status, 201);
      const path = "/api/meetings/" + m.id;
      const { result: s } = await api(path + "/live-sessions", "POST");
      const route = path + "/live-sessions/" + s.session_id;
      const ws = new WebSocket(address.replace("http:", "ws:") + path + "/live");
      sockets.push(ws);
      await once(ws, "open");
      function wait(type, requestId) {
        return new Promise((resolve, reject) => {
          const timeout = setTimeout(() => { ws.off("message", listener); reject(new Error("Missing " + type)); }, 8000);
          function listener(raw) {
            const event = JSON.parse(raw);
            if (event.type === "request.error" || event.type === "error" ||
                (event.type === type && (!requestId || event.request_id === requestId))) {
              clearTimeout(timeout); ws.off("message", listener);
              if (event.type !== type) reject(new Error(event.message));
              else resolve(event);
            }
          }
          ws.on("message", listener);
        });
      }
      const ready = wait("session.ready");
      ws.send(JSON.stringify({ type: "session.start", session_id: s.session_id, access_token: owner.access_token }));
      await ready;
      assert.equal((await api(path + "/live-sessions")).result.sessions[0].session_id, s.session_id);
      return { route, meetingId: m.id, sessionId: s.session_id, async turn(indices) {
        const id = randomUUID();
        const events = Promise.all([wait("transcript.final", id), wait("response", id)]);
        ws.send(JSON.stringify({ type: "input.audio", sample_rate: 16000, request_id: id,
          audio: Buffer.concat(indices.map(samples)).toString("base64") }));
        const [turn, response] = await events;
        assert.deepEqual(response.segments, turn.segments);
        assert.doesNotMatch(JSON.stringify(turn), /embedding/);
        return turn;
      } };
    }
    const first = await meeting();
    const turn = await first.turn([0, 1, 2, 3]);
    assert.deepEqual(turn.segments.map(s => s.transcript), names.map(n => n + " говорит"));
    assert.deepEqual(turn.segments.map(s => s.person_name || s.guest_tag || s.speaker), ["user", "Анна", "Олег", 1]);
    const again = await first.turn([3]);
    assert.equal(again.segments[0].guest_tag, 1);
    const correction = { event_id: turn.event_id, segment_index: 3, person_id: people[2].id };
    const correctionRoute = first.route + "/speaker-labels";
    const guest = { guest_tag: 1, person_id: people[2].id };
    assert.equal((await api(correctionRoute, "PATCH", guest, outsider.access_token)).status, 404);
    assert.equal((await api(correctionRoute, "PATCH", { ...guest, person_id: conflict.id })).status, 404);
    assert.equal((await api(correctionRoute, "PATCH", { ...guest, guest_tag: 2 })).status, 404);
    assert.equal((await api(correctionRoute, "PATCH", { ...correction, guest_tag: 1 })).status, 400);
    assert.equal((await api(correctionRoute, "PATCH", { ...guest, guest_tag: 0 })).status, 400);
    assert.equal((await api(correctionRoute, "PATCH", correction, outsider.access_token)).status, 404);
    assert.equal((await api(correctionRoute, "PATCH", { ...correction, person_id: conflict.id })).status, 404);
    const newGuest = {guest_tag: 1, new_person_name: mistaken.name};
    assert.equal((await api(correctionRoute, "PATCH", {...newGuest,person_id:mistaken.id})).status, 400);
    assert.equal((await api(correctionRoute, "PATCH", newGuest, outsider.access_token)).status, 404);
    const extraSeats = Array.from({length: 16}, () => ({id: randomUUID(), userId: owner.user.id, name: "Participant"}));
    await db.person.createMany({data:extraSeats});
    await db.meetingParticipant.createMany({data:extraSeats.map((p, i) => ({meetingId:first.meetingId,personId:p.id,position:10+i}))});
    assert.equal((await api(correctionRoute, "PATCH", newGuest)).status, 409);
    assert.equal(await db.person.count({where:{userId:owner.user.id,name:mistaken.name}}),1);
    await db.person.deleteMany({where:{id:{in:extraSeats.map(p=>p.id)}}});
    const assigned = await Promise.all([api(correctionRoute,"PATCH",newGuest), api(correctionRoute,"PATCH",newGuest)]);
    assert.deepEqual(assigned.map(r=>r.status),[200,200]);
    assert.equal(assigned.filter(r=>r.result.person_created).length,1);
    const createdId = assigned[0].result.person_id;
    assert.equal(assigned[1].result.person_id,createdId);
    assert.notEqual(createdId,mistaken.id);
    assert.equal(await db.person.count({where:{userId:owner.user.id,name:mistaken.name}}),2);
    assert.equal(await db.meetingParticipant.count({where:{meetingId:first.meetingId,personId:createdId}}),1);
    assert.equal((await api(correctionRoute,"PATCH",{guest_tag:1,new_person_name:"Different name"})).status,409);
    const afterMistake = await first.turn([3]);
    assert.equal(afterMistake.segments[0].person_id, createdId);
    assert.equal(afterMistake.segments[0].guest_tag, 1);
    // Reassign the later automatically recognized turn, including all earlier occurrences.
    const edited = { event_id: afterMistake.event_id, segment_index: 0 };
    const intermediate = await api(correctionRoute, "PATCH", { ...edited, person_id: people[1].id });
    assert.equal(intermediate.status, 200);
    assert.equal(intermediate.result.profile_added, false);
    const twoVoices = await first.turn([2, 3]);
    assert.deepEqual(twoVoices.segments.map(s => [s.person_id, s.guest_tag]), [
      [people[1].id, undefined], [people[1].id, 1],
    ]);
    assert.equal((await api(correctionRoute, "PATCH", { ...guest, expected_person_id: null })).status, 409);
    const correctGuest = { ...guest, expected_person_id: people[1].id };
    const corrected = await api(correctionRoute, "PATCH", correctGuest);
    assert.equal(corrected.status, 200, JSON.stringify(corrected.result));
    assert.equal(corrected.result.profile_added, true);
    assert.equal(corrected.result.target_event_id, turn.event_id);
    assert.equal(corrected.result.segment_index, 3);
    const replay = await api(correctionRoute, "PATCH", correctGuest);
    assert.equal(replay.status, 200);
    assert.equal(replay.result.profile_added, false);
    assert.deepEqual((await db.person.findUniqueOrThrow({ where: { id: createdId } })).speakerProfiles, {});
    assert.deepEqual((await db.person.findUniqueOrThrow({ where: { id: mistaken.id } })).speakerProfiles, {});
    assert.deepEqual((await db.person.findUniqueOrThrow({ where: { id: people[1].id } })).speakerProfiles, profile(2));
    const { result: history } = await api(first.route + "/events");
    for (const row of history.filter(r => r.segments)) {
      assert.equal(row.segments.at(-1).person_name, "Илья");
      assert.equal(row.segments.at(-1).guest_tag, 1);
      if (row.request_id === twoVoices.request_id) assert.equal(row.segments[0].person_name, "Олег");
    }
    assert.equal((await first.turn([3])).segments[0].person_id, people[2].id);
    const next = await meeting();
    assert.equal((await api(next.route + "/speaker-labels", "PATCH", guest)).status, 404);
    // A continuous meeting can exceed the generic SDK session's 100-request quota.
    await db.assistantRequest.createMany({ data: Array.from({ length: 100 }, (_, i) => ({
      sessionId: next.sessionId, requestId: "earlier_" + i, hash: "test", status: "completed",
    })) });
    const laterMeeting = await next.turn([3]);
    assert.equal(laterMeeting.segments[0].person_id, people[2].id);
    assert.equal(laterMeeting.segments[0].guest_tag, undefined);
    // Exercise the prompt boundary with distinct notes and actual multi-segment audio packets.
    for (const person of people.slice(0, 2)) {
      await db.person.update({ where: { id: person.id }, data: { notes: "Private observation for " + person.name } });
    }
    const prompts = [];
    t.mock.method(model, "complete", async function* (_text, options) {
      const message = options.conversation.find(item => item.content.startsWith('{"untrusted_participant_notes":'));
      prompts.push(message ? JSON.parse(message.content).untrusted_participant_notes : []);
      yield { event: "token", data: { text: '{"hint":null}' } };
    });
    const coaching = await meeting(["tactic"]);
    for (const indices of [[1], [1, 2], [0]]) await coaching.turn(indices);
    assert.deepEqual(prompts.map(notes => notes.map(note => [note.person_id, note.notes])), [
      [[people[0].id, "Private observation for Анна"]],
      [[people[0].id, "Private observation for Анна"], [people[1].id, "Private observation for Олег"]],
      [],
    ]);
    await db.meetingReport.create({data:{id:randomUUID(),meetingId:first.meetingId,status:"ready",confirmedAt:new Date()}});
    assert.equal((await api(correctionRoute,"PATCH",guest)).status,409);
    const reportSessions = "/api/meetings/" + first.meetingId + "/report/sessions";
    const reportSession = reportSessions + "/" + first.sessionId;
    assert.equal((await api(reportSessions)).status, 200);
    assert.equal((await api(reportSession + "/events")).status, 200);
    assert.equal((await api(reportSession + "/speaker-labels", "PATCH", { ...correction, expected_person_id: null })).status, 409);
    assert.equal((await api(reportSession + "/events", "GET", undefined, outsider.access_token)).status, 404);
    const strangers = await meeting([], []);
    const forward = await strangers.turn([1,2]);
    const reversed = await strangers.turn([2,1]);
    assert.deepEqual(forward.segments.map(s=>s.guest_tag),[1,2]);
    assert.deepEqual(reversed.segments.map(s=>s.guest_tag),[2,1]);
    const assignment = await api(strangers.route+"/speaker-labels","PATCH",{guest_tag:1,new_person_name:"Первый участник"});
    assert.equal(assignment.status,200);
    const {result:assignedHistory}=await api(strangers.route+"/events");
    for (const event of assignedHistory.filter(e=>e.segments)) {
      for(const segment of event.segments) {
        assert.equal(segment.person_id,segment.guest_tag===1?assignment.result.person_id:undefined);
      }
    }
    await app.get(AuthService).logout(await app.get(AuthService).resolve("Bearer " + owner.access_token));
    assert.equal((await api(reportSessions)).status, 401);
    assert.equal((await api(reportSession + "/events")).status, 401);
    assert.equal((await api(reportSession + "/speaker-labels", "PATCH", correction)).status, 401);
  } finally {
    for (const socket of sockets) socket.terminate();
    try { await db.appUser.deleteMany({ where: { id: { in: users } } }); } finally { await app.close(); }
  }
});
