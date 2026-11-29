import { observeStage } from "../common/metrics";

const annotation = /\[\s*(?:(?:фоновая\s+)?музыка|играет музыка|шум|тишина|смех|аплодисменты|(?:background\s+)?music|(?:intro\s+|outro\s+)?jingle|static|keyboard\s+typing|noise|silence|laughter|applause)\s*\]/giu;

export function cleanTranscript(raw: string): string {
  const text = raw.trim();
  // Standalone captions (including previously unseen descriptions) carry no spoken turn.
  if (text.includes("[") && /^(?:\[[^\[\]]*\]|[\s.,!?…:;–—-])+$/u.test(text)) {
    observeStage("transcript_annotation", "skipped");
    return "";
  }
  const stripped = text.replace(annotation, " ");
  if (stripped === text) return text;
  const speech = stripped.replace(/[ \t]+/g, " ").replace(/\s+([,.:;!?…])/gu, "$1").trim();
  const result = /[^\p{P}\p{Z}\s]/u.test(speech) ? speech : "";
  observeStage("transcript_annotation", result ? "ok" : "skipped");
  return result;
}


// Keep only an unfinished bracket in memory so split markers never flash in live captions.
export function cleanTranscriptDelta(text: string) {
  const start = text.lastIndexOf("[");
  const incomplete = start > text.lastIndexOf("]") && text.length - start <= 64;
  return { text: (incomplete ? text.slice(0, start) : text).replace(annotation, " "),
    pending: incomplete ? text.slice(start) : "" };
}
