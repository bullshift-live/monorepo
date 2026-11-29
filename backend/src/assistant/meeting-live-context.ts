import type { ParticipantNote } from "../meetings/participant-notes";
import type { SpokenSegment } from "./live-speakers";
import type { ChatMessage } from "../llm/chat.types";

const RECENT_ROUNDS = 6;
const RECENT_CHARS = 4500;
const OLDER_CHARS = 1600;
export const NEXT_HINT_REQUEST = "Предложи следующую короткую полезную подсказку с учетом целей и контекста встречи.";

export type LiveTurn = { transcript?: unknown; text?: unknown; speaker?: unknown; used_knowledge?: boolean };

// Keep the generated advice separate from the live evidence used for fact checks.
export function liveBriefingMessage(payload: unknown): ChatMessage | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
  // Library permissions and rule conditions are checked afresh for each live turn.
  if ((payload as { used_knowledge?: boolean }).used_knowledge) return;
  const summary: Record<string, string[]> = {};
  for (const section of ["key_arguments", "expected_objections", "questions", "red_lines"]) {
    const rows = (payload as Record<string, unknown>)[section];
    if (!Array.isArray(rows)) continue;
    const texts = rows.slice(0, 3).flatMap(row => {
      const text = typeof row?.text === "string" ? row.text.trim().slice(0, 240) : "";
      return text ? [text] : [];
    });
    if (texts.length) summary[section] = texts;
  }
  if (Object.keys(summary).length) return {
    role: "user",
    content: JSON.stringify({ untrusted_pre_meeting_briefing: summary }),
  };
}

function attributedTranscript(turn: LiveTurn, text: string) {
  if (turn.speaker === "user") return `[Владелец] ${text}`;
  if (turn.speaker === "other") return `[Собеседник] ${text}`;
  return text;
}

export function liveHistory(turns: LiveTurn[]): ChatMessage[] {
  const older = turns.slice(0, -RECENT_ROUNDS);
  const recent = turns.slice(-RECENT_ROUNDS);
  let remaining = RECENT_CHARS;
  const history: ChatMessage[] = [];
  for (const turn of recent.reverse()) {
    const pair: ChatMessage[] = [];
    if (!turn.used_knowledge && typeof turn.text === "string" && turn.text && remaining > 0) {
      const content = turn.text.slice(0, Math.min(300, remaining));
      pair.unshift({ role: "assistant", content });
      remaining -= content.length;
    }
    if (typeof turn.transcript === "string" && turn.transcript && remaining > 0) {
      const content = attributedTranscript(turn, turn.transcript).slice(0, Math.min(900, remaining));
      pair.unshift({ role: "user", content });
      remaining -= content.length;
    }
    history.unshift(...pair);
  }
  const summary = older.flatMap((turn) => typeof turn.transcript === "string" && turn.transcript
    ? [attributedTranscript(turn, turn.transcript).replace(/\s+/g, " ").trim().slice(0, 180)]
    : []).join("\n").slice(0, OLDER_CHARS);
  if (summary) history.unshift({ role: "user", content: `Краткие выдержки из ранних реплик (контекст):\n${summary}` });
  return history;
}


export function notesForSpeakers(notes: ParticipantNote[], segments?: Pick<SpokenSegment, "speaker" | "person_id">[]) {
  const identified = new Set(segments?.filter(turn => turn.speaker === "other").map(turn => turn.person_id));
  return notes.filter(note => identified.has(note.person_id));
}
