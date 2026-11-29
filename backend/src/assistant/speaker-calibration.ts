import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from "@nestjs/common";
import { untilAborted } from "../common/deadline";
import { amplifyQuietSpeech } from "../transcription/quiet-speech";
import { SpeakerEmbeddingService } from "./speaker-embedding.service";
import { appendSpeakerTurn, SpeakerMatcher } from "./speaker-segments";
import type { SessionGuest, SpeakerTurn } from "./speaker-segments";
export type { SpeakerTurn } from "./speaker-segments";

import { operationLogFields } from "../common/operation-context";
import type { GuestMatch } from "./guest-references";
import { consensus } from "./voice-consensus";
import { observeStage } from "../common/metrics";
import { MAX_ENROLLMENT_SECONDS } from "../people/audio-decode";

const MIN_SAMPLE_MS = 1000;
const MAX_CALIBRATION_MS = 5000;
const WINDOW_MS = 20;
const MIN_SPEECH_MS = 800;
const BOUNDARY_CONTEXT_MS = 140;
const MAX_BOUNDARY_PAUSE_MS = 80;
const MAX_CLIPPED_FRACTION = 0.01;
const SILENCE_MEAN_SQUARE = (32768 * 10 ** (-55 / 20)) ** 2;
const OWNER_THRESHOLD = 0.65;
const OTHER_THRESHOLD = 0.3;
const INFERENCE_BUDGET_MS = 8000;
const MAX_FRESH_TURN_PROBES = 6;
const MIN_CONTINUATION_SPEECH_MS = 500;
const MAX_CONTINUATION_DURATION_MS = 1100;
const MAX_CONTINUATION_PAUSE_MS = 650;

const MIN_REALTIME_OWNER_REFERENCE_MS = 1600;
const MIN_NEW_REALTIME_GUEST_MS = 1600;
const MIN_BORROWED_REPLY_SPEECH_MS = 300;
const MAX_BORROWED_REPLY_MS = 750;
const BORROWED_OWNER_AUDIO_MS = 520;

type CurrentVoice = { embedding: number[]; full: boolean; voicedMs: number };


export type SpeakerLabel = "user" | "other" | "unknown";
export type SpeakerCalibration = { model: string; embedding: number[] };

@Injectable()
export class SpeakerAttributionService {
  private readonly logger = new Logger(SpeakerAttributionService.name);
  constructor(private readonly encoder: SpeakerEmbeddingService) {}

  get modelId() { return this.encoder.modelId; }

  async analyzeTurns(audio: string, sampleRate: number, ownerProfile: unknown,
    candidates: Array<{ id: string; name: string; profile: unknown }>,
    knownGuests: SessionGuest[], signal?: AbortSignal,
    ranges?: SpeakerTurn[], ownerLabels?: ReadonlySet<number>, recentOwner?: number[], guestMatches?: GuestMatch,
    ownerAnchors?: readonly number[][], allowOwnerContextRecovery = false): Promise<SpeakerTurn[]> {
    const source = Buffer.from(audio, "base64");
    const verifyOwnerRanges = allowOwnerContextRecovery || ownerAnchors !== undefined;
    const pcm = verifyOwnerRanges ? amplifyQuietSpeech(source,sampleRate) : source;
    const samples = Math.floor(pcm.length / 2);
    const duration = Number.isFinite(sampleRate) && sampleRate > 0 ? Math.round(samples * 1000 / sampleRate) : 0;
    const unknown: SpeakerTurn = { start_ms: 0, end_ms: duration, speaker: "unknown" };
    if (!supportedRate(sampleRate) || duration < MIN_SPEECH_MS || signal?.aborted) return ranges ?? [unknown];

    const timeout = AbortSignal.timeout(INFERENCE_BUDGET_MS);
    const budget = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const owner = validProfile(ownerProfile, this.modelId) ? ownerProfile.embedding : undefined;
    const matcher = new SpeakerMatcher(
      owner,
      candidates.flatMap(({ id, name, profile }) =>
        validProfile(profile, this.modelId) ? [{ id, name, embedding: profile.embedding }] : []),
      knownGuests, recentOwner,
    );
    if (ranges) {
      const samples = new Map<number, Buffer[]>();
      const identities = new Map<number, ReturnType<SpeakerMatcher["match"]>>();
      const seenGuests = new Set(knownGuests.map(guest=>guest.tag));
      const verifyRanges = verifyOwnerRanges || ranges.some(range=>range.continues_previous);
      const rangeCounts = new Map<number, number>();
      const rangeAudio = new Map<number, {pcm:Buffer; start:number; end:number}>();
      const currentVoices = new Map<number, CurrentVoice>();
      const groupedVoices = new Map<number, CurrentVoice>();
      const offset = (ms: number) => Math.round(ms * sampleRate / 1000) * 2;
      // Exclude overlaps and bound each voice sample to five seconds of audio.
      let covered = 0;
      for (const [index, range] of ranges.entries()) {
        const label = range.packet_speaker;
        const start = Math.max(range.start_ms, covered);
        const end = Math.min(range.end_ms, ranges[index + 1]?.start_ms ?? duration);
        covered = Math.max(covered, range.end_ms);
        if (label === undefined) continue;
        if (verifyRanges) rangeCounts.set(label, (rangeCounts.get(label) ?? 0) + 1);
        if (end <= start) continue;
        if (verifyRanges) rangeAudio.set(index, {pcm:pcm.subarray(offset(start), offset(Math.min(end,start+5000))),start,end});
        const parts = samples.get(label) ?? [];
        const available = sampleRate * 10 - parts.reduce((n, part) => n + part.length, 0);
        if (available <= 0) continue;
        parts.push(pcm.subarray(offset(start), Math.min(offset(start) + available, offset(end))));
        samples.set(label, parts);
      }
      for (const [label, parts] of samples) {
        const started = Date.now();
        let outcome: "ok" | "skipped" | "error" | "timeout" = "skipped";
        let reason = "insufficient_speech";
        const rangePcm = Buffer.concat(parts);
        const guest = guestMatches?.get(label);
        const leveled = ownerLabels ? levelDiarizedSpeech(rangePcm) : rangePcm;
        const activity = speechFrames(leveled,sampleRate);
        const corroborated = guest && guest.tag === undefined && activity.offsets.length >= 10;
        const speech = corroborated
          ? speechSample(Buffer.concat([guest.pcm, leveled]),sampleRate)
          : voicedSample(leveled,activity);
        try {
          if (budget.aborted) { outcome = "timeout"; reason = "deadline"; break; }
          if (!speech) continue;
          const embedding = normalize(await untilAborted(this.encoder.extract(speech, sampleRate, budget), budget));
          if (budget.aborted) { outcome = "timeout"; reason = "deadline"; break; }
          if (!embedding) { outcome = "error"; reason = "invalid_embedding"; continue; }
          const voicedMs = activity.offsets.length * WINDOW_MS;
          if (verifyRanges && rangeCounts.get(label) === 1 && !corroborated) currentVoices.set(label,{embedding,full:true,voicedMs});
          if (allowOwnerContextRecovery && !corroborated) groupedVoices.set(label,{embedding,full:true,voicedMs});
          const evidence = ownerLabels?.has(label) ? "wearer_range" :
            corroborated && speech.length >= sampleRate*3 ? "repeated_voice" :
            ownerLabels && speech.length >= sampleRate*4 ? "separate_voice" : "unconstrained";
          // When reference matching is active, one poor rendition of an existing
          // guest must not allocate another number. A second packet can confirm it.
          const allowNewGuest = guestMatches === undefined || (!seenGuests.size && ownerLabels !== undefined) || evidence === "repeated_voice";
          // A short, weak match may be the wearer. It can match an existing identity but cannot seed a guest.
          const restrictGuestEnrollment = allowOwnerContextRecovery && voicedMs < MIN_NEW_REALTIME_GUEST_MS;
          const known = restrictGuestEnrollment ? matcher.knownIdentity(embedding) : undefined;
          const identity = restrictGuestEnrollment
            ? known ? {...known,embedding} : {speaker:"unknown" as const}
            : matcher.match(embedding,evidence,guest?.tag,allowNewGuest);
          identities.set(label, identity);
          if (identity.guest_tag) {
            reason = seenGuests.has(identity.guest_tag) ? "guest_reused" : "guest_created";
            seenGuests.add(identity.guest_tag);
          } else if (identity.wearer_reference) reason = "wearer_reference";
          else if (!allowNewGuest && identity.speaker === "other" && !identity.person_id) reason = "awaiting_guest_confirmation";
          else reason = identity.speaker === "unknown" ? "ambiguous" : "identified";
          outcome = reason === "ambiguous" || reason === "awaiting_guest_confirmation" ? "skipped" : "ok";
        } catch {
          outcome = budget.aborted ? "timeout" : "error";
          reason = budget.aborted ? "deadline" : "encoder_error";
        } finally {
          const duration_ms = Date.now() - started;
          observeStage("live_speaker_match", outcome, duration_ms);
          this.logger.debug({event:"live_speaker_match", outcome, reason, duration_ms, ...operationLogFields()});
        }
      }
      const turns = ranges.map(range => ({...range, ...identities.get(range.packet_speaker!)}));
      if (!owner || !verifyRanges || budget.aborted) return turns;

      const started = Date.now();
      let failures = false;
      let continuationCount = 0;
      let recoveredOwnerCount = 0;
      let remaining = MAX_FRESH_TURN_PROBES;
      const fresh = new Map<number, CurrentVoice>();
      const probeRange = async (index: number, minSpeechMs = MIN_CONTINUATION_SPEECH_MS, minSpeechRatio = .6) => {
        const label = ranges[index].packet_speaker;
        const cached = fresh.get(index) ?? (label === undefined ? undefined : currentVoices.get(label));
        if (cached) return cached;
        const audio = rangeAudio.get(index)?.pcm;
        if (!audio || remaining <= 0 || budget.aborted) return;
        const activity = speechFrames(audio, sampleRate);
        const speech = voicedSample(audio, activity);
        const voicedMs = activity.offsets.length * WINDOW_MS;
        const short = !speech && !activity.clipped && voicedMs >= minSpeechMs &&
          activity.offsets.length * activity.windowBytes >= audio.length * minSpeechRatio;
        if (!speech && !short) return;
        remaining--;
        try {
          const embedding = normalize(await untilAborted(this.encoder.extract(speech ?? audio,sampleRate,budget),budget));
          if (!embedding) { failures = true; return; }
          const result = {embedding,full:Boolean(speech),voicedMs};
          fresh.set(index,result);
          return result;
        } catch {
          failures = true;
        }
      };

      const needsContinuationProbe = new Set<number>();
      for (let i = 1; i < ranges.length; i++) {
        if (!ranges[i].continues_previous) continue;
        needsContinuationProbe.add(i - 1).add(i);
      }
      const recoveryCandidates: number[] = [];
      for (const [index, range] of ranges.entries()) {
        if (budget.aborted) break;
        const label = range.packet_speaker;
        if (label === undefined) continue;
        const turn = turns[index];
        const other = turn.person_id || (turn.guest_tag !== undefined && !matcher.isNewGuest(turn.guest_tag));
        if (other) continue;
        const repeated = (rangeCounts.get(label) ?? 0) > 1;
        const independent = needsContinuationProbe.has(index) || (repeated && verifyOwnerRanges);
        if (!independent && !ownerAnchors?.length) continue;
        const voice = await probeRange(index);
        if (!voice) {
          // Provider IDs can combine speakers. Keep the grouped result only in the
          // established reference path, which already split its repeated labels.
          if (verifyOwnerRanges && repeated && turn.speaker === "user") turns[index] = range;
          continue;
        }
        if (independent && voice.full) {
          const match = matcher.match(voice.embedding,"unconstrained",undefined,false);
          if (match.speaker === "user" || match.guest_tag !== undefined || match.person_id) {
            turns[index] = {...range,...match};
            continue;
          }
          if (matcher.disputesOwner(voice.embedding)) {
            turns[index] = {...range,context_conflict:true};
            continue;
          }
        }
        if (allowOwnerContextRecovery && repeated && ownerAnchors?.length && voice.voicedMs >= MIN_REALTIME_OWNER_REFERENCE_MS) {
          recoveryCandidates.push(index);
        }
        if ((turn.speaker !== "user" || repeated) && matcher.corroboratesOwner(voice.embedding,ownerAnchors ?? [],voice.full)) {
          turns[index] = {...range,speaker:"user"};
        } else if (repeated && verifyOwnerRanges && turn.speaker === "user") {
          turns[index] = range;
        }
      }
      if (recoveryCandidates.length && !budget.aborted) {
        const conflictingLabels = new Set(turns.flatMap(turn => turn.context_conflict || turn.person_id || turn.guest_tag !== undefined
          ? [turn.packet_speaker] : []));
        for (const index of recoveryCandidates) {
          const turn = turns[index];
          const label = turn.packet_speaker;
          const voice = fresh.get(index);
          const grouped = label === undefined ? undefined : groupedVoices.get(label);
          if (turn.speaker === "unknown" && voice && grouped && !conflictingLabels.has(label) &&
              matcher.corroboratesOwnerWithPacket(voice.embedding,grouped.embedding,ownerAnchors ?? [])) {
            turns[index] = {...turn,speaker:"user",owner_continuation:true};
            recoveredOwnerCount++;
          }
        }
      }

      const resolved = turns.slice();
      for (let i = 1; i < resolved.length && !budget.aborted; i++) {
        const next = resolved[i], previous = resolved[i-1];
        const pause = next.start_ms - previous.end_ms;
        if (!next.continues_previous || pause < 0 || pause > MAX_CONTINUATION_PAUSE_MS) continue;
        const [candidateIndex, adjacentIndex] = previous.speaker === "user" ? [i,i-1] : [i-1,i];
        const candidate = resolved[candidateIndex];
        if (resolved[adjacentIndex].speaker !== "user" || resolved[adjacentIndex].owner_continuation || candidate.speaker !== "unknown" ||
            candidate.person_id || candidate.guest_tag !== undefined || candidate.context_conflict ||
            candidate.end_ms - candidate.start_ms > MAX_CONTINUATION_DURATION_MS) continue;
        const adjacent = await probeRange(adjacentIndex);
        const core = adjacent && await probeRange(candidateIndex);
        if (core && adjacent && matcher.corroboratesOwnerContinuation(core.embedding,adjacent.embedding)) {
          turns[candidateIndex] = {...candidate,speaker:"user",owner_continuation:true};
          continuationCount++;
        }
      }
      if (allowOwnerContextRecovery) {
        for (let i = 1; i < resolved.length && remaining > 0 && !budget.aborted; i++) {
          const previous = resolved[i-1], next = resolved[i];
          const pause = next.start_ms - previous.end_ms;
          if (next.packet_speaker === undefined || next.packet_speaker !== previous.packet_speaker ||
              pause < 0 || pause > MAX_CONTINUATION_PAUSE_MS) continue;
          const ownerFirst = previous.speaker === "user";
          const anchorIndex = ownerFirst ? i-1 : i, candidateIndex = ownerFirst ? i : i-1;
          const anchor = resolved[anchorIndex], candidate = turns[candidateIndex];
          if (anchor.speaker !== "user" || anchor.owner_continuation || !anchor.embedding ||
              anchor.end_ms - anchor.start_ms < MIN_REALTIME_OWNER_REFERENCE_MS ||
              candidate.speaker !== "unknown" || candidate.person_id || candidate.guest_tag !== undefined || candidate.context_conflict ||
              candidate.end_ms - candidate.start_ms > MAX_BORROWED_REPLY_MS) continue;
          const range = rangeAudio.get(candidateIndex);
          const bounds = rangeAudio.get(anchorIndex);
          const from = ownerFirst ? anchor.end_ms - BORROWED_OWNER_AUDIO_MS : anchor.start_ms;
          if (!range || range.start !== candidate.start_ms || range.end !== candidate.end_ms || !bounds ||
              from < bounds.start || from + BORROWED_OWNER_AUDIO_MS > bounds.end) continue;
          const core = range.pcm;
          const nearby = pcm.subarray(offset(from),offset(from + BORROWED_OWNER_AUDIO_MS));
          const coreActivity = speechFrames(core,sampleRate), anchorActivity = speechFrames(nearby,sampleRate);
          if (coreActivity.clipped || anchorActivity.clipped ||
              coreActivity.offsets.length * WINDOW_MS < MIN_BORROWED_REPLY_SPEECH_MS ||
              coreActivity.offsets.length * coreActivity.windowBytes < core.length * .75 ||
              anchorActivity.offsets.length * anchorActivity.windowBytes < nearby.length * .75) continue;
          const voice = await probeRange(candidateIndex,MIN_BORROWED_REPLY_SPEECH_MS,.75);
          if (!voice || remaining <= 0 || budget.aborted) continue;
          const known = matcher.knownIdentity(voice.embedding);
          if ((known && known.speaker !== "user") || !matcher.corroboratesOwnerContinuation(voice.embedding,anchor.embedding)) continue;
          remaining--;
          try {
            const joined = Buffer.concat(ownerFirst ? [nearby,core] : [core,nearby]);
            const embedding = normalize(await untilAborted(this.encoder.extract(joined,sampleRate,budget),budget));
            if (!embedding) failures = true;
            else if (!budget.aborted && matcher.matchesOwner(embedding)) {
              turns[candidateIndex] = {...candidate,speaker:"user",owner_continuation:true};
              continuationCount++;
            }
          } catch {
            failures = true;
          }
        }
      }
      if (remaining !== MAX_FRESH_TURN_PROBES) {
        const duration_ms = Date.now() - started;
        const outcome = budget.aborted ? "timeout" : failures ? "error" : "ok";
        observeStage("live_speaker_match",outcome,duration_ms);
        this.logger.debug({event:"live_speaker_match",outcome,reason:"fresh_turn",duration_ms,
          probes:MAX_FRESH_TURN_PROBES - remaining,continuation_count:continuationCount,
          ...(allowOwnerContextRecovery && {recovered_owner_count:recoveredOwnerCount}),...operationLogFields()});
      }
      return turns;
    }
    // Use contiguous windows of about one second and bound work for long packets.
    const windows = Math.max(1, Math.min(24, Math.floor(samples / sampleRate)));
    const parts = Array.from({ length: windows }, (_, i) => {
      const start = 2 * Math.floor(i * samples / windows);
      const end = 2 * Math.floor((i + 1) * samples / windows);
      const part = pcm.subarray(start, end);
      const activity = speechFrames(part, sampleRate);
      return { start, end, activity, speech: voicedSample(part, activity) };
    });
    const turns: SpeakerTurn[] = [];
    let stop!: () => void;
    const stopped = new Promise<undefined>((resolve) => { stop = () => resolve(undefined); });
    budget.addEventListener("abort", stop, { once: true });
    try {
      const extract = async (speech: Buffer) => {
        const raw = await Promise.race([this.encoder.extract(speech, sampleRate, budget), stopped]);
        return raw && !budget.aborted ? normalize(raw) : undefined;
      };
      for (let i = 0; i < parts.length && !budget.aborted; i++) {
        const part = parts[i];
        let end = part.end;
        let match: Omit<SpeakerTurn, "start_ms" | "end_ms"> = { speaker: "unknown" };
        if (part.speech) {
          const embedding = await extract(part.speech);
          if (embedding) match = matcher.match(embedding,"unconstrained",undefined,guestMatches === undefined);
        } else if (owner && parts[i + 1] && !parts[i + 1].speech) {
          const next = parts[i + 1];
          const probes = boundaryProbes(pcm, part, next);
          if (probes) {
            // These replace two rejected windows and cannot allocate or rename a guest.
            i++;
            end = next.end;
            const left = await extract(probes[0]);
            if (left && matcher.matchesOwner(left) && !budget.aborted) {
              const right = await extract(probes[1]);
              if (right && matcher.matchesOwner(right)
                  && left.reduce((total, value, n) => total + value * right[n], 0) >= OWNER_THRESHOLD) {
                match = { speaker: "user", embedding: left };
              }
            }
          }
        }
        appendSpeakerTurn(turns, { ...match, start_ms: Math.round(part.start * 500 / sampleRate),
          end_ms: Math.round(end * 500 / sampleRate) });
      }
    } catch {
      // Keep completed turns. The remaining audio is still available to STT.
    } finally {
      budget.removeEventListener("abort", stop);
    }
    const covered = turns.at(-1)?.end_ms ?? 0;
    if (covered < duration) appendSpeakerTurn(turns, { ...unknown, start_ms: covered });
    return turns;
  }

  async calibrateRecording(pcm: Buffer, rate: number, signal?: AbortSignal, onReference?: (clip: Buffer) => void): Promise<SpeakerCalibration> {
    const started = Date.now();
    let outcome: "ok" | "error" = "error";
    let reason = "invalid_duration";
    let windowCount = 0;
    try {
      const samples = pcm.length / 2;
      if (!supportedRate(rate) || !Number.isInteger(samples) || samples < rate || samples > MAX_ENROLLMENT_SECONDS * rate)
        throw new BadRequestException("Record between 1 and 60 seconds of speech.");
      // Evenly distributed, disjoint windows bound background inference and include both ends.
      const count = Math.min(8, Math.ceil(samples / (5 * rate)));
      const length = Math.min(5 * rate, Math.floor(samples / count));
      const profiles: SpeakerCalibration[] = [];
      const clips: {pcm:Buffer; coverage:number; embedding:number[]}[] = [];
      reason = "encoder_failed";
      for (let i = 0; i < count; i++) {
        const start = count === 1 ? 0 : Math.round(i * (samples - length) / (count - 1));
        const window = pcm.subarray(start * 2, (start + length) * 2);
        const activity = speechFrames(window,rate);
        if (!voicedSample(window,activity)) continue;
        const coverage = activity.offsets.length * activity.windowBytes / window.length;
        const part = await this.calibrate(window.toString("base64"), rate, signal);
        profiles.push(part);
        windowCount++;
        if (onReference && window.length >= 8*rate && coverage >= 0.8)
          clips.push({pcm:window,coverage,embedding:part.embedding});
      }
      reason = profiles.length ? "inconsistent_windows" : "insufficient_speech";
      const similarity = (a:number[], b:number[]) => a.reduce((sum,v,i)=>sum+v*b[i],0);
      let profile = consensus(profiles, Math.max(1, profiles.length));
      if (!profile && onReference && profiles.length >= 4) {
        // One inconclusive excerpt is tolerable. A clearly different voice vetoes enrollment.
        const majority = consensus(profiles, profiles.length-1);
        if (majority && profiles.every(part=>similarity(part.embedding,majority.embedding)>OTHER_THRESHOLD)) profile=majority;
      }
      if (!profile) throw new BadRequestException("Record one clearly audible speaker.");
      const accepted = profile;
      const best = clips.filter(clip=>similarity(clip.embedding,accepted.embedding)>=OWNER_THRESHOLD)
        .sort((left,right)=>right.coverage-left.coverage)[0];
      if (best) onReference?.(best.pcm);
      reason = best ? "profile_and_reference" : "profile_only";
      outcome = "ok";
      return profile;
    } finally {
      const duration_ms = Date.now() - started;
      observeStage("voice_calibration", outcome, duration_ms);
      this.logger.log({event:"voice_calibration", outcome, reason, window_count:windowCount, duration_ms, ...operationLogFields()});
    }
  }

  async calibrate(audio: string, sampleRate: number, signal?: AbortSignal): Promise<SpeakerCalibration> {
    if (!supportedRate(sampleRate)) throw new BadRequestException("sample_rate: 16000 or 24000");
    const pcm = Buffer.from(audio, "base64");
    const duration = pcm.length * 500 / sampleRate;
    if (duration < MIN_SAMPLE_MS || duration > MAX_CALIBRATION_MS) {
      throw new BadRequestException("Calibration requires a speech sample of 1–5 seconds.");
    }
    const speech = speechSample(pcm, sampleRate);
    if (!speech) throw new BadRequestException("Record your voice without long pauses or microphone clipping.");
    try {
      const timeout = AbortSignal.timeout(8000);
      const embedding = await this.encoder.extract(speech, sampleRate, signal ? AbortSignal.any([signal, timeout]) : timeout, "background");
      const normalized = normalize(embedding);
      if (!normalized) throw new Error("Invalid speaker embedding");
      return { model: this.encoder.modelId, embedding: normalized };
    } catch {
      throw new ServiceUnavailableException({
        code: "speaker_calibration_unavailable",
        message: "Calibration is temporarily unavailable. Try again later.",
      });
    }
  }

  async identify(audio: string, sampleRate: number, profile: unknown, signal?: AbortSignal): Promise<SpeakerLabel> {
    if (!supportedRate(sampleRate) || !validProfile(profile, this.encoder.modelId)) return "unknown";
    const timeout = AbortSignal.timeout(INFERENCE_BUDGET_MS);
    const budget = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const pcm = Buffer.from(audio, "base64");
      const samples = representativeSamples(pcm, sampleRate);
      const labels: SpeakerLabel[] = [];
      for (const sample of samples) {
        const speech = speechSample(sample, sampleRate);
        if (!speech) return "unknown";
        const embedding = normalize(await this.encoder.extract(speech, sampleRate, budget));
        if (!embedding || embedding.length !== profile.embedding.length || budget.aborted) return "unknown";
        const score = embedding.reduce((sum, value, index) => sum + value * profile.embedding[index], 0);
        labels.push(score >= OWNER_THRESHOLD ? "user" : score <= OTHER_THRESHOLD ? "other" : "unknown");
      }
      const first = labels[0];
      return first && labels.every((label) => label === first) ? first : "unknown";
    } catch {
      return "unknown";
    }
  }
}

function validProfile(profile: unknown, model: string): profile is SpeakerCalibration {
  if (typeof profile !== "object" || !profile) return false;
  const candidate = profile as Partial<SpeakerCalibration>;
  return candidate.model === model && Array.isArray(candidate.embedding) && candidate.embedding.length > 0
    && candidate.embedding.length <= 1024 && candidate.embedding.every(Number.isFinite)
    && Math.abs(Math.hypot(...candidate.embedding) - 1) < 0.001;
}

function supportedRate(sampleRate: number) {
  return sampleRate === 16_000 || sampleRate === 24_000;
}

function normalize(values: Float32Array): number[] | undefined {
  if (!values.length || values.length > 1024) return;
  const norm = Math.hypot(...values);
  if (!Number.isFinite(norm) || norm < 1e-8) return;
  return Array.from(values, (value) => value / norm);
}

function representativeSamples(pcm: Buffer, sampleRate: number): Buffer[] {
  const bytesPerSecond = sampleRate * 2;
  if (pcm.length <= 3 * bytesPerSecond) return [pcm];
  const count = pcm.length <= 6 * bytesPerSecond ? 2 : 3;
  const length = 2 * Math.min(sampleRate * 2, Math.floor(pcm.length / (2 * count)));
  return Array.from({ length: count }, (_, index) => {
    const start = 2 * Math.round((pcm.length - length) * index / (2 * (count - 1)));
    return pcm.subarray(start, start + length);
  });
}

type Activity = { offsets: number[]; windowBytes: number; clipped: number };
type AudioPart = { start: number; activity: Activity };

function speechFrames(pcm: Buffer, sampleRate: number): Activity {
  const windowBytes = sampleRate * WINDOW_MS / 500;
  const offsets: number[] = [];
  let clipped = 0;

  for (let offset = 0; offset + windowBytes <= pcm.length; offset += windowBytes) {
    let sum = 0;
    let sumSquares = 0;
    for (let i = offset; i < offset + windowBytes; i += 2) {
      const sample = pcm.readInt16LE(i);
      sum += sample;
      sumSquares += sample * sample;
      if (Math.abs(sample) >= 32760) clipped++;
    }
    const samples = windowBytes / 2;
    if (sumSquares / samples - (sum / samples) ** 2 < SILENCE_MEAN_SQUARE) continue;
    offsets.push(offset);
  }

  return { offsets, windowBytes, clipped };
}

function voicedSample(pcm: Buffer, { offsets, windowBytes, clipped }: Activity): Buffer | undefined {
  if (offsets.length * WINDOW_MS < MIN_SPEECH_MS || clipped > pcm.length / 2 * MAX_CLIPPED_FRACTION) return;
  return pcm.subarray(offsets[0], offsets[offsets.length - 1] + windowBytes);
}

// Only level provider-detected words for local matching. Keep quiet noise and
// clipped input unchanged so they still pass through the usual rejection gates.
function levelDiarizedSpeech(pcm: Buffer) {
  let peak = 0;
  for (let i = 0; i < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)));
  if (peak < 256 || peak >= 25000) return pcm;
  const gain = Math.min(4, 25000 / peak);
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(Math.round(pcm.readInt16LE(i) * gain), i);
  return pcm;
}

function speechSample(pcm: Buffer, sampleRate: number): Buffer | undefined {
  return voicedSample(pcm, speechFrames(pcm, sampleRate));
}

function boundaryProbes(pcm: Buffer, left: AudioPart, right: AudioPart): [Buffer, Buffer] | undefined {
  // Complete each side with 140 ms of context across the boundary. At least 660 ms
  // come from its own side, so neither probe falls below the 800 ms speech minimum.
  // A pause longer than 80 ms inside the speech could separate different speakers.
  if ([left, right].some(p => p.activity.clipped || p.activity.offsets.length * WINDOW_MS < MIN_SPEECH_MS - BOUNDARY_CONTEXT_MS)) return;
  const { windowBytes } = left.activity;
  const offsets = [...left.activity.offsets.map(n => n + left.start), ...right.activity.offsets.map(n => n + right.start)];
  const maxStep = windowBytes * (1 + MAX_BOUNDARY_PAUSE_MS / WINDOW_MS);
  if (offsets.some((offset, i) => i > 0 && offset - offsets[i - 1] > maxStep)) return;
  const split = left.activity.offsets.length;
  const contextFrames = BOUNDARY_CONTEXT_MS / WINDOW_MS;
  return [pcm.subarray(offsets[0], offsets[split + contextFrames - 1] + windowBytes),
    pcm.subarray(offsets[split - contextFrames], offsets[offsets.length - 1] + windowBytes)];
}
