import { BadRequestException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { record, stringField, uuidField } from "../common/validation";

export type Goal = { id: string; text: string; status: "open" | "in_progress" | "achieved" };
export function parseGoalStatus(value: unknown): Goal["status"] {
  if (value !== "open" && value !== "in_progress" && value !== "achieved") {
    throw new BadRequestException("status must be open, in_progress or achieved");
  }
  return value;
}

export type MeetingInput = {
  title: string;
  type: string;
  person_ids: string[];
  goals: Goal[];
  user_role: string;
  instructions: string;
  scheduled_at: string | null;
  language: "ru" | "en";
  hint_frequency: "rare" | "normal" | "on_demand";
  hint_types: string[];
  retain_transcript: boolean;
};

const allowedFields = ["title","type","person_ids","goals","user_role","instructions","scheduled_at","language","hint_frequency","hint_types","retain_transcript"];
const types = ["technical_debate", "negotiation", "job_interview", "introduction"];

export function meetingInput(value: unknown, existing?: MeetingInput): MeetingInput {
  const data = record(value);
  if (Object.keys(data).some((key) => !allowedFields.includes(key)))
    throw new BadRequestException("Meeting contains unknown fields");
  if (existing && !Object.keys(data).length)
    throw new BadRequestException("Provide meeting fields to change");
  const type = data.type === undefined ? existing?.type || "negotiation" : stringField(data.type,"type",32);
  if (!types.includes(type)) throw new BadRequestException("Invalid meeting type");
  const language = data.language === undefined ? existing?.language || "ru" : data.language;
  if (language !== "ru" && language !== "en") throw new BadRequestException("language: ru or en");
  const frequency = data.hint_frequency === undefined ? existing?.hint_frequency || "rare" : data.hint_frequency;
  if (frequency !== "rare" && frequency !== "normal" && frequency !== "on_demand")
    throw new BadRequestException("hint_frequency: rare, normal or on_demand");
  const hintTypes = data.hint_types === undefined ? existing?.hint_types || ["fact_check","question","goal","tactic","progress"] : data.hint_types;
  if (!Array.isArray(hintTypes) || hintTypes.length > 5 || hintTypes.some((type) => !["fact_check","question","goal","tactic","progress"].includes(type as string)) || new Set(hintTypes).size !== hintTypes.length)
    throw new BadRequestException("hint_types: unique values fact_check, question, goal, tactic, progress");
  const retainTranscript = data.retain_transcript === undefined ? existing?.retain_transcript ?? true : data.retain_transcript;
  if (typeof retainTranscript !== "boolean") throw new BadRequestException("retain_transcript must be a boolean");
  let goals = existing?.goals || [];
  if (data.goals !== undefined) {
    if (!Array.isArray(data.goals) || data.goals.length < 1 || data.goals.length > 3)
      throw new BadRequestException("Provide 1 to 3 goals");
    const texts = data.goals.map((goal) => stringField(goal,"goals",1000));
    if (new Set(texts).size !== texts.length) throw new BadRequestException("Goals must not repeat");
    goals = texts.map((text) => existing?.goals.find((goal) => goal.text === text) || { id: randomUUID(), text, status: "open" });
  }
  if (!goals.length) throw new BadRequestException("Provide 1 to 3 goals");
  // person_ids is the only participant field. The first entry is the primary
  // participant used internally for commitments and person memory.
  let personIds = existing?.person_ids ?? [];
  if (data.person_ids !== undefined) {
    if (!Array.isArray(data.person_ids) || data.person_ids.length > 20)
      throw new BadRequestException("Provide up to 20 participants");
    personIds = data.person_ids.map((value) => uuidField(value, "person_ids").toLowerCase());
    if (new Set(personIds).size !== personIds.length)
      throw new BadRequestException("Participants must not repeat");
  }
  let scheduled = existing?.scheduled_at || null;
  if (data.scheduled_at !== undefined) scheduled = data.scheduled_at === null ? null : scheduledAt(data.scheduled_at);
  return {
    title: data.title === undefined && existing ? existing.title : stringField(data.title,"title",200),
    type,
    person_ids: personIds,
    goals,
    user_role: data.user_role === undefined ? existing?.user_role || "" : stringField(data.user_role,"user_role",200,0),
    instructions: data.instructions === undefined ? existing?.instructions || "" : stringField(data.instructions,"instructions",10000,0),
    scheduled_at: scheduled,
    language,
    hint_frequency: frequency,
    hint_types: hintTypes as string[],
    retain_transcript: retainTranscript,
  };
}

function scheduledAt(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value)))
    throw new BadRequestException("scheduled_at must be an ISO datetime with a timezone");
  const day = value.slice(0,10);
  if (!validDate(day) || Number(value.slice(11,13)) > 23 || Number(value.slice(14,16)) > 59 || Number(value.slice(17,19) || "0") > 59)
    throw new BadRequestException("Invalid scheduled_at date or time");
  return new Date(value).toISOString();
}

export function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000-")) return false;
  const date = new Date(value + "T00:00:00.000Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0,10) === value;
}
