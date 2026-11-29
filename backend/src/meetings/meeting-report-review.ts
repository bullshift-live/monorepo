import { BadRequestException, ConflictException } from "@nestjs/common";
import { record, stringField, uuidField } from "../common/validation";
import { parseGoalStatus, validDate } from "./meeting.validation";
import type { parseReport } from "./meeting-report-content";

type GeneratedReport = ReturnType<typeof parseReport>;
export type ModelReport = Omit<GeneratedReport, "participant_observations"> & Partial<Pick<GeneratedReport, "participant_observations">>;

export function selectedObservation(raw: unknown) {
  const body = record(raw);
  if (!Object.hasOwn(body, "save_participant_observation")) return null;
  onlyFields(body, ["save_participant_observation"]);
  const selected = record(body.save_participant_observation);
  onlyFields(selected, ["person_id", "text"]);
  return { personId: uuidField(selected.person_id, "person_id").toLowerCase(), text: reviewText(selected.text, "text", 2000) };
}

const EDITABLE_FIELDS = ["summary", "commitments", "disputed_points", "goal_statuses", "follow_up_draft", "counterparty_behavior_observations"] as const;

export function applyReportChanges(base: ModelReport, raw: unknown) {
  const body = record(raw);
  onlyFields(body, [...EDITABLE_FIELDS, "confirm", "append_behavior_notes_to_person", "behavior_person_id"]);
  if (body.confirm !== undefined && typeof body.confirm !== "boolean") {
    throw new BadRequestException("confirm must be a boolean");
  }
  const appendBehavior = body.append_behavior_notes_to_person === true;
  if (body.append_behavior_notes_to_person !== undefined && typeof body.append_behavior_notes_to_person !== "boolean") {
    throw new BadRequestException("append_behavior_notes_to_person must be a boolean");
  }
  if (appendBehavior && base.participant_observations !== undefined) {
    throw new BadRequestException("Select a participant observation from the report");
  }
  if (appendBehavior && body.confirm !== true) throw new BadRequestException("Confirm the report to save a behavior note");
  if (body.behavior_person_id !== undefined && !appendBehavior) throw new BadRequestException("behavior_person_id requires a behavior note to save");
  const personId = body.behavior_person_id === undefined ? undefined : uuidField(body.behavior_person_id, "behavior_person_id").toLowerCase();
  const report = { ...base };
  const fields = EDITABLE_FIELDS.filter((field) => Object.hasOwn(body, field));
  const edited = fields.length > 0;

  if (!edited && body.confirm === undefined) throw new BadRequestException("Provide report fields or confirmation");

  if (Object.hasOwn(body, "summary")) report.summary = reviewText(body.summary, "summary", 2500);
  if (Object.hasOwn(body, "follow_up_draft")) {
    report.follow_up_draft = reviewText(body.follow_up_draft, "follow_up_draft", 4000, 0);
  }

  const explicitObservation = Object.hasOwn(body, "counterparty_behavior_observations");
  if (explicitObservation) {
    report.counterparty_behavior_observations = reviewText(body.counterparty_behavior_observations, "counterparty_behavior_observations", 2000, 0);
  }
  if (appendBehavior && !report.counterparty_behavior_observations?.trim()) {
    throw new BadRequestException("Provide an observation to save");
  }

  // Only references already backed by this report may be reused. The request never carries quote text.
  const quotes = new Map<number, ModelReport["disputed_points"][number]["quotes"][number]>();
  for (const point of base.disputed_points) {
    for (const quote of point.quotes) quotes.set(quote.event_id, quote);
  }
  for (const moment of base.important_moments) {
    if (!quotes.has(moment.target_event_id)) {
      quotes.set(moment.target_event_id, { event_id: moment.target_event_id, transcript: moment.transcript });
    }
  }
  const knownEvents = new Set([
    ...quotes.keys(),
    ...base.commitments.flatMap(({ event_ids }) => event_ids),
    ...base.disputed_points.flatMap(({ event_ids }) => event_ids),
    ...base.goal_statuses.flatMap(({ event_ids }) => event_ids),
    ...base.manual_goal_updates.map(({ target_event_id }) => target_event_id),
  ]);
  const knownSources = new Set(base.sources.map(({ id }) => id));

  if (Object.hasOwn(body, "commitments")) {
    report.commitments = rows(body.commitments, "commitments", 12).map((row) => {
      onlyFields(row, ["who", "what", "due_date", "event_ids", "speaker_ref", "expected_who"]);
      const who = row.who === null ? null : reviewText(row.who, "who", 160);
      const what = reviewText(row.what, "what", 500);
      const dueDate = row.due_date === null ? null : reviewText(row.due_date, "due_date", 10);
      if (dueDate !== null && !validDate(dueDate)) throw new BadRequestException("due_date must be a YYYY-MM-DD date");
      const ids = eventIds(row.event_ids, knownEvents);
      // Preserve a server-issued reference only on an unchanged commitment echoed by the client.
      const echo = row.speaker_ref === undefined ? undefined : record(row.speaker_ref);
      const linked = echo && base.commitments.filter(c => c.speaker_ref
        && c.speaker_ref.event_id === echo.event_id && c.speaker_ref.segment_index === echo.segment_index);
      if (Object.hasOwn(row, "expected_who")) {
        if (!echo || row.expected_who !== who) throw new BadRequestException("Invalid expected speaker");
        if (!linked?.some(c => c.who === who)) {
          throw new ConflictException("Speaker attribution changed. Review the updated agreement before saving.");
        }
      }
      const speakerRef = linked?.find(c => c.who === who && c.what === what && c.due_date === dueDate
        && c.event_ids.length === ids.length && c.event_ids.every(id => ids.includes(id)))?.speaker_ref;
      return { who, what, due_date: dueDate, event_ids: ids, ...(speakerRef && { speaker_ref: speakerRef }) };
    });
  }
  if (Object.hasOwn(body, "disputed_points")) {
    report.disputed_points = rows(body.disputed_points, "disputed_points", 12).map((row) => {
      onlyFields(row, ["text", "event_ids", "source_ids"]);
      const ids = eventIds(row.event_ids, knownEvents);
      const sourceIds = row.source_ids === undefined ? [] : values(row.source_ids, "source_ids", 5).map((value) => {
        const id = reviewText(value, "source_ids", 100);
        if (!knownSources.has(id)) throw new BadRequestException("Source not found in the report");
        return id;
      });
      return {
        text: reviewText(row.text, "text", 600),
        event_ids: ids,
        source_ids: [...new Set(sourceIds)],
        quotes: ids.flatMap((id) => {
          const quote = quotes.get(id);
          return quote ? [quote] : [];
        }),
      };
    });
  }
  if (Object.hasOwn(body, "goal_statuses")) {
    const changes = new Map<string, ReturnType<typeof parseGoalStatus>>();
    const knownGoals = new Set(base.goal_statuses.map(({ goal_id }) => goal_id));
    for (const row of rows(body.goal_statuses, "goal_statuses", 3)) {
      onlyFields(row, ["goal_id", "status"]);
      const id = uuidField(row.goal_id, "goal_id").toLowerCase();
      if (!knownGoals.has(id)) throw new BadRequestException("Goal not found in the report");
      if (changes.has(id)) throw new BadRequestException("A goal status is specified more than once");
      changes.set(id, parseGoalStatus(row.status));
    }
    report.goal_statuses = base.goal_statuses.map((goal) => ({
      ...goal,
      manual_status: changes.get(goal.goal_id) ?? goal.manual_status,
    }));
  }

  const saveBehavior = appendBehavior ? { personId, explicitObservation,
    onlyBehavior: fields.every(field => field === "counterparty_behavior_observations") } : null;
  return { report, confirm: body.confirm === true, edited, saveBehavior };
}

function eventIds(value: unknown, known: Set<number>): number[] {
  if (value === undefined) return [];
  const ids = values(value, "event_ids", 5).map((id) => {
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || !known.has(id)) {
      throw new BadRequestException("Event not found in the report");
    }
    return id;
  });
  return [...new Set(ids)];
}

function rows(value: unknown, field: string, limit: number) {
  return values(value, field, limit).map(record);
}

function values(value: unknown, field: string, limit: number): unknown[] {
  if (!Array.isArray(value) || value.length > limit) throw new BadRequestException(`Invalid field ${field}`);
  return value;
}

function reviewText(value: unknown, field: string, limit: number, minimum = 1): string {
  const text = stringField(value, field, limit, minimum);
  if (text.includes("\0")) throw new BadRequestException(`Invalid field ${field}`);
  return text;
}

function onlyFields(body: Record<string, unknown>, fields: readonly string[]) {
  if (Object.keys(body).some((field) => !fields.includes(field))) {
    throw new BadRequestException("Request contains unsupported fields");
  }
}
