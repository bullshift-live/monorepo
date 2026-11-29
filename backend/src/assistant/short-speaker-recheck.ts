import type { GuestReference } from "./guest-references";
import type { SpokenSegment } from "./live-speakers";

type ReviewableSegment = SpokenSegment & { speaker_reviewed?: boolean };
export type ShortSpeakerIdentity = { speaker: "user" } | { speaker: "other"; guest_tag: number; guest_confirmed: true };

const normalized = (text: string) => text.toLowerCase().replaceAll("ё", "е").replace(/[^\p{L}\p{N}]/gu, "");

export function isUnresolvedShortTurn(segment: ReviewableSegment) {
  const duration = segment.end_ms - segment.start_ms;
  return segment.speaker === "unknown" && !segment.speaker_reviewed && !segment.person_id && !segment.guest_tag &&
    duration > 0 && duration <= 1500 && Boolean(normalized(segment.transcript));
}

export function shortSpeakerCorrections(original: ReviewableSegment[], retry: SpokenSegment[]) {
  return original.flatMap((segment, index) => {
    if (!isUnresolvedShortTurn(segment)) return [];
    const matches = retry.filter(turn => {
      const overlap = Math.min(turn.end_ms, segment.end_ms) - Math.max(turn.start_ms, segment.start_ms);
      return overlap >= 0.6 * Math.max(segment.end_ms - segment.start_ms, turn.end_ms - turn.start_ms) &&
        normalized(segment.transcript) === normalized(turn.transcript);
    });
    if (matches.length !== 1) return [];
    const match = matches[0];
    let identity: ShortSpeakerIdentity;
    if (match.speaker === "user") identity = { speaker: "user" };
    else if (match.speaker === "other" && match.guest_tag && match.guest_confirmed)
      identity = { speaker: "other", guest_tag: match.guest_tag, guest_confirmed: true };
    else return [];
    return [{ index, identity }];
  });
}

export function shortSpeakerContext(rate: number, availableBytes: number, wearer: readonly Buffer[], guests: readonly GuestReference[]) {
  let remaining = availableBytes;
  let voicedBytes = 0;
  const history: Buffer[] = [];
  const references: GuestReference[] = [];
  for (const guest of guests) {
    if (!guest.tag || guest.pcm.length + rate > remaining || voicedBytes + guest.pcm.length > 20 * rate) continue;
    references.push(guest);
    remaining -= guest.pcm.length + rate;
    voicedBytes += guest.pcm.length;
  }
  for (const clip of wearer) {
    if (clip.length + rate > remaining || voicedBytes + clip.length > 20 * rate) continue;
    history.push(clip);
    remaining -= clip.length + rate;
    voicedBytes += clip.length;
  }
  history.reverse(); // Wearer excerpts arrive newest first.
  return { history, guests: references };
}
