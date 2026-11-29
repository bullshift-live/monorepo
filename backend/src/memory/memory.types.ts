import { createHash } from "node:crypto";

export const drivePassage = Symbol("drivePassage");
export type Evidence = { [drivePassage]?: string; id: string; kind: string; title: string; quote: string; href?: string; date?: string };
export type Claim = { kind?: "clarification"; text: string; citations: string[] };
export type EvidenceRef = Pick<Evidence, "id" | "kind"> & { digest: string };
export type Thread = { id: string; person_id: string | null; title: string; updated_at: Date };
export type SourceGroup = "workspace" | "gbrain";
export type StoredTurn = { id: string; question: string; claims: Claim[]; refs: EvidenceRef[]; incomplete: boolean; unavailable_sources: SourceGroup[] };
export type Turn = Omit<StoredTurn, "refs"> & { sources: Evidence[]; status: "answered" | "no_evidence" | "withheld" };

export function evidenceFingerprint(s: Evidence) {
  return createHash("sha256").update(JSON.stringify([s.id, s.kind, s.title, s.quote, s.href ?? "", s.date ?? ""])).digest("hex");
}
