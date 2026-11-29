import type { DatabaseService, SqlExecutor } from "../database/database.service";

type MessageRef = { chat_id: string; message_id: number; sent_at: Date };
type Fact = MessageRef & { kind: "behavior" | "hypothesis"; text: string; topic_key: string };
type Evidence = MessageRef & { quote: string };
type TopicRow = Fact & {
  person_id: string;
  person_name: string;
  evidence: { message_id: number; quote: string; sent_at: string }[];
};
export type TelegramPortrait = {
  summary: string;
  facts: (Fact & { evidence: Evidence[] })[];
};
export type ParticipantPortrait = TelegramPortrait & { person_id: string; person_name: string };

export function contactPortraitSections(facts: TelegramPortrait["facts"]) {
  return {
    roles_projects: [], priorities: [], communication: [], shared_context: [], shared_goals: [], agreements: [], open_questions: [],
    behavior: facts.filter(f => f.kind === "behavior").map(f => f.text),
    hypotheses: facts.filter(f => f.kind === "hypothesis").map(f => f.text),
  };
}

function formatPortrait(rows: TopicRow[]): TelegramPortrait {
  const facts = rows.map(({ chat_id, message_id, sent_at, kind, text, topic_key, evidence }) => ({
    chat_id, message_id, sent_at, kind, text, topic_key,
    evidence: evidence.map(ref => ({ ...ref, chat_id, sent_at: new Date(ref.sent_at) })),
  }));
  const sections = [
    { kind: "behavior", title: "Наблюдения о поведении" },
    { kind: "hypothesis", title: "Гипотезы" },
  ];
  const summary = sections.flatMap(({ kind, title }) => {
    const lines = facts.filter(fact => fact.kind === kind).map(fact => fact.text);
    return lines.length ? [[title, ...lines].join("\n")] : [];
  }).join("\n\n");
  return { summary, facts };
}

const personSource = `
  SELECT f.*, p.name AS person_name
  FROM telegram_person_portrait_facts f
  JOIN people p ON p.id=f.person_id AND p.user_id=f.user_id
  WHERE f.user_id=$1::uuid AND f.person_id=$2::uuid`;

// Portraits can use precisely the same imported grant as archive search. Calendar
// jobs fail closed while a restricted meeting has no usable participant/source scope.
const meetingSource = `
  SELECT f.*, p.name AS person_name
  FROM meetings m
  LEFT JOIN meeting_briefings b ON b.meeting_id=m.id
  JOIN meeting_materials mat ON mat.meeting_id=m.id AND mat.status='ready'
  JOIN telegram_person_portrait_facts f ON f.user_id=m.user_id AND f.grant_id=mat.telegram_grant_id
  JOIN people p ON p.id=f.person_id AND p.user_id=m.user_id
  WHERE m.user_id=$1::uuid AND m.id=$2::uuid AND b.id IS NOT DISTINCT FROM $3::uuid
    AND mat.origin_key='telegram:'||p.id::text||':'||f.chat_id
    AND (m.person_id=p.id OR EXISTS (SELECT 1 FROM meeting_participants mp
      WHERE mp.meeting_id=m.id AND mp.person_id=p.id))
    AND (m.preparation_scope IS NULL OR
      ((m.preparation_scope->'people') ? p.id::text AND (m.preparation_scope->'telegram') ? mat.origin_key))
    AND (b.calendar_scope IS NULL OR
      ((b.calendar_scope->'people') ? p.id::text AND (b.calendar_scope->'telegram') ? mat.origin_key))
    AND (b.calendar_scope IS NOT NULL OR m.preparation_scope IS NOT NULL OR
      (coalesce(m.origin_key,'') NOT LIKE 'google:%'
       AND NOT EXISTS (SELECT 1 FROM auto_preparations ap WHERE ap.meeting_id=m.id)
       AND NOT EXISTS (SELECT 1 FROM calendar_publications cp WHERE cp.meeting_id=m.id)))`;

function topicQuery(source: typeof personSource | typeof meetingSource) {
  return `
    SELECT person_id, person_name, kind, topic_key, chat_id, message_id, sent_at, text, evidence
    FROM (${source}) AS authorized
    WHERE kind IN ('behavior','hypothesis')
    ORDER BY person_id, sent_at DESC, message_id DESC, kind, topic_key, chat_id`;
}

export async function readPersonPortrait(db: SqlExecutor, userId: string, personId: string): Promise<TelegramPortrait> {
  const { rows } = await db.query<TopicRow>(topicQuery(personSource), [userId, personId]);
  return formatPortrait(rows);
}

export async function readMeetingPortraits(db: SqlExecutor, userId: string, meetingId: string,
  briefingId: string | null): Promise<ParticipantPortrait[]> {
  const { rows } = await db.query<TopicRow>(topicQuery(meetingSource), [userId, meetingId, briefingId]);
  return groupPortraits(rows);
}

function groupPortraits(rows: TopicRow[]): ParticipantPortrait[] {
  const byPerson = new Map<string, TopicRow[]>();
  for (const row of rows) {
    const group = byPerson.get(row.person_id);
    if (group) group.push(row);
    else byPerson.set(row.person_id, [row]);
  }
  return Array.from(byPerson, ([person_id, group]) => ({
    person_id, person_name: group[0].person_name, ...formatPortrait(group),
  }));
}

// On large archives a Live turn may run out of retrieval time. Bound the SQL,
// queue wait and JS caller independently, without dropping other hint sources.
export async function readLivePortraits(db: DatabaseService, userId: string, meetingId: string,
  briefingId: string | null, signal: AbortSignal): Promise<ParticipantPortrait[]> {
  if (signal.aborted) return [];
  let cancel: () => void;
  const cancelled = new Promise<ParticipantPortrait[]>(resolve => { cancel = () => resolve([]); });
  signal.addEventListener("abort", cancel!, { once: true });
  try {
    const lookup = db.$transaction(async tx => {
      if (signal.aborted) return [];
      await tx.$executeRaw`SET LOCAL statement_timeout = '650ms'`;
      const rows = await tx.$queryRawUnsafe<TopicRow[]>(topicQuery(meetingSource), userId, meetingId, briefingId);
      return signal.aborted ? [] : groupPortraits(rows);
    }, { maxWait: 250, timeout: 900 });
    return await Promise.race([lookup, cancelled]);
  } catch {
    return [];
  } finally {
    signal.removeEventListener("abort", cancel!);
  }
}
