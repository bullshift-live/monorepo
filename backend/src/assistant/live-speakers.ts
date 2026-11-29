import { collectGuestReferences, type GuestMatch, type GuestReference } from "./guest-references";
import { cleanTranscript } from "../transcription/clean-transcript";
import { observeStage, type StageOutcome } from "../common/metrics";
import { untilAborted } from "../common/deadline";
import { Logger } from "@nestjs/common";
import { operationLogFields } from "../common/operation-context";
import { NoSpeechRecognizedError, TranscriptionUnavailableError } from "../llm/openrouter.service";
import type { SqlExecutor } from "../database/database.service";
import type { SpeakerAttributionService, SpeakerCalibration, SpeakerLabel, SpeakerTurn } from "./speaker-calibration";
import { wavFromPcm } from "./packet";
import type { SessionGuest } from "./speaker-segments";

export type SpokenSegment = Omit<SpeakerTurn, "embedding" | "wearer_reference" | "continues_previous" | "owner_continuation" | "context_conflict"> & { transcript: string };
export type ScribeVoiceAnchor = Pick<SpeakerTurn, "start_ms" | "end_ms" | "speaker">;
export type SpokenPacket = { transcript: string; speaker: SpeakerLabel; segments?: SpokenSegment[] };
type SavedVector = { index: number; wearer_reference?:boolean; candidate?:string; guest_tag?: number; embedding: number[] };
type EnrolledProfile = SpeakerCalibration & { enrollment?: { session_id: string; guest_tag?: number } };

function readSpeakerReferences(db: SqlExecutor, sessionId: string, modelId: string) {
  return Promise.all([
    db.query<{ profile: unknown }>(`SELECT u.speaker_profiles -> $2::text AS profile
      FROM assistant_sessions s JOIN app_users u ON u.id=s.user_id WHERE s.id=$1::uuid`, [sessionId, modelId]),
    db.query<{ id: string; name: string; profile: EnrolledProfile | null }>(`SELECT p.id,p.name,p.speaker_profiles -> $2::text AS profile
      FROM assistant_sessions s JOIN meetings m ON m.id=s.meeting_id AND m.user_id=s.user_id
      JOIN people p ON p.user_id=m.user_id AND (p.id=m.person_id OR EXISTS
       (SELECT 1 FROM meeting_participants mp WHERE mp.meeting_id=m.id AND mp.person_id=p.id))
      WHERE s.id=$1::uuid`, [sessionId, modelId]),
    db.query<{ tag: number; source_tag: number; embedding: number[]; person_id: string | null; captured_at: Date; latest_embedding: number[] | null; last_before_enrollment: number[] | null }>(`
      WITH RECURSIVE first_sample AS (
        SELECT DISTINCT ON (tag) (v.sample->>'guest_tag')::int AS tag, v.sample->'embedding' AS embedding,t.created_at AS captured_at,
          first_value(v.sample->'embedding') OVER (PARTITION BY (v.sample->>'guest_tag')::int
            ORDER BY t.created_at DESC,t.request_id DESC,v.position DESC) AS latest_embedding
        FROM assistant_turn_embeddings t
        CROSS JOIN LATERAL jsonb_array_elements(t.embedding) WITH ORDINALITY AS v(sample, position)
        WHERE t.session_id=$1::uuid AND t.model=$2 AND v.sample ? 'guest_tag'
        ORDER BY tag,t.created_at,t.request_id,v.position
      ), prior_sample AS (
        SELECT DISTINCT ON (tag) (v.sample->>'guest_tag')::int AS tag, v.sample->'embedding' AS embedding
        FROM assistant_turn_embeddings t JOIN assistant_sessions a ON a.id=t.session_id
        CROSS JOIN LATERAL jsonb_array_elements(t.embedding) WITH ORDINALITY AS v(sample,position)
        WHERE t.session_id=$1::uuid AND t.model=$2 AND v.sample ? 'guest_tag'
          AND t.created_at < (a.speaker_calibration->>'enrolled_at')::timestamptz
        ORDER BY tag,t.created_at DESC,t.request_id DESC,v.position DESC
      ), guest_alias AS (
        SELECT DISTINCT ON (old_tag) (payload->>'guest_tag')::int AS old_tag,
          (payload->>'canonical_guest_tag')::int AS new_tag
        FROM assistant_events WHERE session_id=$1::uuid AND payload->>'type'='speaker.guest_merged'
        ORDER BY old_tag,id DESC
      ), guest_chain(source_tag,tag) AS (
        SELECT tag,tag FROM first_sample
        UNION ALL
        SELECT c.source_tag,a.new_tag FROM guest_chain c JOIN guest_alias a ON a.old_tag=c.tag
        WHERE a.new_tag>0 AND a.new_tag<c.tag
      ), canonical AS (
        SELECT source_tag,min(tag) AS tag FROM guest_chain GROUP BY source_tag
      ), latest_label AS (
        SELECT DISTINCT ON (tag) (e.payload->>'guest_tag')::int AS tag, e.payload->>'person_id' AS person_id
        FROM assistant_events e
        WHERE e.session_id=$1::uuid AND e.payload->>'type'='speaker.labeled' AND e.payload ? 'guest_tag'
        ORDER BY tag,e.id DESC
      )
      SELECT c.tag,c.source_tag,s.embedding,s.latest_embedding,s.captured_at,l.person_id,p.embedding AS last_before_enrollment
      FROM first_sample s JOIN canonical c ON c.source_tag=s.tag
      LEFT JOIN prior_sample p ON p.tag=s.tag LEFT JOIN latest_label l ON l.tag=c.tag`, [sessionId, modelId]),
  ]);
}

function readOwnerAnchors(db: SqlExecutor, sessionId: string, modelId: string) {
  return untilAborted(db.query<{ embedding: number[] }>(`
      WITH current_session AS (
        SELECT s.id,s.user_id,s.speaker_calibration,u.speaker_profiles->$2::text AS account_profile
        FROM assistant_sessions s JOIN app_users u ON u.id=s.user_id WHERE s.id=$1::uuid
      ), eligible_sessions AS (
        SELECT id,0 AS priority FROM current_session
        UNION ALL
        SELECT prior.id,1 FROM current_session c CROSS JOIN LATERAL (
          SELECT s.id FROM assistant_sessions s
          WHERE s.user_id=c.user_id AND s.id<>c.id AND s.meeting_id IS NOT NULL
            AND s.speaker_calibration->'model'=c.account_profile->'model'
            AND s.speaker_calibration->'embedding'=c.account_profile->'embedding'
            AND (NULLIF(c.speaker_calibration,'null'::jsonb) IS NULL OR (
              c.speaker_calibration->'model'=c.account_profile->'model'
              AND c.speaker_calibration->'embedding'=c.account_profile->'embedding'))
          ORDER BY s.created_at DESC LIMIT 4
        ) prior
      ), recent AS (
        SELECT s.id AS session_id,s.priority,t.request_id,t.embedding,t.created_at
        FROM eligible_sessions s CROSS JOIN LATERAL (
          SELECT t.request_id,t.embedding,t.created_at FROM assistant_turn_embeddings t
          WHERE t.session_id=s.id AND t.model=$2 ORDER BY t.created_at DESC LIMIT 48
        ) t
      )
      SELECT embedding FROM (
        SELECT DISTINCT ON (t.session_id,t.request_id) v.sample->'embedding' AS embedding,t.created_at,t.priority
        FROM recent t
        JOIN LATERAL (
          SELECT payload FROM assistant_events
          WHERE session_id=t.session_id AND payload->>'request_id'=t.request_id AND payload->>'type'='transcript.final'
          ORDER BY id DESC LIMIT 1
        ) e ON true
        CROSS JOIN LATERAL jsonb_array_elements(t.embedding) v(sample)
        CROSS JOIN LATERAL (SELECT e.payload->'segments'->((v.sample->>'index')::int) AS segment) s
        WHERE s.segment->>'speaker'='user'
          AND (s.segment->>'end_ms')::int-(s.segment->>'start_ms')::int >= 1200
        ORDER BY t.session_id,t.request_id,(s.segment->>'end_ms')::int-(s.segment->>'start_ms')::int DESC
      ) samples ORDER BY priority,created_at DESC LIMIT 12`, [sessionId, modelId]), AbortSignal.timeout(600)).catch(() => undefined);
}

type OwnerRecognitionOptions = {
  useOwnerAnchors?: boolean;
  allowOwnerContextRecovery?: boolean;
  onOwnerProfile?: (profile: unknown) => void;
};

export async function recognizeMeetingSpeakers(db: SqlExecutor, encoder: SpeakerAttributionService,
  sessionId: string, audio: string, rate: number, calibration: unknown, signal: AbortSignal, ranges?: SpeakerTurn[], ownerLabels?: ReadonlySet<number>, guestMatches?: GuestMatch, options?: OwnerRecognitionOptions) {
  if (signal.aborted) return [];
  const budget = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
  const modelId = encoder.modelId;
  let cancelRead!: () => void;
  const cancelled = new Promise<null>(resolve => { cancelRead = () => resolve(null); });
  budget.addEventListener("abort", cancelRead, { once: true });
  try {
    const data = await Promise.race([Promise.all([readSpeakerReferences(db, sessionId, modelId),
      ownerLabels ? db.query<{ embedding:number[] }>(`
        SELECT v->'embedding' AS embedding FROM assistant_turn_embeddings t
        CROSS JOIN LATERAL jsonb_array_elements(t.embedding) v
        WHERE t.session_id=$1::uuid AND t.model=$2 AND v->>'wearer_reference'='true'
        ORDER BY t.created_at DESC, t.request_id DESC LIMIT 1`, [sessionId,modelId]) : undefined,
      options?.useOwnerAnchors ? readOwnerAnchors(db, sessionId, modelId) : undefined]), cancelled]);
    if (!data || budget.aborted) return [];
    const [[owner, candidates, guests], recent, anchors] = data;
    const people = new Map(candidates.rows.map(p => [p.id, p]));
    const sessionGuests: SessionGuest[] = [];
    const enrolledAt = calibration && typeof calibration === "object" && "enrolled_at" in calibration && typeof calibration.enrolled_at === "string"
      ? Date.parse(calibration.enrolled_at) : NaN;
    for (const { tag, source_tag, embedding, person_id, captured_at, last_before_enrollment, latest_embedding } of guests.rows) {
      const person = person_id ? people.get(person_id) : undefined;
      sessionGuests.push({ tag, sourceTag:source_tag, embedding, person, latestEmbedding:latest_embedding ?? undefined, priorEmbedding: !person_id && Number(captured_at) < enrolledAt ? last_before_enrollment ?? embedding : undefined });
      // A sample enrolled by labeling a later turn can differ from the first guest sample.
      // Within this session both references identify the same editable group.
      const profile = person?.profile;
      if (profile?.model === modelId && profile.enrollment?.session_id === sessionId &&
        profile.enrollment.guest_tag === tag && Array.isArray(profile.embedding)) {
        sessionGuests.push({ tag, embedding: profile.embedding, person });
      }
    }
    const sessionProfile = calibration && typeof calibration === "object" && "model" in calibration && calibration.model === modelId;
    const profile = sessionProfile ? calibration : owner.rows[0]?.profile;
    options?.onOwnerProfile?.(profile);
    return await encoder.analyzeTurns(audio, rate, profile, candidates.rows, sessionGuests, budget, ranges,
      ownerLabels, recent?.rows[0]?.embedding, guestMatches,
      options?.useOwnerAnchors ? anchors?.rows.map(row => row.embedding) ?? [] : undefined,
      options?.allowOwnerContextRecovery);
  } finally {
    budget.removeEventListener("abort", cancelRead);
  }
}

export function summarizeSegments(segments: SpokenSegment[]): SpokenPacket {
  return { transcript: segments.map(s => s.transcript).join(" "), speaker: segments.length === 1 ? segments[0].speaker : "unknown", segments };
}

export async function transcribePacket(audio: string, rate: number, analysis: Promise<SpeakerTurn[]>,
  transcribe: (wav: Buffer, signal: AbortSignal) => Promise<string>, signal: AbortSignal) {
  const pcm = Buffer.from(audio, "base64");
  const duration = Math.round(pcm.length * 500 / rate);
  const full = () => transcribe(wavFromPcm(audio, rate), signal);
  const plain = (text: string, turn?: SpeakerTurn) => {
    if (!text.trim()) throw new NoSpeechRecognizedError("Speech not recognized");
    return attach([turn ?? { start_ms: 0, end_ms: duration, speaker: "unknown" }], [text.trim()]);
  };
  // The analyzer uses whole-second windows. A short packet can never split.
  if (pcm.length < 4 * rate) {
    const [text, turns] = await Promise.all([full(), analysis]);
    return plain(text, turns[0]);
  }
  const turns = await analysis;
  if (turns.length <= 1) return plain(await full(), turns[0]);
  const sampleOffset = (ms: number) => Math.round(ms * rate / 1000) * 2;
  const fragments = turns.map((turn, index) => ({
    turn,
    pcm: pcm.subarray(sampleOffset(turn.start_ms), index === turns.length - 1 ? pcm.length : sampleOffset(turn.end_ms)),
  })).filter(({ turn, pcm }, index) => {
    if (turn.speaker !== "unknown") return true;
    // Millisecond timestamps can assign half a millisecond of a neighboring turn to a silent one.
    const roundingBytes = Math.ceil(rate / 2000) * 2;
    const start = index === 0 ? 0 : roundingBytes;
    const end = index === turns.length - 1 ? pcm.length : pcm.length - roundingBytes;
    return end <= start || !pcm.subarray(start, end).every(byte => byte === 0);
  });
  // Digital silence does not need STT and does not consume the segment limit.
  if (!fragments.length || fragments.length > 8) return plain(await full());
  const budget = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  try {
    const texts: string[] = [];
    const spokenTurns: SpeakerTurn[] = [];
    for (const fragment of fragments) {
      budget.throwIfAborted();
      const wav = wavFromPcm(fragment.pcm.toString("base64"), rate);
      let text: string;
      try { text = (await transcribe(wav, budget)).trim(); }
      catch (error) { if (error instanceof NoSpeechRecognizedError) continue; throw error; }
      if (!text) continue;
      spokenTurns.push(fragment.turn);
      texts.push(text);
    }
    if (texts.length) return attach(spokenTurns, texts);
    // Short diarization slices may be unintelligible separately. Retry the original
    // utterance once, without assigning a multi-speaker transcript to one person.
    if (fragments.length === 1) throw new NoSpeechRecognizedError("Speech not recognized");
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof TranscriptionUnavailableError || error instanceof NoSpeechRecognizedError) throw error;
  }
  return plain(await full());
}

function attach(turns: SpeakerTurn[], texts: string[]) {
  const vectors: SavedVector[] = [];
  const segments = turns.map(({ embedding, wearer_reference, continues_previous: _continuesPrevious,
    owner_continuation: _ownerContinuation, context_conflict: _contextConflict, ...segment }, index) => {
    if (embedding) vectors.push({ index, guest_tag: segment.guest_tag, ...(wearer_reference && {wearer_reference}), embedding });
    return { ...segment, transcript: texts[index] };
  });
  return { ...summarizeSegments(segments), segments, vectors };
}

// A 32-count peak-to-peak range is about -66 dBFS. Ignore only PCM very close
// to a constant signal (including a microphone's DC offset); quiet words still pass.
function hasAudioSignal(pcm: Buffer) {
  let min = 32767, max = -32768;
  for (let i = 0; i < pcm.length; i += 2) {
    const sample = pcm.readInt16LE(i);
    min = Math.min(min, sample);
    max = Math.max(max, sample);
    if (max - min > 32) return true;
  }
  return false;
}

const lexical = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
export type TimedWord = { word: string; start: number; end: number; speaker: number };

// The batch provider uses its own speaker IDs. Match them inside this request only.
export function refineShortScribeSpeakers(segments: readonly SpokenSegment[], words: unknown, text: string,
  seamMs: number, currentMs: number, anchor: ScribeVoiceAnchor, blocked: ReadonlySet<number | undefined> = new Set()) {
  if (!Array.isArray(words)) return [];
  const spoken = words.filter(word => word?.type !== "audio_event" &&
    typeof word?.word === "string" && lexical(cleanTranscript(word.word)));
  if (!spoken.length || lexical(cleanTranscript(text)) !== lexical(cleanTranscript(spoken.map(word=>word.word).join(" "))) ||
      spoken.some((word,index)=>!Number.isFinite(word.start) || !Number.isFinite(word.end) ||
        word.start < (spoken[index-1]?.start ?? 0) || word.end <= word.start ||
        word.end * 1000 > seamMs + currentMs + 100)) return [];

  const overlap = (segment: ScribeVoiceAnchor, word: {start:number;end:number}) =>
    Math.max(0,Math.min(segment.end_ms,word.end*1000)-Math.max(segment.start_ms,word.start*1000));
  const speakerId = (word: {speaker?:number}) => Number.isSafeInteger(word.speaker) && word.speaker! >= 0
    ? word.speaker : undefined;
  const coverage = new Map<number | undefined,number>();
  const current: Array<{word:string;start:number;end:number;speaker?:number}> = [];
  let coveredUntil=anchor.start_ms;
  for (const word of spoken) {
    if (word.start*1000 < seamMs && word.end*1000 > seamMs) return [];
    if (word.start*1000 >= seamMs) {
      current.push({...word,start:Math.max(0,word.start-seamMs/1000),end:word.end-seamMs/1000});
      continue;
    }
    const start=Math.max(coveredUntil,word.start*1000);
    const end=Math.min(anchor.end_ms,word.end*1000,seamMs);
    if (end <= start) continue;
    coveredUntil=end;
    const id=speakerId(word);
    coverage.set(id,(coverage.get(id) ?? 0)+end-start);
  }
  const anchorMs=[...coverage.values()].reduce((sum,value)=>sum+value,0);
  const owner=[...coverage].find(([label,ms])=>label!==undefined && ms>=800 && anchorMs-ms<200)?.[0];
  if (owner===undefined) return [];

  const inSegment = (segment: SpokenSegment, word: {start:number;end:number}, margin = 0) => {
    const midpoint=(word.start+word.end)*500;
    return midpoint>=segment.start_ms-margin && midpoint<=segment.end_ms+margin;
  };
  if (segments.some(segment => (segment.speaker === "other" || segment.person_id || segment.guest_tag!==undefined ||
      blocked.has(segment.packet_speaker)) && current.some(word => speakerId(word)===owner && inSegment(segment,word) &&
        overlap(segment,word)>0))) return [];
  return segments.flatMap((segment,index)=>{
    if (segment.speaker!=="unknown" || segment.person_id || segment.guest_tag!==undefined) return [];
    const reply=current.filter(word=>inSegment(segment,word,100) && overlap(segment,word)>0);
    if (!reply.length || lexical(reply.map(word=>word.word).join(" "))!==lexical(segment.transcript)) return [];
    return reply.every(word=>speakerId(word)===owner && overlap(segment,word)>=(word.end-word.start)*500) ? [index] : [];
  });
}

export function confirmsShortOwner(segment: SpokenSegment, words: readonly TimedWord[], owner: number) {
  if (segment.speaker !== "unknown" || segment.guest_tag !== undefined || segment.person_id ||
      segment.end_ms <= segment.start_ms || segment.end_ms - segment.start_ms >= 800 || !words.length || words.some(w => w.speaker !== owner)) return false;
  const overlap = Math.min(segment.end_ms, words[words.length-1].end * 1000) - Math.max(segment.start_ms, words[0].start * 1000);
  return overlap >= (segment.end_ms - segment.start_ms) * 0.6 &&
    lexical(words.map(w=>w.word).join(" ")) === lexical(segment.transcript);
}

function splitReference(words: unknown, transcript: string, sampleEnd: number, boundary: number, end: number, history: Array<[number, number]>) {
  if (!Array.isArray(words) || !words.length) return;
  const anchor = new Set<number>();
  const previousWords: TimedWord[][] = history.map(() => []);
  const live: TimedWord[] = [];
  let previous = 0;
  let covered = 0;
  for (const w of words) {
    if (typeof w?.word !== "string" || !w.word.trim() || !Number.isSafeInteger(w.speaker) || w.speaker < 0 ||
      !Number.isFinite(w.start) || !Number.isFinite(w.end) || w.start < previous || w.end < w.start || w.end > end + 0.001) return;
    previous = w.start;
    const index = history.findIndex(([start,stop]) => w.start >= start - 0.04 && w.end <= stop + 0.04);
    if (w.end <= sampleEnd) {
      anchor.add(w.speaker);
      covered += w.end - w.start;
    } else if (index !== -1) {
      const [offset] = history[index];
      previousWords[index].push({...w,start:w.start-offset,end:w.end-offset});
    } else if (w.start >= boundary - 0.04 && w.end > boundary) {
      // Scribe quantizes word times. The 500 ms separator keeps this tolerance outside prior speech.
      live.push({...w,start:Math.max(0,w.start-boundary),end:w.end-boundary});
    } else return; // A word in the separator or across the cut cannot be safely assigned.
  }
  if (!live.length || lexical(words.map(w=>w.word).join(" ")) !== lexical(transcript)) return;
  const text = cleanTranscript(live.map(w=>w.word.trim()).join(" "));
  if (!text || lexical(text) !== lexical(live.map(w=>w.word).join(" "))) return;
  return { words:live, text, previousWords, owner:anchor.size===1 && covered>=1 ? [...anchor][0] : undefined };
}

// Scribe speaker numbers are local to one provider request. Only local voiceprints
// can establish a session guest or a person across packets.
export async function transcribeScribePacket(audio: string, rate: number, signal: AbortSignal,
  transcribe: (wav: Buffer, signal: AbortSignal, onWords: (words: unknown) => void) => Promise<string>,
  analyze: (ranges?: SpeakerTurn[], ownerLabels?: ReadonlySet<number>, guestMatches?: GuestMatch) => Promise<SpeakerTurn[]>, reference?: Buffer, history: readonly Buffer[] = [],
  checkHistory?: (words: TimedWord[][], owner: number) => void,
  guests: readonly GuestReference[] = [], onGuests?: (next: GuestReference[])=>void) {
  const pcm = Buffer.from(audio, "base64");
  if (!hasAudioSignal(pcm)) throw new NoSpeechRecognizedError("Speech not recognized");
  const duration = Math.round(pcm.length * 500 / rate);
  let words: unknown;
  let text: string | undefined;
  let anchoredOwner: number | undefined;
  let usedReference = false;
  let ownerInHistory = false;
  let previousWords: TimedWord[][] = [];
  const guestLabels = new Map<number, GuestReference>();
  if (reference) {
    const started = Date.now();
    let outcome: StageOutcome = "error";
    try {
      const silence = Buffer.alloc(rate); // 500 ms PCM16 between excerpts.
      const parts = [reference, silence];
      const historyIntervals: Array<[number, number]> = [];
      let bytes = reference.length + silence.length;
      for (const clip of [...guests.map(g=>g.pcm), ...history]) {
        historyIntervals.push([bytes / (2 * rate), (bytes + clip.length) / (2 * rate)]);
        parts.push(clip, silence);
        bytes += clip.length + silence.length;
      }
      const prefix = Buffer.concat(parts);
      const combined = await transcribe(wavFromPcm(Buffer.concat([prefix,pcm]),rate),signal,value=>{words=value;});
      const split = splitReference(words, combined, reference.length/(2*rate),prefix.length/(2*rate),(prefix.length+pcm.length)/(2*rate),historyIntervals);
      if (split) {
        text = split.text;
        words = split.words;
        anchoredOwner = split.owner;
        previousWords = split.previousWords.slice(guests.length);
        const observed = new Map<number, GuestReference[]>();
        for (const [i, guest] of guests.entries()) {
          const sample = split.previousWords[i];
          const labels = new Set(sample.map(w=>w.speaker));
          const label = sample[0]?.speaker;
          if (labels.size !== 1 || label === anchoredOwner || sample.reduce((ms,w)=>ms+Math.round((w.end-w.start)*1000),0) < 200) continue;
          observed.set(label,[...(observed.get(label) ?? []),guest]);
        }
        if (anchoredOwner !== undefined) {
          for (const [label, refs] of observed) if (refs.length === 1) guestLabels.set(label,refs[0]);
        }
        ownerInHistory = split.owner !== undefined && previousWords.some(words=>words.some(w=>w.speaker===split.owner));
        usedReference = true;
        outcome = anchoredOwner === undefined ? "skipped" : "ok";
      } else outcome = "retry";
    } catch (error) {
      if (signal.aborted || !(error instanceof NoSpeechRecognizedError)) throw error;
      outcome = "retry";
    } finally {
      const duration_ms = Date.now()-started;
      observeStage("scribe_reference",outcome,duration_ms);
      Logger.debug({event:"scribe_reference",outcome,duration_ms,history_clips:history.length,guest_samples:guests.length,matched_guest_labels:guestLabels.size,...operationLogFields()},"LiveSpeakers");
    }
  }
  if (text === undefined) {
    signal.throwIfAborted();
    words = undefined;
    text = await transcribe(wavFromPcm(pcm,rate),signal,value=>{words=value;});
  }
  const transcript = text;
  const fallback = async () => {
    const local = await analyze(undefined,undefined,reference ? guestLabels : undefined);
    return attach(local.length === 1 ? local : [{start_ms: 0, end_ms: duration, speaker: "unknown"}], [transcript]);
  };
  if (!Array.isArray(words) || !words.length) return fallback();
  const ranges: SpeakerTurn[] = [];
  const texts: string[] = [];
  for (const word of words) {
    if (typeof word?.word !== "string" || !word.word.trim()) continue;
    const label = Number.isSafeInteger(word.speaker) && word.speaker >= 0 ? Number(word.speaker) : undefined;
    if ((usedReference && label === undefined) || !Number.isFinite(word.start) || !Number.isFinite(word.end)) return fallback();
    const start = Math.round(word.start * 1000), end = Math.min(duration, Math.round(word.end * 1000));
    // Scribe can assign identical timestamps to a short word at a speaker boundary.
    if (start < 0 || end < start || start < (ranges.at(-1)?.start_ms ?? 0)) return fallback();
    const previous = ranges.at(-1);
    if (previous && previous.packet_speaker === label && start - previous.end_ms <= 500) {
      previous.end_ms = Math.max(previous.end_ms, end);
      texts[texts.length - 1] += " " + word.word.trim();
    } else {
      ranges.push({start_ms:start,end_ms:end,speaker:"unknown", ...(label !== undefined && {packet_speaker:label})});
      texts.push(word.word.trim());
    }
  }
  // Keep the full transcript when the provider omits words or supplies incomplete timing.
  if (!ranges.some(range => range.packet_speaker !== undefined) || lexical(texts.join(" ")) !== lexical(text)) return fallback();
  for (let i = texts.length - 1; i >= 0; i--) {
    texts[i] = cleanTranscript(texts[i]);
    if (!texts[i]) {
      texts.splice(i, 1);
      ranges.splice(i, 1);
    }
  }
  if (!texts.length) throw new NoSpeechRecognizedError("Speech not recognized");
  for (let i = 1; i < ranges.length; i++) {
    const pause = ranges[i].start_ms - ranges[i-1].end_ms;
    if (pause >= 0 && pause <= 650 && ranges[i].packet_speaker !== undefined && ranges[i].packet_speaker === ranges[i-1].packet_speaker &&
        /[,;:—–-]\s*$/u.test(texts[i-1]) && /^\p{Ll}/u.test(texts[i])) ranges[i].continues_previous = true;
  }
  // Scribe occasionally merges two guests under one label. Verify sufficiently
  // long, separate turns independently instead of averaging the two voices.
  const seen = new Set<number>();
  let nextLabel = ranges.reduce((max,r)=>Math.max(max,r.packet_speaker!),0);
  const probes = usedReference ? ranges.map(r => {
    if (r.end_ms-r.start_ms < 800) return r;
    if (seen.has(r.packet_speaker!)) return {...r,packet_speaker:++nextLabel};
    seen.add(r.packet_speaker!);
    return r;
  }) : ranges;
  const ownerLabels = new Set(probes.flatMap((probe,i)=>
    anchoredOwner !== undefined && ranges[i].packet_speaker===anchoredOwner ? [probe.packet_speaker!] : []));
  const guestProbes = new Map<number,GuestReference>();
  for (const [i, probe] of probes.entries()) {
    const guest=guestLabels.get(ranges[i].packet_speaker!);
    if (guest) guestProbes.set(probe.packet_speaker!,guest);
  }
  const matches = await analyze(probes,anchoredOwner === undefined ? undefined : ownerLabels,reference ? guestProbes : undefined);
  const identified = matches.length === ranges.length
    ? matches.map((m,i)=>({...m,packet_speaker:ranges[i].packet_speaker})) : [];
  const local = identified.length === ranges.length ? identified : ranges;
  const conflict = local.some(t=>t.packet_speaker===anchoredOwner && (t.person_id || t.speaker==="other"));
  const anchorInConversation = anchoredOwner !== undefined && local.some(t=>t.packet_speaker===anchoredOwner);
  const turns = local.map(turn => {
    if (!usedReference) return turn;
    if (turn.speaker === "user" && (!anchorInConversation || (!conflict && turn.packet_speaker === anchoredOwner))) return turn;
    // Conflicting identity evidence must not update a contact or guest profile.
    if (turn.packet_speaker===anchoredOwner || turn.speaker==="user") {
      const {start_ms,end_ms,packet_speaker} = turn;
      const speaker = !conflict && anchoredOwner!==undefined && packet_speaker===anchoredOwner ? "user" : "unknown";
      return {start_ms,end_ms,packet_speaker,speaker} as SpeakerTurn;
    }
    return turn;
  });
  const owners = new Set(turns.filter(turn => turn.speaker === "user").map(turn => turn.packet_speaker));
  if (ownerInHistory && anchoredOwner !== undefined && owners.size === 0) owners.add(anchoredOwner);
  // Once one voice matches the wearer, other diarized voices in this request
  // can be displayed as interlocutors without inventing a name or a session guest.
  if (owners.size === 1) {
    for (const turn of turns) {
      if (turn.speaker === "unknown" && turn.packet_speaker !== undefined && !owners.has(turn.packet_speaker)) {
        turn.speaker = "other";
      }
    }
  }
  if (usedReference && anchoredOwner !== undefined) {
    for (const [label,guest] of guestLabels) {
      const group=turns.filter(t=>t.packet_speaker===label);
      const tags=new Set(group.flatMap(t=>t.guest_tag ? [t.guest_tag] : []));
      const tag=guest.tag ?? (tags.size===1 ? [...tags][0] : undefined);
      if (!tag || local.some(t=>t.packet_speaker===label && (t.person_id || t.speaker==="user" || (t.guest_tag && t.guest_tag!==tag)))) continue;
      for (const turn of group) {
        turn.guest_confirmed=true;
        turn.guest_tag=tag;
        turn.speaker="other";
      }
    }
    if (onGuests) {
      const started = performance.now();
      const next = collectGuestReferences(pcm,rate,turns,guestLabels,guests);
      const outcome = next.some(sample=>!guests.includes(sample)) ? "ok" : "skipped";
      onGuests(next);
      const duration_ms = performance.now()-started;
      observeStage("meeting_guest_reference",outcome,duration_ms);
      Logger.debug({event:"meeting_guest_reference",outcome,duration_ms,samples:next.length}, "LiveSpeakers");
    }
  }
  if (anchoredOwner !== undefined && previousWords.length && turns.some(t=>t.speaker === "user" && t.packet_speaker === anchoredOwner)) {
    checkHistory?.(previousWords, anchoredOwner);
  }
  return attach(turns, texts);
}

// One packet may contain many words derived from the same embedding. Require
// independent acoustic evidence from a previous packet of this session.
export async function confirmContactMatches(tx:SqlExecutor, session:string, request:string, model:string,
  segments:SpokenSegment[], vectors:SavedVector[]) {
  const candidates=vectors.filter(v=>segments[v.index]?.person_id && segments[v.index].guest_tag===undefined);
  if (!candidates.length) return;
  const ids=[...new Set(candidates.map(v=>segments[v.index].person_id!))];
  const prior=await tx.query<{person:string; embedding:number[] }>(`
    SELECT DISTINCT ON (v->>'candidate') v->>'candidate' AS person,v->'embedding' AS embedding
    FROM assistant_turn_embeddings t CROSS JOIN LATERAL jsonb_array_elements(t.embedding) v
    WHERE t.session_id=$1::uuid AND t.model=$2 AND t.request_id<>$3 AND v->>'candidate'=ANY($4::text[])
    ORDER BY v->>'candidate',t.created_at DESC`,[session,model,request,ids]);
  for(const vector of candidates) {
    const segment=segments[vector.index];
    vector.candidate=segment.person_id;
    if(prior.rows.some(p=>p.person===segment.person_id && p.embedding.length===vector.embedding.length &&
      p.embedding.reduce((sum,n,i)=>sum+n*vector.embedding[i],0)>=0.65)) continue;
    delete segment.person_id;
    delete segment.person_name;
  }
}
