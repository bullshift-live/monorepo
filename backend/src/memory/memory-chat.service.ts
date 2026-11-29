import { BadRequestException, Injectable } from "@nestjs/common";
import { record, stringField, uuidField } from "../common/validation";
import { dialogueMessages } from "./memory-dialogue.messages";
import { MemoryAnswerService } from "./memory-answer.service";
import { MemoryGbrainSources } from "./memory-gbrain-sources";
import { MemoryLocalSources } from "./memory-local-sources";
import { MemoryStore } from "./memory-store";
import { drivePassage, Evidence, EvidenceRef, evidenceFingerprint, SourceGroup, StoredTurn, Turn } from "./memory.types";

function personScope(value: unknown) {
  return value == null ? null : uuidField(value, "person_id").toLowerCase();
}

function revisionKey(ref: EvidenceRef) {
  return ref.id + "/" + ref.digest;
}

function uniqueById<T extends {id: string}>(items: T[]) {
  return [...new Map(items.map(item => [item.id, item])).values()];
}

// Numbering follows the user-visible question even when citations have been reordered.
function selectedContact(turn: Turn, question: string) {
  const clarification = turn.claims[0];
  if (clarification?.kind !== "clarification" || !turn.sources.length ||
      !turn.sources.every(source => source.kind === "contact")) return;
  const choices = clarification.citations.map(id => turn.sources.find(source => source.id === id));
  const reply = question.toLowerCase().trim().replace(/[.?!]+$/, "").replace(/^(?:я про |про |i mean )/u, "");
  const number = /^(?:#|№)?([1-6])$/.exec(reply);
  const ordinals = [
    ["первого","первый","первую","first","the first one"],
    ["второго","второй","вторую","second","the second one"],
    ["третьего","третий","третью","third"],["четвертого","четвёртого","четвертый","четвёртый","fourth"],
    ["пятого","пятый","fifth"],["шестого","шестой","sixth"],
  ];
  const index = number ? Number(number[1])-1 : ordinals.findIndex(group => group.includes(reply));
  const names = choices.filter(source => source?.title.toLowerCase() === reply);
  const choice = choices[index] ?? (names.length === 1 ? names[0] : undefined);
  if (choice?.href?.startsWith("/people/")) return choice.href.slice("/people/".length);
}

@Injectable()
export class MemoryChatService {
  constructor(
    private readonly store: MemoryStore,
    private readonly local: MemoryLocalSources,
    private readonly gbrain: MemoryGbrainSources,
    private readonly model: MemoryAnswerService,
  ) {}

  async list(owner: string, person: unknown) {
    return { threads: await this.store.list(owner, personScope(person)) };
  }

  async detail(owner: string, id: string) {
    const thread = await this.store.thread(owner, uuidField(id, "thread_id"));
    const stored = await this.store.turns(owner, thread.id);
    return { thread, turns: await this.authorize(owner, thread.person_id, stored) };
  }

  async send(owner: string, rawId: string, raw: unknown) {
    const id = uuidField(rawId, "thread_id");
    const body = record(raw);
    const question = stringField(body.question, "question", 2000);
    const person = personScope(body.person_id);
    const request = uuidField(body.request_id, "request_id");
    const language = body.language ?? "en";
    if (language !== "ru" && language !== "en") throw new BadRequestException("Invalid language");

    const lease = await this.store.reserve(owner, id, person, request, question);
    if (lease) {
      try {
        const previous = await this.store.turns(owner, id, 4);
        const turn = await this.generate(owner, person, request, question, language, previous);
        await this.store.finish(owner, id, lease, turn);
      } catch (error) {
        await this.store.release(owner, id, lease);
        throw error;
      }
    }
    return this.detail(owner, id);
  }

  private async generate(owner: string, person: string | null, id: string, question: string, language: string, previous: StoredTurn[]) {
    const available = await this.resolveEvidence(owner, person, previous);
    const visible = this.visibleTurns(previous, available);
    const last = visible.at(-1);
    const selected = last && selectedContact(last, question);
    if (last && selected) {
      const sources = await this.local.personEvidence(owner, selected);
      const claims = sources.length ? await this.model.answer(last.question,language,[],sources) : [];
      return {id,question,claims,refs:sources.map(s=>({id:s.id,kind:s.kind,digest:evidenceFingerprint(s)})),
        incomplete:false,unavailable_sources:[]};
    }
    const dependencies = new Map<string, EvidenceRef>();
    const history: Turn[] = [];
    // Limit transitive provenance across long conversations. Older questions can still
    // resolve a topic even when their generated answers no longer fit the context.
    for (let i = visible.length - 1; i >= 0; i--) {
      const turn = visible[i];
      if (turn.status === "withheld") {
        // Keep the user's own question and independently verified excerpts. A hidden
        // assistant answer cannot be used to resolve a follow-up.
        const cited = new Set(previous[i].claims.flatMap(claim => claim.citations));
        const sources = previous[i].refs.flatMap(ref => {
          const hit = available.get(ref.id);
          return cited.has(ref.id) && hit?.digest === ref.digest ? [hit.source] : [];
        });
        history.unshift({...turn, sources});
        continue;
      }
      const refs = previous[i].refs;
      const extra = refs.filter(ref => !dependencies.has(revisionKey(ref)));
      if (dependencies.size + extra.length > 64) {
        history.unshift({...turn, claims: [], sources: []});
      } else {
        for (const ref of extra) dependencies.set(revisionKey(ref), ref);
        history.unshift(turn);
      }
    }

    // Only user-authored text may inform rewriting when a turn was withheld.
    const query = await this.model.query(question, history.map(turn =>
      turn.status === "withheld" ? {...turn, sources: []} : turn), Boolean(person));
    const locale = /[а-яё]/iu.test(question) ? "ru" : /[a-z]/iu.test(question) ? "en" : language === "ru" ? "ru" : "en";
    if (query.intent === "clarify" || (query.intent === "contact_profile" && !person && !query.contact)) {
      return {id,question,claims:[{kind:"clarification" as const,text:dialogueMessages[locale].missingSubject,citations:[]}],
        refs:[],incomplete:false,unavailable_sources:[]};
    }
    if (query.intent === "agenda" || query.intent === "contact_profile") {
      const targeted = query.intent === "agenda" ? [await this.local.agenda(owner, person)]
        : await this.local.contactOverview(owner,person,query.contact,query.focus,query.variants);
      for (const source of targeted) {
        const ref = {id:source.id,kind:source.kind,digest:evidenceFingerprint(source)};
        dependencies.set(revisionKey(ref),ref);
      }
      let claims;
      if (!targeted.length && query.intent === "contact_profile" && !person) {
        claims = [{kind:"clarification" as const,text:dialogueMessages[locale].unknownContact,citations:[]}];
      } else if (targeted.length > 1 && targeted.every(source => source.kind === "contact")) {
        const choices = targeted.map((source,i) => (i+1) + ") " + source.title).join(", ");
        claims = [{kind:"clarification" as const,text:dialogueMessages[locale].whichContact(choices),citations:targeted.map(s=>s.id)}];
      } else if (targeted.length && query.intent === "contact_profile" && query.focus === "behavior") {
        claims = await this.model.answerBehavior(question,language,history,targeted,query.local,locale);
      } else {
        claims = targeted.length ? await this.model.answer(question,language,history,targeted,query.local) : [];
      }
      return {id,question,claims,refs:claims.length ? [...dependencies.values()] : [],incomplete:false,unavailable_sources:[]};
    }
    const [local, live] = await Promise.allSettled([
      this.local.search(owner, person, query.local),
      query.external ? this.gbrain.search(owner, person, query.external) : Promise.resolve({sources: [], incomplete: false}),
    ]);
    const unavailable: SourceGroup[] = [];
    if (local.status === "rejected") unavailable.push("workspace");
    if (live.status === "rejected" || live.value.incomplete) unavailable.push("gbrain");
    const localHits = local.status === "fulfilled" ? local.value : [];
    const liveHits = live.status === "fulfilled" ? live.value.sources : [];
    const candidates = uniqueById([
      ...history.slice(-2).reverse().flatMap(turn => turn.sources).slice(0, 5),
      ...localHits.slice(0, 12),
      ...liveHits.slice(0, 5),
    ]);
    const sources = [...new Map(candidates.map(source => [source[drivePassage] ?? source.id, source])).values()].slice(0, 22);

    const claims = sources.length ? await this.model.answer(question, language, history, sources, query.local) : [];
    // Even an uncited passage may have influenced the generated text. Keep its
    // fingerprint for replay authorization, while displaying only explicit citations.
    for (const source of sources) {
      const ref = { id: source.id, kind: source.kind, digest: evidenceFingerprint(source) };
      dependencies.set(revisionKey(ref), ref);
    }
    // When remote material was considered but the model cited only workspace
    // passages, compose a fresh answer from those passages in isolation. Never
    // drop provenance from text produced with access to a wider set of sources.
    const cited = new Set(claims.flatMap(claim => claim.citations));
    const supporting = sources.filter(source => cited.has(source.id));
    if (!claims.some(claim => claim.kind === "clarification") && supporting.length && supporting.every(source => source.kind !== "gbrain") &&
        [...dependencies.values()].some(ref => ref.kind === "gbrain")) {
      const questionsOnly = history.map(turn => ({...turn, claims: [], sources: []}));
      const grounded = await this.model.answer(question, language, questionsOnly, supporting);
      if (grounded.length && !grounded.some(claim => claim.kind === "clarification")) {
        const refs = supporting.map(source => ({id: source.id, kind: source.kind, digest: evidenceFingerprint(source)}));
        return {id, question, claims: grounded, refs, incomplete: unavailable.length > 0, unavailable_sources: unavailable};
      }
    }
    const refs = claims.length ? [...dependencies.values()] : [];
    return { id, question, claims, refs, incomplete: unavailable.length > 0, unavailable_sources: unavailable };
  }

  private async resolveEvidence(owner: string, person: string | null, turns: StoredTurn[]) {
    const refs = uniqueById(turns.flatMap(turn => turn.refs.map(ref => ({id: ref.id, kind: ref.kind, title: "", quote: ""}))));
    const local = refs.filter(ref => ref.kind !== "gbrain");
    const remote = refs.filter(ref => ref.kind === "gbrain");
    const groups = await Promise.allSettled([
      local.length ? this.local.resolve(owner, person, local) : Promise.resolve([]),
      remote.length ? this.gbrain.resolve(owner, person, remote) : Promise.resolve([]),
    ]);
    const available = new Map<string, {source: Evidence; digest: string}>();
    for (const group of groups) {
      if (group.status === "fulfilled") {
        for (const source of group.value) available.set(source.id, {source, digest: evidenceFingerprint(source)});
      }
    }
    return available;
  }

  private async authorize(owner: string, person: string | null, turns: StoredTurn[]) {
    return this.visibleTurns(turns, await this.resolveEvidence(owner, person, turns));
  }

  private visibleTurns(turns: StoredTurn[], available: Map<string, {source: Evidence; digest: string}>): Turn[] {
    return turns.map(({refs, claims, ...turn}) => {
      const sources: Evidence[] = [];
      const cited = new Set(claims.flatMap(claim => claim.citations));
      for (const ref of refs) {
        const hit = available.get(ref.id);
        if (hit?.digest !== ref.digest) return {...turn, status: "withheld", sources: [], claims: []};
        if (cited.has(ref.id)) sources.push(hit.source);
      }
      const canonical = new Map<string, Evidence>();
      const ids = new Map<string, string>();
      for (const source of sources) {
        const key = source[drivePassage] ?? source.id;
        if (!canonical.has(key)) canonical.set(key, source);
        ids.set(source.id, canonical.get(key)!.id);
      }
      return {...turn, status: claims.length ? "answered" : "no_evidence", sources: [...canonical.values()],
        claims: claims.map(claim => ({...claim, citations: [...new Set(claim.citations.map(id => ids.get(id) ?? id))]}))};
    });
  }
}
