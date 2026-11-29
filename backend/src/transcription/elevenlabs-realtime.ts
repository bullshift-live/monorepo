import WebSocket, { type ClientOptions, type RawData } from "ws";
import { TranscriptionUnavailableError } from "./audio.types";
import { untilAborted } from "../common/deadline";
import type { ScribeVoiceAnchor } from "../assistant/live-speakers";

const endpoint = "wss://api.elevenlabs.io/v1/speech-to-text/realtime";
const batchEndpoint = "https://api.elevenlabs.io/v1/speech-to-text";
const requestTimeoutMs = 12_000;
const batchTimeoutMs = 6_000;
const idleTimeoutMs = 60_000;
const maxSessions = 16;
const maxSpeakerIds = 256;
const maxFingerprints = 8;
const ownerContinuityMs = 45_000;
const ownerPacketMaxAgeMs = 15_000;
const ownerPacketMaxDurationMs = 8_000;
const maxHistoryPackets = 60;
const timestampToleranceSeconds = .125;

export type RealtimeSpeakerIdentity = { speaker: "user" | "other" | "unknown"; guest_tag?: number };
export type RealtimeOwnerEvidence = { profileKey: string; labels: ReadonlyMap<number, "owner" | "conflict"> };

type OwnerPacket = {pcm: Buffer; anchor: ScribeVoiceAnchor};
type CachedOwnerPacket = {
  packet: OwnerPacket;
  profileKey: string;
  fingerprint: string;
  expiresAt: number;
  expiry: ReturnType<typeof setTimeout>;
};

type RealtimeSpeech = {
  text: string;
  words: unknown;
  identity(label: number): RealtimeSpeakerIdentity | undefined;
  recentOwner(label: number, profileKey: string, currentFingerprint?: string): boolean;
  confirm(labels: Iterable<readonly [number, RealtimeSpeakerIdentity]>, fingerprint?: string): void;
  rememberOwnerEvidence(fingerprint: string, evidence: RealtimeOwnerEvidence, packet?: OwnerPacket): void;
  previousOwnerPacket(profileKey: string, fingerprint: string): OwnerPacket | undefined;
};
type HistoryPacket = {
  fingerprint: string;
  endByte: number;
  expiresAt: number;
  speakerRevision: number;
  ownerEvidence: RealtimeOwnerEvidence;
};
type Evidence = { voice: RealtimeSpeakerIdentity; count: number; fingerprints: Set<string> };
type Pending = {
  pcm: Buffer;
  sent: boolean;
  finish(error: Error): void;
  resolve(result: RealtimeSpeech): void;
};
type Session = {
  socket: WebSocket;
  rate: number;
  language?: "ru" | "en";
  started: boolean;
  nextIndex: number;
  sentBytes: number;
  speakerRevision: number;
  aliases: Map<number, number>;
  speakers: Set<number>;
  evidence: Map<number, Evidence | null>;
  history: HistoryPacket[];
  ownerPacket?: CachedOwnerPacket;
  pending?: Pending;
  idle?: ReturnType<typeof setTimeout>;
};

function speakerId(value: unknown) {
  if (typeof value !== "string" || !/^speaker_(0|[1-9]\d{0,6})$/.test(value)) return undefined;
  return Number(value.slice(8));
}

function normalizeBatchWords(words: unknown) {
  if (!Array.isArray(words)) return undefined;
  return words.flatMap(raw => {
    if (typeof raw?.text !== "string") return [];
    const speaker = speakerId(raw.speaker_id);
    return [{
      word: raw.text,
      ...(typeof raw.type === "string" && {type: raw.type}),
      ...(typeof raw.start === "number" && Number.isFinite(raw.start) && {start: raw.start}),
      ...(typeof raw.end === "number" && Number.isFinite(raw.end) && {end: raw.end}),
      ...(speaker !== undefined && {speaker}),
    }];
  });
}

function sameVoice(a: RealtimeSpeakerIdentity, b: RealtimeSpeakerIdentity) {
  return a.speaker === "user" ? b.speaker === "user" : b.speaker !== "user" && a.guest_tag === b.guest_tag;
}

function eligibleVoice(voice: RealtimeSpeakerIdentity): RealtimeSpeakerIdentity | undefined {
  if (voice.speaker === "user") return {speaker:"user"};
  const tag = voice.guest_tag;
  if (tag !== undefined && Number.isSafeInteger(tag) && tag > 0) return {speaker:voice.speaker, guest_tag:tag};
}

function canonical(session: Session, id: number) {
  let target = session.aliases.get(id);
  while (target !== undefined) {
    id = target;
    target = session.aliases.get(id);
  }
  return id;
}

function unavailable(message = "ElevenLabs realtime transcription is unavailable", cause?: Error) {
  return new TranscriptionUnavailableError(message, true, cause ? {cause} : undefined);
}

export class ElevenLabsRealtime {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly apiKey: string,
    private readonly socketFactory: (url: URL, options: ClientOptions) => WebSocket =
      (url, options) => new WebSocket(url, options),
    private readonly request: typeof fetch = globalThis.fetch) {}

  async transcribeBatch(wav: Buffer, language: "ru" | "en" | undefined,
    signal: AbortSignal): Promise<{ text: string; words: unknown }> {
    signal.throwIfAborted();
    if (!this.apiKey || !wav.length) throw new TranscriptionUnavailableError("ElevenLabs batch transcription is unavailable", false);
    const form = new FormData();
    form.set("file", new Blob([new Uint8Array(wav)], {type:"audio/wav"}), "speech.wav");
    form.set("model_id", "scribe_v3");
    form.set("diarize", "true");
    form.set("tag_audio_events", "false");
    if (language) form.set("language_code", language);

    const deadline = AbortSignal.any([signal, AbortSignal.timeout(batchTimeoutMs)]);
    try {
      const response = await untilAborted(this.request(batchEndpoint, {
        method: "POST", headers: {"xi-api-key":this.apiKey}, body: form, signal: deadline, redirect: "error",
      }), deadline);
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        const status = response.status;
        throw new TranscriptionUnavailableError(`ElevenLabs batch returned HTTP ${status}`,
          status === 408 || status === 429 || status >= 500);
      }
      const body = await untilAborted(response.json(), deadline);
      if (typeof body?.text !== "string") throw new TranscriptionUnavailableError("Invalid ElevenLabs batch response");
      return {text:body.text, words:normalizeBatchWords(body.words)};
    } catch (error) {
      signal.throwIfAborted();
      if (deadline.reason?.name === "TimeoutError") {
        throw unavailable("ElevenLabs batch transcription timed out", deadline.reason);
      }
      if (error instanceof TranscriptionUnavailableError) throw error;
      throw unavailable("ElevenLabs batch transcription is unavailable");
    }
  }

  async transcribe(sessionId: string, pcm: Buffer, rate: number, language: "ru" | "en" | undefined,
    signal: AbortSignal): Promise<RealtimeSpeech> {
    signal.throwIfAborted();
    if (!this.apiKey || ![16_000, 24_000].includes(rate) || !pcm.length || pcm.length % 2) throw unavailable();
    let session = this.sessions.get(sessionId);
    if (session?.pending) throw unavailable("ElevenLabs realtime session already has a pending packet");
    if (session && (session.rate !== rate || session.language !== language ||
        session.socket.readyState > WebSocket.OPEN)) {
      this.close(sessionId);
      session = undefined;
    }
    const current = session ?? this.connect(sessionId, rate, language);
    clearTimeout(current.idle);
    this.sessions.delete(sessionId);
    this.sessions.set(sessionId, current);
    return new Promise<RealtimeSpeech>((resolve, reject) => {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]);
      const aborted = () => {
        const reason = deadline.reason;
        const timeout = reason instanceof Error && reason.name === "TimeoutError";
        const error = timeout ? unavailable("ElevenLabs realtime transcription timed out",
          new DOMException("ElevenLabs realtime deadline exceeded", "TimeoutError")) :
          reason instanceof Error ? reason : new Error("ElevenLabs realtime transcription was cancelled");
        this.dispose(sessionId, current, error);
      };
      const cleanup = () => {
        current.pending = undefined;
        deadline.removeEventListener("abort", aborted);
      };
      current.pending = {pcm, sent:false, finish: error => { cleanup(); reject(error); },
        resolve: result => { cleanup(); resolve(result); }};
      deadline.addEventListener("abort", aborted, {once:true});
      if (deadline.aborted) aborted();
      else if (current.started) this.send(sessionId, current);
    });
  }

  close(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (session) this.dispose(sessionId, session, unavailable());
  }

  clear() {
    for (const id of this.sessions.keys()) this.close(id);
  }

  private connect(id: string, rate: number, language?: "ru" | "en"): Session {
    if (this.sessions.size >= maxSessions) {
      const idle = [...this.sessions].find(([, session]) => !session.pending);
      if (!idle) throw unavailable("ElevenLabs realtime connection capacity exhausted");
      this.close(idle[0]);
    }
    const url = new URL(endpoint);
    url.searchParams.set("model_id", "scribe_v3_live");
    url.searchParams.set("audio_format", `pcm_${rate}`);
    url.searchParams.set("commit_strategy", "manual");
    url.searchParams.set("diarize", "true");
    if (language) url.searchParams.set("language_code", language);
    let socket: WebSocket;
    try {
      socket = this.socketFactory(url, {
        headers: {"xi-api-key":this.apiKey}, handshakeTimeout:requestTimeoutMs, maxPayload:1024*1024,
        perMessageDeflate:false,
      });
    } catch {
      throw unavailable();
    }
    const session: Session = {socket, rate, language, started:false, nextIndex:0, sentBytes:0, speakerRevision:0,
      aliases:new Map(), speakers:new Set(), evidence:new Map(), history:[]};
    this.sessions.set(id, session);
    socket.on("message", data => this.receive(id, session, data));
    socket.on("close", () => this.dispose(id, session, unavailable()));
    socket.on("error", error => {
      const timeout = error instanceof Error && (error.name === "TimeoutError" ||
        ("code" in error && error.code === "ETIMEDOUT"));
      this.dispose(id, session, timeout ? unavailable("ElevenLabs realtime connection timed out",
        new DOMException("ElevenLabs realtime connection timed out", "TimeoutError")) : unavailable());
    });
    return session;
  }

  private send(id: string, session: Session) {
    const {pending, rate, socket} = session;
    if (!pending || pending.sent || socket.readyState !== WebSocket.OPEN) {
      this.dispose(id, session, unavailable());
      return;
    }
    const {pcm} = pending;
    pending.sent = true;
    try {
      // PCM16 mono uses two bytes per sample. One chunk carries at most half a second.
      for (let offset = 0; offset < pcm.length; offset += rate) {
        const end = Math.min(pcm.length, offset + rate);
        socket.send(JSON.stringify({
          message_type: "input_audio_chunk",
          audio_base_64: pcm.subarray(offset, end).toString("base64"),
          sample_rate: rate,
          commit: end === pcm.length,
        }), error => { if (error) this.dispose(id, session, unavailable()); });
      }
    } catch {
      this.dispose(id, session, unavailable());
    }
  }

  private receive(id: string, session: Session, data: RawData) {
    if (this.sessions.get(id) !== session) return;
    try {
      const event = JSON.parse(data.toString());
      switch (event?.message_type) {
        case "session_started":
          if (session.started) break;
          session.started = true;
          this.send(id, session);
          return;
        case "partial_transcript":
        case "warning":
          return;
        case "committed_transcript":
          if (session.pending?.sent && event.segment_index === session.nextIndex && typeof event.text === "string") return;
          break;
        case "speakers_merged":
          if (session.started && this.merge(session, event.from_speaker_id, event.to_speaker_id)) return;
          break;
        case "diarized_transcript":
          if (this.complete(id, session, event)) return;
          break;
      }
    } catch {
      // Invalid responses invalidate the session's stream offsets and speaker assignments.
    }
    this.dispose(id, session, unavailable());
  }

  private complete(id: string, session: Session, event: Record<string, unknown>) {
    const pending = session.pending;
    if (!pending?.sent || event.segment_index !== session.nextIndex || typeof event.text !== "string" ||
        !Array.isArray(event.words)) return false;
    const offset = session.sentBytes / (2 * session.rate);
    const packetBytes = pending.pcm.length;
    const duration = packetBytes / (2 * session.rate);
    const labels = new Set<number>();
    const words = [];
    for (const raw of event.words) {
      if (typeof raw?.text !== "string") return false;
      const label = speakerId(raw.speaker_id);
      if (label !== undefined) {
        session.speakers.add(label);
        if (session.speakers.size > maxSpeakerIds) return false;
        if (raw.text.trim() && raw.type === "word") labels.add(canonical(session, label));
      }
      const start = typeof raw.start === "number" ? raw.start - offset : undefined;
      const end = typeof raw.end === "number" ? raw.end - offset : undefined;
      if (raw.text.trim() && raw.type === "word" && start !== undefined && end !== undefined &&
          (end < start || start < -timestampToleranceSeconds || end > duration + timestampToleranceSeconds)) return false;
      words.push({
        word: raw.text, type: raw.type,
        ...(start !== undefined && {start: Math.max(0, Math.min(duration, start))}),
        ...(end !== undefined && {end: Math.max(0, Math.min(duration, end))}),
        ...(label !== undefined && {speaker:canonical(session,label)}),
      });
    }
    session.sentBytes += pending.pcm.length;
    session.nextIndex++;
    session.idle = setTimeout(() => this.dispose(id, session, unavailable()), idleTimeoutMs);
    session.idle.unref();
    const current = () => this.sessions.get(id) === session;
    const nextIndex = session.nextIndex;
    const endByte = session.sentBytes;
    const speakerRevision = session.speakerRevision;
    const currentResult = () => current() && session.nextIndex === nextIndex && session.speakerRevision === speakerRevision;
    let confirmed = false;
    pending.resolve({
      text: event.text,
      words,
      recentOwner: (label,profileKey,fingerprint) => currentResult() && this.recentOwner(session,label,profileKey,fingerprint),
      previousOwnerPacket: (profileKey, fingerprint) => {
        const cached = session.ownerPacket;
        if (!currentResult() || !cached || cached.expiresAt <= Date.now() ||
            cached.profileKey !== profileKey || cached.fingerprint === fingerprint) return undefined;
        return cached.packet;
      },
      rememberOwnerEvidence: (fingerprint, ownerEvidence, ownerPacket) => {
        if (!currentResult() || !ownerEvidence.labels.size) return;
        const now=Date.now();
        session.history=session.history.filter(packet=>packet.expiresAt>now && packet.speakerRevision===speakerRevision);
        if (session.history.some(packet=>packet.fingerprint===fingerprint)) return;
        const validLabels=new Map([...ownerEvidence.labels].filter(([label])=>labels.has(label)));
        if (!validLabels.size) return;
        session.history=[...session.history,{fingerprint,endByte,expiresAt:now+ownerContinuityMs,speakerRevision,
          ownerEvidence:{profileKey:ownerEvidence.profileKey,labels:validLabels}}].slice(-maxHistoryPackets);
        const decisions = [...validLabels.values()];
        if (session.ownerPacket && (session.ownerPacket.profileKey !== ownerEvidence.profileKey || decisions.includes("conflict"))) {
          this.clearOwnerPacket(session);
        }
        if (ownerPacket && labels.size === 1 && decisions[0] === "owner" &&
            ownerPacket.pcm.length === packetBytes && duration * 1000 <= ownerPacketMaxDurationMs) {
          const {anchor} = ownerPacket;
          if (anchor.speaker === "user" && Number.isFinite(anchor.start_ms) && Number.isFinite(anchor.end_ms) &&
              anchor.start_ms >= 0 && anchor.start_ms < anchor.end_ms && anchor.end_ms <= Math.round(duration * 1000)) {
            this.rememberOwnerPacket(session, ownerPacket, ownerEvidence.profileKey, fingerprint, now);
          }
        }
      },
      identity: label => {
        if (!current() || session.speakerRevision !== speakerRevision) return undefined;
        const record = session.evidence.get(canonical(session,label));
        return record && record.count >= 2 ? {...record.voice} : undefined;
      },
      confirm: (identities, fingerprint) => {
        if (!current() || confirmed || session.nextIndex !== nextIndex) return;
        confirmed = true;
        const observedLabels = new Set([...labels].map(label => canonical(session,label)));
        const observations = new Map<number, RealtimeSpeakerIdentity | null>();
        for (const [label, identity] of identities) {
          const key = canonical(session,label);
          const voice = eligibleVoice(identity);
          if (!voice || !observedLabels.has(key)) continue;
          const previous = observations.get(key);
          observations.set(key, previous === null || previous && !sameVoice(previous,voice) ? null : voice);
        }
        for (const [label, voice] of observations) this.observe(session,label,voice,fingerprint);
      },
    });
    return true;
  }

  private rememberOwnerPacket(session: Session, packet: OwnerPacket, profileKey: string, fingerprint: string, now: number) {
    this.clearOwnerPacket(session);
    const expiry = setTimeout(() => this.clearOwnerPacket(session), ownerPacketMaxAgeMs);
    expiry.unref();
    session.ownerPacket = {
      packet: {pcm:Buffer.from(packet.pcm),anchor:{...packet.anchor}},
      profileKey, fingerprint, expiresAt:now + ownerPacketMaxAgeMs, expiry,
    };
  }

  private clearOwnerPacket(session: Session) {
    clearTimeout(session.ownerPacket?.expiry);
    session.ownerPacket = undefined;
  }

  private recentOwner(session: Session, label: number, profileKey: string, currentFingerprint?: string) {
    if (session.evidence.get(canonical(session,label)) === null) return false;
    const cutoff = session.sentBytes - session.rate * ownerContinuityMs / 500;
    const expiresAfter = Date.now();
    let confirmations = 0;
    for (const packet of session.history) {
      if (packet.speakerRevision !== session.speakerRevision || packet.fingerprint === currentFingerprint ||
          packet.endByte <= cutoff || packet.expiresAt <= expiresAfter) continue;
      if (packet.ownerEvidence.profileKey !== profileKey) continue;
      const evidence = packet.ownerEvidence.labels.get(label);
      if (evidence === "conflict") return false;
      if (evidence === "owner") confirmations++;
    }
    return confirmations >= 2;
  }

  private observe(session: Session, label: number, voice: RealtimeSpeakerIdentity | null, fingerprint?: string) {
    const previous = session.evidence.get(label);
    if (previous === null || (fingerprint && previous?.fingerprints.has(fingerprint))) return;
    if (!voice || (previous && !sameVoice(previous.voice,voice))) {
      session.evidence.set(label,null);
      return;
    }
    const known = previous ?? {voice,count:0,fingerprints:new Set<string>()};
    known.count = Math.min(2, known.count + 1);
    if (fingerprint && known.fingerprints.size < maxFingerprints) known.fingerprints.add(fingerprint);
    session.evidence.set(label,known);
  }

  private merge(session: Session, fromValue: unknown, toValue: unknown) {
    const from = speakerId(fromValue), to = speakerId(toValue);
    if (from === undefined || to === undefined || from === to) return false;
    session.speakers.add(from).add(to);
    if (session.speakers.size > maxSpeakerIds) return false;
    const source = canonical(session,from), target = canonical(session,to);
    if (source === target) return true;
    session.aliases.set(source,target);
    session.speakerRevision++;
    this.clearOwnerPacket(session);
    const left = session.evidence.get(source), right = session.evidence.get(target);
    session.evidence.delete(source);
    if (left === null || right === null || left && right && !sameVoice(left.voice,right.voice)) {
      session.evidence.set(target,null);
    } else if (left && right) {
      const fingerprints = [...new Set([...left.fingerprints, ...right.fingerprints])].slice(0,maxFingerprints);
      // Merging provider labels does not itself add an independent voice observation.
      session.evidence.set(target,{voice:right.voice,count:Math.max(left.count,right.count),fingerprints:new Set(fingerprints)});
    } else if (left) session.evidence.set(target,left);
    return true;
  }

  private dispose(id: string, session: Session, error: Error) {
    if (this.sessions.get(id) !== session) return;
    this.sessions.delete(id);
    clearTimeout(session.idle);
    this.clearOwnerPacket(session);
    session.pending?.finish(error);
    if (session.socket.readyState < WebSocket.CLOSED) session.socket.terminate();
  }
}
