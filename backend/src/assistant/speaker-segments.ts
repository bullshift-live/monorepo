import type { SpeakerLabel } from "./speaker-calibration";

export type SpeakerTurn = {
  start_ms: number;
  end_ms: number;
  speaker: SpeakerLabel;
  person_id?: string;
  person_name?: string;
  guest_tag?: number;
  guest_confirmed?: true;
  packet_speaker?: number;
  embedding?: number[];
  wearer_reference?: boolean;
  continues_previous?: boolean;
  owner_continuation?: boolean;
  context_conflict?: boolean;
};

type Identity = Pick<SpeakerTurn, "speaker" | "person_id" | "person_name" | "guest_tag">;
export type SessionGuest = { tag: number; sourceTag?: number; embedding: number[]; person?: { id: string; name: string }; latestEmbedding?: number[]; priorEmbedding?: number[] };
type Reference = { key: string; identity: Identity; embedding: number[]; threshold: number };
const OWNER_THRESHOLD = 0.65;
const PERSON_THRESHOLD = 0.65;
const GUEST_THRESHOLD = 0.7;
const MIN_MARGIN = 0.12;
const DISTINCT_VOICE_THRESHOLD = 0.3;
const DISTINCT_DIARIZED_GUEST = 0.5;
const CORROBORATED_OWNER_PROFILE_MIN = 0.45;
const CORROBORATED_OWNER_ANCHOR_MIN = 0.5;
const OWNER_CONTRAST_PROFILE_MIN = 0.4;
const OWNER_CONTRAST_MARGIN = 0.2;
const OWNER_CONTRAST_ANCHOR_MIN = 0.4;
const OWNER_CONTRAST_PAIR_MIN = 0.48;
const OWNER_ANCHOR_AGREEMENT_MIN = 0.6;
const NEAR_DUPLICATE_SIMILARITY = 0.9995;

function similarity(a: number[], b: number[]) {
  return a.reduce((sum, value, i) => sum + value * b[i], 0);
}

type GuestEvidence = "unconstrained" | "wearer_range" | "separate_voice" | "repeated_voice";

export class SpeakerMatcher {
  private references: Reference[] = [];
  private lastGuest = 0;
  private readonly initialGuestLimit: number;

  constructor(private readonly owner: number[] | undefined, people: { id: string; name: string; embedding: number[] }[],
    guests: SessionGuest[], recentOwner?: number[]) {
    if (owner) this.references.push({ key: "owner", identity: { speaker: "user" }, embedding: owner, threshold: OWNER_THRESHOLD });
    if (owner && recentOwner?.length === owner.length && recentOwner.every(Number.isFinite)
      && Math.abs(Math.hypot(...recentOwner) - 1) < 0.001 && this.ownerSimilarity(recentOwner) >= OWNER_THRESHOLD) {
      this.references.push({ key: "owner", identity: { speaker: "user" }, embedding: recentOwner, threshold: OWNER_THRESHOLD });
    }
    for (const { id, name, embedding } of people) {
      this.references.push({
        key: `person:${id}`, identity: { speaker: "other", person_id: id, person_name: name },
        embedding, threshold: PERSON_THRESHOLD,
      });
    }
    for (const { tag, sourceTag, embedding, person, priorEmbedding, latestEmbedding } of guests) {
      if (!Number.isSafeInteger(tag) || tag <= 0) continue;
      this.lastGuest = Math.max(this.lastGuest, tag, Number.isSafeInteger(sourceTag) ? sourceTag! : 0);
      if (Array.isArray(embedding) && embedding.length && embedding.length <= 1024
        && embedding.every(Number.isFinite) && Math.abs(Math.hypot(...embedding) - 1) < 0.001) {
        // A provisional guest from before enrollment can be the wearer. Reserve
        // its tag, but never let that duplicate veto a match to the new sample.
        if (!person && owner && priorEmbedding && [embedding, priorEmbedding].some(prior =>
          prior.length === owner.length && prior.reduce((sum, value, i) => sum + value * owner[i], 0) >= GUEST_THRESHOLD)) continue;
        this.addGuest(tag, embedding, person);
        // Keep the first sample as an anchor. A noisy match cannot move a guest
        // to another voice through a chain of locally similar observations.
        if (latestEmbedding?.length === embedding.length && latestEmbedding.every(Number.isFinite) &&
            Math.abs(Math.hypot(...latestEmbedding)-1)<0.001 &&
            latestEmbedding.reduce((sum,v,i)=>sum+v*embedding[i],0)>=GUEST_THRESHOLD) {
          this.addGuest(tag,latestEmbedding,person);
        }
      }
    }
    this.initialGuestLimit = this.lastGuest;
  }

  private ownerSimilarity(embedding: number[]) {
    const owner = this.owner;
    return owner?.length === embedding.length ? embedding.reduce((sum, value, i) => sum + value * owner[i], 0) : -1;
  }

  private compare(embedding: number[], evidence: GuestEvidence = "unconstrained"): { match?: Reference; distinct: boolean } {
    // Repeated samples of the same identity do not compete for the runner-up position.
    const scores = new Map<string, { ref: Reference; score: number }>();
    for (const ref of this.references) {
      if (ref.embedding.length !== embedding.length) continue;
      if (ref.key === "owner" && ref.embedding !== this.owner && this.ownerSimilarity(embedding) <= DISTINCT_VOICE_THRESHOLD) continue;
      const score = embedding.reduce((total, value, i) => total + value * ref.embedding[i], 0);
      const previous = scores.get(ref.key);
      if (!previous || score > previous.score || (score === previous.score && ref.identity.guest_tag && !previous.ref.identity.guest_tag)) {
        scores.set(ref.key, { ref, score });
      }
    }
    const [first, second] = Array.from(scores.values()).sort((a, b) => b.score - a.score);
    if (first && first.score >= first.ref.threshold && first.score - (second?.score ?? -1) >= MIN_MARGIN) {
      return { match: first.ref, distinct: false };
    }
    // An intermediate score can be a mixed window or a noisy rendition of a known voice.
    return { distinct: [...scores.values()].every(({ref,score}) =>
      score <= ((evidence === "separate_voice" && ref.key === "owner") ||
        (evidence === "repeated_voice" && !ref.identity.person_id) ? DISTINCT_DIARIZED_GUEST : DISTINCT_VOICE_THRESHOLD)) };
  }

  disputesOwner(embedding: number[]) {
    return this.owner?.length === embedding.length && this.ownerSimilarity(embedding) <= DISTINCT_VOICE_THRESHOLD;
  }

  knownIdentity(embedding: number[]) {
    return this.compare(embedding).match?.identity;
  }

  matchesOwner(embedding: number[]) {
    return this.knownIdentity(embedding)?.speaker === "user";
  }

  isNewGuest(tag: number | undefined) {
    return tag !== undefined && tag > this.initialGuestLimit;
  }

  corroboratesOwnerContinuation(embedding: number[], adjacent: number[]) {
    const owner = this.owner;
    if (!owner || owner.length !== embedding.length || adjacent.length !== embedding.length) return false;
    const paired = similarity(embedding, adjacent);
    return similarity(embedding, owner) >= .30 && similarity(adjacent, owner) >= .45 && paired >= .45 &&
      !this.references.some(ref => ref.key !== "owner" && !this.isNewGuest(ref.identity.guest_tag) &&
        ref.embedding.length === embedding.length && paired - similarity(embedding, ref.embedding) < MIN_MARGIN);
  }

  corroboratesOwnerWithPacket(embedding: number[], pooled: number[], anchors: readonly number[][]) {
    const owner = this.owner;
    if (!owner || embedding.length !== owner.length || pooled.length !== owner.length ||
        similarity(embedding,owner) < .44 || similarity(pooled,owner) < .48 ||
        similarity(embedding,pooled) < .85) return false;
    const others = this.references.filter(ref => ref.key !== "owner" && !this.isNewGuest(ref.identity.guest_tag) &&
      ref.embedding.length === owner.length);
    if (!others.some(ref => similarity(owner,ref.embedding) <= DISTINCT_VOICE_THRESHOLD)) return false;
    const strongestOther = (sample: number[]) => Math.max(...others.map(ref => similarity(sample,ref.embedding)));
    const otherTurn = strongestOther(embedding), otherPacket = strongestOther(pooled);
    return anchors.some(anchor => {
      if (anchor.length !== owner.length || Math.abs(Math.hypot(...anchor) - 1) >= .001 ||
          !this.matchesOwner(anchor)) return false;
      const turnScore = similarity(embedding,anchor), packetScore = similarity(pooled,anchor);
      return turnScore >= .50 && packetScore >= .52 && Math.max(turnScore,packetScore) < NEAR_DUPLICATE_SIMILARITY &&
        turnScore - otherTurn >= .10 && packetScore - otherPacket >= .10;
    });
  }

  corroboratesOwner(embedding: number[], anchors: readonly number[][], fullSpeech: boolean) {
    const owner = this.owner;
    if (!owner || owner.length !== embedding.length || anchors.length < 2) return false;
    const score = similarity(embedding, owner);
    const others = this.references.filter(ref => ref.key !== "owner" &&
      !this.isNewGuest(ref.identity.guest_tag) && ref.embedding.length === embedding.length);
    const margin = score - Math.max(...others.map(ref => similarity(embedding, ref.embedding)));
    const direct = score >= CORROBORATED_OWNER_PROFILE_MIN && margin >= MIN_MARGIN;
    const contrast = fullSpeech && score >= OWNER_CONTRAST_PROFILE_MIN && margin >= OWNER_CONTRAST_MARGIN &&
      others.some(ref => similarity(ref.embedding, owner) <= DISTINCT_VOICE_THRESHOLD);
    if (!direct && !contrast) return false;
    const minimum = contrast ? OWNER_CONTRAST_ANCHOR_MIN : CORROBORATED_OWNER_ANCHOR_MIN;
    const agreeing = anchors.filter(anchor => Array.isArray(anchor) && anchor.length === embedding.length &&
      Math.abs(Math.hypot(...anchor) - 1) < .001 && similarity(anchor, owner) >= OWNER_THRESHOLD)
      .map(anchor => ({anchor, score: similarity(anchor, embedding)})).filter(sample => sample.score >= minimum);
    return agreeing.some((sample, index) => agreeing.slice(0, index).some(previous => {
      const agreement = similarity(sample.anchor, previous.anchor);
      if (agreement < OWNER_ANCHOR_AGREEMENT_MIN || agreement >= NEAR_DUPLICATE_SIMILARITY) return false;
      const agreesWithBoth = Math.min(sample.score, previous.score) >= CORROBORATED_OWNER_ANCHOR_MIN;
      const pairScore = (sample.score + previous.score) / Math.sqrt(2 + 2 * agreement);
      return direct && agreesWithBoth || contrast && pairScore >= OWNER_CONTRAST_PAIR_MIN;
    }));
  }

  match(embedding: number[], evidence: GuestEvidence = "unconstrained", referencedGuest?: number, allowNewGuest = true): Omit<SpeakerTurn, "start_ms" | "end_ms"> {
    const { match, distinct } = this.compare(embedding,evidence);
    if (evidence === "wearer_range" && (!match || match.identity.speaker === "user")) {
      const ownerScore = this.ownerSimilarity(embedding);
      const competingIdentity = this.references.some(ref => ref.identity.person_id && ref.embedding.length === embedding.length
        && embedding.reduce((sum, value, i) => sum + value * ref.embedding[i], 0) > ownerScore - MIN_MARGIN);
      if (ownerScore >= OWNER_THRESHOLD && !competingIdentity) return { speaker: "user", embedding, wearer_reference: true };
    }
    if (match) return { ...match.identity, embedding };
    if (referencedGuest !== undefined) {
      const guest = this.references.find(ref=>ref.identity.guest_tag === referencedGuest);
      if (guest) return { ...guest.identity };
    }
    if (!distinct || evidence === "wearer_range") {
      if (this.owner && evidence === "separate_voice" && this.ownerSimilarity(embedding) <= DISTINCT_VOICE_THRESHOLD) return { speaker: "other" };
      return { speaker: "unknown" };
    }
    // Keep the sample eligible for corroboration without reserving a session number.
    if (!allowNewGuest) return {speaker:this.owner ? "other" : "unknown"};
    const tag = this.lastGuest + 1;
    if (!Number.isSafeInteger(tag)) return { speaker: "unknown" };
    this.lastGuest = tag;
    return { ...this.addGuest(tag, embedding).identity, embedding };
  }

  private addGuest(tag: number, embedding: number[], person?: SessionGuest["person"]): Reference {
    const ref: Reference = person ? {
      key: `person:${person.id}`, identity: { speaker: "other", person_id: person.id, person_name: person.name, guest_tag: tag },
      embedding, threshold: PERSON_THRESHOLD,
    } : {
      key: `guest:${tag}`, identity: { speaker: this.owner?.length === embedding.length ? "other" : "unknown", guest_tag: tag },
      embedding, threshold: GUEST_THRESHOLD,
    };
    this.references.push(ref);
    return ref;
  }
}

export function appendSpeakerTurn(turns: SpeakerTurn[], turn: SpeakerTurn) {
  const previous = turns.at(-1);
  if (previous && previous.end_ms === turn.start_ms && previous.speaker === turn.speaker
    && previous.person_id === turn.person_id && previous.guest_tag === turn.guest_tag) {
    previous.end_ms = turn.end_ms;
  } else {
    turns.push(turn);
  }
}
