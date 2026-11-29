import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from "@nestjs/common";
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
    ranges?: SpeakerTurn[], ownerLabels?: ReadonlySet<number>, recentOwner?: number[], guestMatches?: GuestMatch): Promise<SpeakerTurn[]> {
    const pcm = Buffer.from(audio, "base64");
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
      const offset = (ms: number) => Math.round(ms * sampleRate / 1000) * 2;
      // Exclude overlaps and bound each voice sample to five seconds of audio.
      let covered = 0;
      for (const [index, range] of ranges.entries()) {
        const label = range.packet_speaker!;
        const start = Math.max(range.start_ms, covered);
        const end = Math.min(range.end_ms, ranges[index + 1]?.start_ms ?? duration);
        covered = Math.max(covered, range.end_ms);
        if (end <= start) continue;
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
        const corroborated = guest && guest.tag === undefined && speechFrames(leveled,sampleRate).offsets.length >= 10;
        const speech = corroborated
          ? speechSample(Buffer.concat([guest.pcm, leveled]),sampleRate)
          : speechSample(leveled,sampleRate);
        try {
          if (budget.aborted) { outcome = "timeout"; reason = "deadline"; break; }
          if (!speech) continue;
          const embedding = normalize(await this.encoder.extract(speech, sampleRate, budget));
          if (budget.aborted) { outcome = "timeout"; reason = "deadline"; break; }
          if (!embedding) { outcome = "error"; reason = "invalid_embedding"; continue; }
          const evidence = ownerLabels?.has(label) ? "wearer_range" :
            corroborated && speech.length >= sampleRate*3 ? "repeated_voice" :
            ownerLabels && speech.length >= sampleRate*4 ? "separate_voice" : "unconstrained";
          // When reference matching is active, one poor rendition of an existing
          // guest must not allocate another number. A second packet can confirm it.
          const allowNewGuest = guestMatches === undefined || (!seenGuests.size && ownerLabels !== undefined) || evidence === "repeated_voice";
          const identity = matcher.match(embedding,evidence,guest?.tag,allowNewGuest);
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
      return ranges.map(range => ({...range, ...identities.get(range.packet_speaker!)}));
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
