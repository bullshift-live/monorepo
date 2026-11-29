import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { parseReport, reportContext, type ReportEvidence } from "../src/meetings/meeting-report-content";
import { MeetingReportService } from "../src/meetings/meeting-report.service";
import { refreshDraftSpeakerSources } from "../src/meetings/report-speaker-sources";
import { DatabaseService } from "../src/database/database.service";
import type { OpenRouterService } from "../src/llm/openrouter.service";

test("report retains the original speaker label and reference of a cited knowledge decision", () => {
  const source = { id: "knowledge_1", kind: "knowledge", item_id: randomUUID(), source_id: "telegram:" + randomUUID() + ":42",
    source_title: "Никита · Вы", title: "Цена", excerpt: "Согласен на 50" };
  const context = reportContext({ title: "Цена", language: "ru", goals: [], timeline: [], briefingSources: [source] });
  assert.equal(JSON.parse(context.input).untrusted_briefing_sources[0].source_title, source.source_title);
  const report = parseReport(JSON.stringify({ summary: "Цена", commitments: [], goal_statuses: [], follow_up_draft: "",
    disputed_points: [{ text: "Кто согласовал цену?", event_ids: [], source_ids: [source.id] }] }), context);
  assert.equal(report.sources[0].source_id, source.source_id);
  assert.equal(report.sources[0].source_title, source.source_title);
});

test("parseReport includes counterparty_behavior_observations field", async () => {
  const evidence: ReportEvidence = {
    title: "Test", language: "en", goals: [], timeline: [],
  };
  const context = reportContext(evidence);
  const output = JSON.stringify({
    summary: "Test", commitments: [], disputed_points: [], goal_statuses: [],
    follow_up_draft: "", performance_review: "", counterparty_behavior_observations: "Communicates directly, prefers written summaries.",
  });
  const report = parseReport(output, context);
  assert.equal(report.counterparty_behavior_observations, "Communicates directly, prefers written summaries.");
});

test("parseReport defaults counterparty_behavior_observations to empty string when missing", async () => {
  const evidence: ReportEvidence = {
    title: "Test", language: "en", goals: [], timeline: [],
  };
  const context = reportContext(evidence);
  const output = JSON.stringify({
    summary: "Test", commitments: [], disputed_points: [], goal_statuses: [],
    follow_up_draft: "", performance_review: "",
  });
  const report = parseReport(output, context);
  assert.equal(report.counterparty_behavior_observations, "");
});

test("parseReport rejects counterparty_behavior_observations over 2000 chars", async () => {
  const evidence: ReportEvidence = {
    title: "Test", language: "en", goals: [], timeline: [],
  };
  const context = reportContext(evidence);
  const longText = "x".repeat(2001);
  const output = JSON.stringify({
    summary: "Test", commitments: [], disputed_points: [], goal_statuses: [],
    follow_up_draft: "", performance_review: "", counterparty_behavior_observations: longText,
  });
  assert.throws(() => parseReport(output, context), /Invalid meeting report text/);
});

test("parseReport accepts exactly 2000 char counterparty_behavior_observations", async () => {
  const evidence: ReportEvidence = {
    title: "Test", language: "en", goals: [], timeline: [],
  };
  const context = reportContext(evidence);
  const exactText = "x".repeat(2000);
  const output = JSON.stringify({
    summary: "Test", commitments: [], disputed_points: [], goal_statuses: [],
    follow_up_draft: "", performance_review: "", counterparty_behavior_observations: exactText,
  });
  const report = parseReport(output, context);
  assert.equal(report.counterparty_behavior_observations, exactText);
});

test("report context distinguishes session-local guest labels, bounds segment text and validates commitment references", () => {
  const segments = [{ speaker: "other", guest_tag: 1, transcript: "I will send the quote." },
    { speaker: "other", person_name: "Anna", person_id: randomUUID(), transcript: "Understood." }];
  const timeline = Array.from({ length: 100 }, (_, i) => ({
    session_id: `session-${i % 2}`, event_id: i + 1, request_id: String(i), type: "transcript.final",
    transcript: "I will send the quote. Understood.", segments,
  }));
  const context = reportContext({ title: "Meeting", language: "en", goals: [], timeline });
  const supplied = JSON.parse(context.input).transcript;
  assert.ok(supplied.length <= 80);
  assert.ok(supplied.reduce((length: number, turn: object) => length + JSON.stringify(turn).length, 0) <= 24000);
  const last = supplied.at(-1);
  assert.equal(last.transcript, undefined);
  assert.equal(last.segments[0].transcript, "I will send the quote.");
  assert.equal(last.segments[1].person_name, "Anna");
  assert.equal(last.segments[0].guest_tag, supplied.at(-2).segments[0].guest_tag);
  assert.notEqual(last.session_id, supplied.at(-2).session_id);
  const ref = { event_id: last.event_id, segment_index: 0 };
  const item = { who: null, what: "Send quote", event_ids: [last.event_id], due_date: null, speaker_ref: ref };
  const report = parseReport(JSON.stringify({
    summary: "Meeting", follow_up_draft: "", disputed_points: [], goal_statuses: [],
    commitments: [item, { ...item, who: "Someone else" }, { ...item, speaker_ref: { ...ref, segment_index: 99 } }],
  }), context);
  assert.deepEqual(report.commitments.map(c => c.speaker_ref), [ref, undefined, undefined]);
  assert.equal(report.speaker_sources?.[0].segments[0].guest_tag, 1);
  assert.ok(!JSON.stringify(report.speaker_sources).includes("send the quote"));
  const long = reportContext({ title: "Meeting", language: "en", goals: [], timeline: [{
    ...timeline[0], segments: [{ ...segments[0], transcript: "x".repeat(2000) }, segments[1]],
  }] });
  assert.ok(long.excerpts.truncated);
  assert.equal(JSON.parse(long.input).transcript[0].transcript.length, 1200);
});

test("report completion, speaker corrections and confirmation respect transcript retention and manual edits", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async () => {
  const db = new DatabaseService({ datasourceUrl: process.env.MCP_TEST_DATABASE_URL });
  const owner = randomUUID();
  const model = { async *complete(input: string) {
    const eventId = JSON.parse(input).transcript[0].event_id;
    const item = { what: "Send quote", who: null, due_date: null, event_ids: [eventId] };
    yield { event: "token", data: { text: JSON.stringify({
      summary: "Quote", follow_up_draft: "", goal_statuses: [], disputed_points: [],
      commitments: [{ ...item, speaker_ref: { event_id: eventId, segment_index: 0 } }, { ...item, who: "Sales" }],
    }) } };
  } } as unknown as OpenRouterService;
  const service = new MeetingReportService(db, model);
  try {
    await db.appUser.create({ data: { id: owner, name: "Report test" } });
    for (const retain of [true, false]) {
      const meetingId = randomUUID(), sessionId = randomUUID(), reportId = randomUUID();
      await db.meeting.create({ data: { id: meetingId, userId: owner, title: "Sales", goals: [{ id: randomUUID(), text: "Agree", status: "open" }],
        type: "negotiation", status: "ending", retainTranscript: retain } });
      await db.assistantSession.create({ data: { id: sessionId, userId: owner, meetingId, status: "closed" } });
      const segment = { transcript: "I will send it tomorrow.", speaker: "other", guest_tag: 1 };
      const payload = { transcript: segment.transcript, segments: [segment], request_id: "test" };
      const first = await db.assistantEvent.create({ data: { sessionId, payload: { ...payload, type: "transcript.final" } } });
      await db.assistantEvent.create({ data: { sessionId, payload: { ...payload, type: "response" } } });
      await db.assistantTurnEmbedding.create({ data: { sessionId, requestId: "test", model: "model", embedding: [{ index: 0, embedding: [1] }] } });
      await db.meetingReport.create({ data: { id: reportId, meetingId, status: "processing" } });
      await service["processJob"]({ id: reportId, meeting_id: meetingId });
      const ready = await service.get(owner, meetingId);
      assert.equal(ready.report_status, "ready");
      assert.equal(await db.assistantTurnEmbedding.count({ where: { sessionId } }), retain ? 1 : 0);
      const stored = await db.assistantEvent.findMany({ where: { sessionId } });
      for (const event of stored) {
        assert.equal(Object.hasOwn(event.payload as object, "transcript"), retain);
        assert.equal(Object.hasOwn(event.payload as object, "segments"), retain);
      }
      if (retain) {
        const id = Number(first.id);
        const correct = async (name: string) => db.transaction(async tx => {
          await tx.query("UPDATE assistant_events SET payload=jsonb_set(payload,'{segments}', $2::jsonb) WHERE id=$1",
            [id, JSON.stringify([{ ...segment, person_id: randomUUID(), person_name: name }])]);
          await refreshDraftSpeakerSources(tx, meetingId, [id]);
        });
        await service.review(owner, meetingId, { summary: "Manually edited" });
        await correct("Anna");
        const report = (await db.meetingReport.findUniqueOrThrow({ where: { meetingId } })).reviewedPayload as ReturnType<typeof parseReport>;
        assert.equal(report.summary, "Manually edited");
        assert.deepEqual(report.commitments.map(c => c.who), ["Anna", "Sales"]);
        assert.equal(report.speaker_sources?.[0].segments[0].person_name, "Anna");
        // A stale tab can still carry the original owner and a valid speaker reference.
        const stale = { ...report.commitments[0], who: null, expected_who: null };
        await assert.rejects(service.review(owner, meetingId, { confirm: true, commitments: [stale] }), { status: 409 });
        const latest = await service.get(owner, meetingId);
        assert.equal(latest.confirmed_at, null);
        assert.deepEqual((latest.report as ReturnType<typeof parseReport>).commitments[0], report.commitments[0]);
        const echo = await service.review(owner, meetingId, { commitments: report.commitments });
        assert.deepEqual((echo.report as ReturnType<typeof parseReport>).commitments[0].speaker_ref, { event_id: id, segment_index: 0 });
        await service.review(owner, meetingId, { commitments: [{ ...report.commitments[0], who: "Manual owner" }] });
        await correct("Maria");
        const edited = (await db.meetingReport.findUniqueOrThrow({ where: { meetingId } })).reviewedPayload as ReturnType<typeof parseReport>;
        assert.equal(edited.commitments[0].who, "Manual owner");
        assert.equal(edited.speaker_sources?.[0].segments[0].person_name, "Maria");
      }
      await service.review(owner, meetingId, { confirm: true });
      assert.equal(await db.assistantTurnEmbedding.count({ where: { sessionId } }), 0);
      const confirmed = await service.get(owner, meetingId);
      await db.transaction(tx => refreshDraftSpeakerSources(tx, meetingId, [Number(first.id)]));
      assert.deepEqual(await service.get(owner, meetingId), confirmed);
    }
  } finally {
    await db.appUser.deleteMany({ where: { id: owner } });
    await db.$disconnect();
  }
});
