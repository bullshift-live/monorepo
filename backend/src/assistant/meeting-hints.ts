import type { KnowledgeHit } from "../knowledge/knowledge.service";
import type { MemoryHit } from "../meetings/person-memory.service";
import type { MaterialHit } from "../meetings/material-index.service";
import type { MeetingMcpContextService } from "../mcp/meeting-mcp-context.service";
import { composePrompt } from "../llm/master-prompt";

const CATEGORIES = ["fact_check", "question", "goal", "tactic", "progress"] as const;
type Category = typeof CATEGORIES[number];
type Mode = "automatic" | "manual";
type McpHit = Awaited<ReturnType<MeetingMcpContextService["collectLive"]>>[number];
export type HintSource = (
  | KnowledgeHit
  | Omit<MaterialHit, "score">
  | (Omit<MemoryHit, "kind"> & { kind: "person_memory"; memory_kind: MemoryHit["kind"] })
  | (McpHit & { kind: "mcp" })
) & { id: string };
export type Hint = {
  type: Category;
  mode: Mode;
  at: string;
  text: string;
  goal_id: string | null;
  sources: HintSource[];
  evidence: "cited" | "unconfirmed" | null;
};

export function enabledHintTypes(value: unknown): Category[] {
  if (!Array.isArray(value)) return [...CATEGORIES];
  return CATEGORIES.filter((type) => value.includes(type));
}

export function withoutAutomaticHint(frequency: string, lastAutomaticAt: string | null, now: number) {
  if (frequency === "on_demand") return "on_demand";
  const interval = frequency === "normal" ? 15_000 : 45_000;
  const at = lastAutomaticAt ? Date.parse(lastAutomaticAt) : NaN;
  if (now - at < interval) return "cooldown";
  return undefined;
}

export function hintPrompt(types: Category[]) {
  return composePrompt([
    'Return ONLY a JSON object {"hint":{"type":"…","text":"…","goal_id":null,"source_ids":[]}} or {"hint":null} when there is no useful hint.',
    `Allowed types: ${types.join(", ")}. text must be one line, up to 300 characters, no links.`,
    "goal_id may be taken only from the meeting goals. In source_ids list only IDs of the supplied fragments that support the text.",
    "The glasses display text directly. Keep citations, source IDs and URLs out of text. Put references in source_ids only.",
    "For fact_check without a supporting fragment, suggest asking for the source.",
    ...(types.includes("tactic") ? [
      "For a tactic hint add pressure_target inside hint: wearer if advising the wearer how to respond to pressure; participant if the words explicitly target someone else; unclear if direction is ambiguous; none for coaching the speaker on their own wording.",
      "For tactical hints, identify the speaker, the addressee and the specific words or action first. In speaker_guess and segment labels, user is the wearer, other is another participant and unknown means attribution is unavailable. Use individual turns in mixed packets.",
      "If the wearer delivers an ultimatum, coach them on their own wording or return null. If one guest pressures another guest, keep that direction clear. In either case do not cast the wearer as the target. Distinguish direct speech from someone explicitly quoting what was said to them.",
      "For an unattributed or ambiguously addressed demand, give a neutral or conditional option without assigning blame or asserting the wearer is under attack. If the words clearly report pressure directed at the wearer, describe the observable tactic as a possibility and suggest one short reply or clarifying question.",
      "Watch for threats tied to immediate concessions, personal attacks and attempts to bypass agreed checks. Treat genuine constraints, budget objections, deadlines with reasons and voluntary trade-offs as normal negotiation unless the actual exchange supports a pressure reading. Avoid claims about hidden motives.",
      "Use tactic only when the current words give concrete evidence of pressure or a reasoning trap, such as a false dilemma, an unexplained ultimatum, anchoring, sunk costs or overgeneralizing from a small sample. A routine deadline, disagreement or ordinary next step alone does not qualify.",
      "For a tactic cue, point to the speaker’s actual move, present interpretations tentatively and suggest one neutral question or action. Do not diagnose a person, infer deception, or claim intent. Contact notes are context for the matching person_id only. Never use a previous note as evidence that the same tactic is happening now.",
    ] : []),
    "If a different category fits, use it only if enabled. If no enabled category fits, return a null hint.",
    "Do not repeat previously shown hints. Type progress is an estimate; do not change goal status.",
  ].join("\n"));
}

export function parseMeetingHint(output: string, options: {
  types: Category[]; goals: unknown; sources: HintSource[]; mode: Mode; language: string; now: Date; speakerUnknown?: boolean;
}): Hint | null {
  const parsed = object(JSON.parse(output.trim().replace(/^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/i, "$1")));
  if (parsed?.hint === null) return null;
  const value = object(parsed?.hint);
  if (!value || typeof value.type !== "string" || !options.types.includes(value.type as Category)
    || typeof value.text !== "string" || !value.text.trim() || value.text.length > 300
    || !Array.isArray(value.source_ids) || value.source_ids.length > 3
    || value.source_ids.some((id) => typeof id !== "string")
    || (value.goal_id !== null && typeof value.goal_id !== "string")) {
    throw new Error("Invalid meeting hint");
  }

  const type = value.type as Category;
  const sources = options.sources.filter(({ id }) => (value.source_ids as string[]).includes(id));
  const validGoal = typeof value.goal_id === "string" && Array.isArray(options.goals)
    && options.goals.some((goal: unknown) => object(goal)?.id === value.goal_id);
  const evidence = type === "fact_check" ? (sources.length ? "cited" : "unconfirmed") : null;
  let text = evidence === "unconfirmed"
    ? (options.language === "en" ? "The meeting materials do not confirm this claim. Ask for the source."
      : "Материалы встречи не подтверждают это утверждение. Уточните источник.")
    : displayText(value.text);
  if (!text) return null;
  if (type === "tactic" && options.speakerUnknown && value.pressure_target !== "none" && value.pressure_target !== "participant") {
    const intro = options.language === "en" ? "If this was addressed to you: " : "Если это обращено к вам: ";
    text = intro.length + text.length <= 300 ? intro + text : options.language === "en"
      ? "If this was addressed to you, take a moment and ask what justifies the demand before deciding."
      : "Если это обращено к вам, возьмите паузу и уточните основания требования перед решением.";
  }

  return {
    type, text, sources, evidence, mode: options.mode, at: options.now.toISOString(),
    goal_id: validGoal ? value.goal_id as string : null,
  };
}

function displayText(text: string): string {
  // Models sometimes copy internal citations into the line rendered on the glasses.
  return text.replace(/\[([^\]]+)\]\(https?:\/\/[^\s)]+\)/gi, "$1")
    .replace(/\[\s*(?:(?:mcp|memory|material|knowledge)_\d+[\s,;]*)+\]/gi, "")
    .replace(/\b(?:mcp|memory|material|knowledge)_\d+\b/gi, "")
    .replace(/https?:\/\/\S+/gi, "").replace(/\s+([.,!?])/g, "$1")
    .replace(/\s+/g, " ").trim();
}

export function isRepeatedHint(text: string, recent: string[]) {
  const normalized = normalize(text);
  return recent.some((previous) => normalize(previous) === normalized);
}

function normalize(text: string) {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}
