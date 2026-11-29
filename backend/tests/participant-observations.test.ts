import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { ReportHistoryService } from "../src/assistant/report-history.service";
import { DatabaseService } from "../src/database/database.service";
import type { OpenRouterService } from "../src/llm/openrouter.service";
import { parseReport, reportContext } from "../src/meetings/meeting-report-content";
import type { ModelReport } from "../src/meetings/meeting-report-review";
import { MeetingReportService } from "../src/meetings/meeting-report.service";

const reportFields = { summary: "Discussed two offers", follow_up_draft: "", commitments: [], disputed_points: [], goal_statuses: [] };
const ref = (event_id: number, segment_index: number) => ({ event_id, segment_index });
const observation = (text: string, ...evidence: ReturnType<typeof ref>[]) => ({ text, evidence });

test("observations require original, in-roster, same-person speech for every citation", () => {
  const people = ["Pat", "Lee"].map(name => ({ id: randomUUID(), name }));
  const segments = [
    { speaker: "other", person_id: people[0].id, person_name: "Old name", transcript: "Send me the costs." },
    { speaker: "other", person_id: people[1].id, person_name: "Lee", transcript: "I need the schedule." },
    { speaker: "other", guest_tag: 1, transcript: "I'll call." },
    { speaker: "user", person_id: people[0].id, person_name: "Pat", transcript: "I'll check." },
    { speaker: "other", person_id: randomUUID(), person_name: "Uninvited", transcript: "Call me." },
  ];
  const event = { event_id: 7, session_id: "a", request_id: "r", type: "transcript.final", transcript: "Conversation", segments };
  const context = reportContext({ title: "Review", language: "en", goals: [], participants: people, timeline: [
    event, { ...event, event_id: 8, type: "response" },
    { ...event, event_id: 9, type: "meeting.action_result", action: "mark_moment", target_event_id: 8 },
    { ...event, event_id: 10, session_id: "b", type: "response" },
  ] });
  const model = [
    observation("Missing event", ref(5, 0)), observation("Mixed", ref(8, 0), ref(8, 1)),
    observation("Unresolved", ref(8, 2)), observation("Owner", ref(8, 3)), observation("Foreign", ref(8, 4)),
    observation("No canonical transcript", ref(10, 0)), observation("Wrong index", ref(8, 99)),
    { ...observation("Forged", ref(8, 0)), person_id: people[1].id },
    { text: "Requested costs", evidence: [{ ...ref(8, 0), transcript: "model quote" }, ref(8, 0)] },
    observation("Asked for the schedule", ref(8, 1)),
  ];
  const parsed = parseReport(JSON.stringify({ ...reportFields, participant_observations: model }), context);
  assert.deepEqual(parsed.participant_observations, people.map((p, i) => ({
    person_id: p.id, person_name: p.name, text: i === 0 ? "Requested costs" : "Asked for the schedule", stale: false,
    evidence: [{ ...ref(7, i), transcript: segments[i].transcript }],
  })));
});

test("a speaker correction invalidates only affected proposals and selected notes append atomically", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async () => {
  const db = new DatabaseService({ datasourceUrl: process.env.MCP_TEST_DATABASE_URL });
  const owner = randomUUID(), meetingId = randomUUID(), sessionId = randomUUID(), reportId = randomUUID();
  const model = { async *complete(input: string) {
    const id = JSON.parse(input).transcript[0].event_id;
    yield { event: "token", data: { text: JSON.stringify({ ...reportFields, participant_observations: [
      observation("Requested costs", ref(id, 0)), observation("Requested dates", ref(id, 1)),
    ] }) } };
  } } as unknown as OpenRouterService;
  const service = new MeetingReportService(db, model);
  try {
    await db.appUser.create({ data: { id: owner, name: "Owner" } });
    const [a, b] = await Promise.all(["Pat", "Lee"].map(name => db.person.create({
      data: { id: randomUUID(), userId: owner, name, notes: name },
    })));
    await db.meeting.create({ data: { id: meetingId, userId: owner, personId: a.id, title: "Sales", goals: [{ id: randomUUID(), text: "Review", status: "open" }],
      type: "negotiation", status: "ending", additionalParticipants: { create: [{ personId: b.id, position: 0 }] } } });
    await db.assistantSession.create({ data: { id: sessionId, userId: owner, meetingId, status: "closed" } });
    const payload = { request_id: "req", transcript: "Costs? Dates?", segments: [
      { speaker: "other", guest_tag: 1, person_id: a.id, person_name: a.name, transcript: "Costs?" },
      { speaker: "other", person_id: b.id, person_name: b.name, transcript: "Dates?" },
    ] };
    const event = await db.assistantEvent.create({ data: { sessionId, payload: { type: "transcript.final", ...payload } } });
    await db.assistantEvent.create({ data: { sessionId, payload: { type: "response", ...payload } } });
    await db.meetingReport.create({ data: { id: reportId, meetingId, status: "processing" } });
    await service["processJob"]({ id: reportId, meeting_id: meetingId });
    const review = (body: unknown) => service.review(owner, meetingId, body);
    const save = (person_id: string, text: string) => review({ save_participant_observation: { person_id, text } });
    const notes = async (id: string) => (await db.person.findUniqueOrThrow({ where: { id } })).notes;
    const ready = await service.get(owner, meetingId);
    assert.equal((ready.report as ModelReport).participant_observations?.length, 2);
    assert.deepEqual((await review({ confirm: true })).saved_behavior_notes, []);
    assert.equal(await notes(a.id), a.name);
    await review({ summary: "Manual edit" });
    await new ReportHistoryService(db).assign(owner, meetingId, sessionId, {
      event_id: Number(event.id), segment_index: 0, expected_person_id: a.id, person_id: b.id,
    });
    const updated = await service.get(owner, meetingId);
    assert.deepEqual((updated.report as ModelReport).participant_observations?.map(o => o.stale), [true, false]);
    assert.equal((updated.report as ModelReport).summary, "Manual edit");
    assert.deepEqual((updated.model_report as ModelReport).participant_observations?.map(o => o.stale), [false, false]);
    await assert.rejects(save(a.id, "Stale text"), { status: 409 });
    await assert.rejects(review({ confirm: true, append_behavior_notes_to_person: true, behavior_person_id: a.id,
      counterparty_behavior_observations: "Bypass" }), { status: 400 });
    await db.person.update({ where: { id: b.id }, data: { notes: "x".repeat(9999) } });
    await assert.rejects(save(b.id, "Edited selection"), { status: 409 });
    assert.deepEqual((await service.get(owner, meetingId)).saved_behavior_notes, []);
    await db.person.update({ where: { id: b.id }, data: { notes: b.name } });
    const saves = await Promise.all([save(b.id, "Edited selection"), save(b.id, "Edited selection")]);
    for (const result of saves) {
      assert.equal(result.confirmed_at, null);
      assert.deepEqual(result.saved_behavior_notes, [{ person_id: b.id, text: "Edited selection" }]);
      assert.equal((result.report as ModelReport).participant_observations?.[1].text, "Requested dates");
    }
    assert.equal(await notes(a.id), a.name);
    assert.equal(await notes(b.id), b.name + "\n\nEdited selection");
    await assert.rejects(save(b.id, "Conflicting selection"), { status: 409 });

    const privateMeeting = randomUUID(), privateSession = randomUUID(), privateReport = randomUUID();
    await db.meeting.create({ data: { id: privateMeeting, userId: owner, personId: a.id, title: "Delivery",
      goals: [{ id: randomUUID(), text: "Review", status: "open" }], type: "negotiation", status: "ending",
      retainTranscript: false, additionalParticipants: { create: [{ personId: b.id, position: 0 }] } } });
    await db.assistantSession.create({ data: { id: privateSession, userId: owner, meetingId: privateMeeting, status: "closed" } });
    const redactedEvent = await db.assistantEvent.create({ data: { sessionId: privateSession, payload: { type: "transcript.final", ...payload } } });
    await db.meetingReport.create({ data: { id: privateReport, meetingId: privateMeeting, status: "processing" } });
    await service["processJob"]({ id: privateReport, meeting_id: privateMeeting });
    const stored = await db.assistantEvent.findUniqueOrThrow({ where: { id: redactedEvent.id } });
    assert.equal(Object.hasOwn(stored.payload as object, "segments"), false);
    const confirmed = await service.review(owner, privateMeeting, { confirm: true });
    for (const [participant, text] of [[a, "Asked about costs."], [b, "Asked about dates."]] as const) {
      const separate = await service.review(owner, privateMeeting, { save_participant_observation: { person_id: participant.id, text } });
      assert.deepEqual(separate.confirmed_at, confirmed.confirmed_at);
    }
    assert.equal(await notes(a.id), a.name + "\n\nAsked about costs.");
    assert.equal(await notes(b.id), b.name + "\n\nEdited selection\n\nAsked about dates.");
  } finally {
    await db.appUser.deleteMany({ where: { id: owner } });
    await db.$disconnect();
  }
});
