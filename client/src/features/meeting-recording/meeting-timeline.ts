import type { LiveEvent, SpokenSegment } from "./use-live-session"

export const categoryLabels: Record<string, string> = {
  fact_check: "Doubtful", question: "Ask", goal: "Back to goal", tactic: "Tactic", progress: "Progress",
}

// Display only: review and correction events still refer to original segment indices.
export function groupLiveSegments(segments: SpokenSegment[]) {
  const grouped: SpokenSegment[] = []
  for (const segment of segments) {
    const previous = grouped.at(-1)
    if (previous && previous.speaker === segment.speaker && previous.person_id === segment.person_id
      && previous.guest_tag === segment.guest_tag && previous.person_name === segment.person_name
      && (segment.speaker === "user" || segment.person_id || segment.guest_tag)) {
      previous.transcript += " " + segment.transcript
    } else grouped.push({ ...segment })
  }
  return grouped
}

// The first pair follows speaking order. Later confirmations append a number. Two segments from
// one audio request (including its replay) are only one observation.
export function interlocutorNumbers(rows: (Pick<LiveEvent,"event_id" | "request_id" | "segments"> & { transcriptEventId?: number })[]) {
  const ordered = rows.slice().sort((a,b)=>(a.transcriptEventId ?? a.event_id)-(b.transcriptEventId ?? b.event_id))
  const people = new Map<number,string>()
  for (const row of ordered) for (const segment of row.segments ?? []) {
    if (segment.speaker === "other" && segment.person_id && segment.guest_tag) people.set(segment.guest_tag,segment.person_id)
  }
  const firstPacket = new Map<string,string | number>()
  const confirmed = new Map<string,number>()
  const tags = new Map<number,string>()
  for (const row of ordered) for (const segment of row.segments ?? []) {
    if (segment.speaker !== "other") continue
    const tag = segment.guest_tag
    const person = segment.person_id ?? (tag && people.get(tag))
    if (!tag && !person) continue
    const key = person ? "person:" + person : "guest:" + tag
    if (tag) tags.set(tag,key)
    if (confirmed.has(key)) continue
    const packet = row.request_id ?? row.transcriptEventId ?? row.event_id
    const previous = firstPacket.get(key)
    if (previous === undefined) firstPacket.set(key,packet)
    if (person || segment.guest_confirmed || (previous !== undefined && previous !== packet)) {
      confirmed.set(key,confirmed.size + 1)
      if (confirmed.size === 2) {
        const pair = [...firstPacket.keys()].filter(identity => confirmed.has(identity))
        pair.forEach((identity,index) => confirmed.set(identity,index + 1))
      }
    }
  }
  const numbers = new Map<number,number>()
  if (confirmed.size > 1) for (const [tag,key] of tags) {
    const number = confirmed.get(key)
    if (number !== undefined) numbers.set(tag,number)
  }
  return numbers
}

// Only rows with something to read belong in the feed. Keep the original events for replay and speaker review.
export function visibleFeedRows(rows: (LiveEvent & {transcriptEventId?: number})[], dismissed: Set<number | undefined>) {
  return rows.flatMap(row => {
    const text = dismissed.has(row.event_id) ? undefined : row.text?.trim()
    const isSpeech = !row.request_id?.startsWith("hint_")
    const transcript = isSpeech ? row.transcript?.trim() : undefined
    const segments = isSpeech ? row.segments?.filter(segment => segment.transcript.trim()) : undefined
    if (!text && !transcript && !segments?.length && row.type !== "request.error") return []
    return [{ ...row, text, transcript, segments }]
  })
}

export function meetingTimeline(events: LiveEvent[]) {
  const finals = new Map(events.filter(row => row.type === "transcript.final" && row.request_id)
    .map(row => [row.request_id, row]))
  const completed = new Set(events.filter(row => row.type === "response" && row.request_id).map(row => row.request_id))
  const byGuest = new Map<number, LiveEvent>()
  const bySegment = new Map<string, LiveEvent>()
  const resolved = new Map<string, LiveEvent>()
  for (const event of events) {
    if (event.type === "speaker.resolved" && (event.speaker === "user" || (event.speaker === "other" && event.guest_tag)))
      resolved.set(`${event.target_event_id}/${event.segment_index}`, event)
    if (event.type !== "speaker.labeled" || !event.person_id) continue
    if (event.guest_tag) byGuest.set(event.guest_tag, event)
    bySegment.set(`${event.target_event_id}/${event.segment_index}`, event)
  }
  const results = events.filter(event => event.type === "response" || event.type === "request.error"
    || (event.type === "transcript.final" && !completed.has(event.request_id))).map(event => {
      const final = event.type === "transcript.final" ? event : event.type === "response" ? finals.get(event.request_id) : undefined
      const segments = (final?.segments ?? event.segments)?.map((segment, index) => {
        const key = `${final?.event_id}/${index}`
        const direct = bySegment.get(key)
        const update = resolved.get(key)
        const resolvedSpeaker = !direct && segment.speaker === "unknown" && !segment.speaker_reviewed &&
          !segment.person_id && !segment.guest_tag ? update : undefined
        const result = resolvedSpeaker ? { ...segment, speaker: resolvedSpeaker.speaker!,
          ...(resolvedSpeaker.guest_tag && { guest_tag: resolvedSpeaker.guest_tag, guest_confirmed: resolvedSpeaker.guest_confirmed }) } : segment
        const guest = result.guest_tag ? byGuest.get(result.guest_tag) : undefined
        const label = direct && (!guest || direct.event_id > guest.event_id) ? direct : guest
        if (label) return { ...result, speaker: "other", person_id: label.person_id, person_name: label.person_name }
        return result
      })
      return { ...event, transcript: event.transcript?.trim() || final?.transcript, transcriptEventId: final?.event_id, segments }
    })
  const dismissed = new Set(events.filter(event => event.action === "dismiss_hint").map(event => event.target_event_id))
  const marked = new Set(events.filter(event => event.action === "mark_moment").map(event => event.target_event_id))
  const latestTurn = results.filter(row => row.transcript && !row.request_id?.startsWith("hint_")).at(-1)
  const latest = results.filter(row => !dismissed.has(row.event_id)).at(-1)
  const hints = results.filter((row): row is typeof row & { text: string } => row.type === "response" && !!row.text?.trim())
  const latestHint = hints.filter(row => !dismissed.has(row.event_id)).at(-1)
  return { results, dismissed, marked, latestTurn, latest, latestHint, hints }
}
