import type { Meeting } from "./model"

const typeLabels = {
  technical_debate: "Technical dispute",
  negotiation: "Negotiation",
  job_interview: "Interview",
  introduction: "First meeting",
} as const

export type ApiMeeting = {
  id: string
  title: string
  type: keyof typeof typeLabels
  person_ids: string[]
  goals: { id: string; text: string; status: "open" | "in_progress" | "achieved" }[]
  instructions: string
  calendar_sync_issue?: Meeting["calendarIssue"]
  calendar_scheduled_at?: string | null
  scheduled_at: string | null
  status: "draft" | "ending" | "ended"
}

export type Contact = { id: string; name: string; notes: string }
export type NextDraft = Omit<ApiMeeting, "id" | "status" | "goals"> & {
  goals: string[]
  user_role: string
  language: string
  hint_frequency: string
  hint_types: string[]
}

export function apiType(type: Meeting["type"]) {
  return Object.entries(typeLabels).find(([, label]) => label === type)![0]
}

type LegacyMeeting = Omit<ApiMeeting, "person_ids"> & { person_id: string | null }

export function mapMeeting(row: ApiMeeting | LegacyMeeting, people: Contact[]): Meeting {
  const participantIds = "person_ids" in row ? row.person_ids : row.person_id ? [row.person_id] : []
  const names = participantIds.map(id => people.find(person => person.id === id)?.name ?? id)
  const schedule = row.scheduled_at ? new Date(row.scheduled_at) : null
  const pad = (value: number) => String(value).padStart(2, "0")
  return {
    id: row.id, title: row.title, type: typeLabels[row.type],
    calendarIssue: row.calendar_sync_issue, calendarScheduledAt: row.calendar_scheduled_at,
    participantIds, participants: names,
    date: schedule ? [schedule.getFullYear(), pad(schedule.getMonth() + 1), pad(schedule.getDate())].join("-") : "",
    time: schedule ? [pad(schedule.getHours()), pad(schedule.getMinutes())].join(":") : "",
    goals: row.goals.map(goal => goal.text),
    goalIds: row.goals.map(goal => goal.id),
    completedGoals: row.goals.flatMap((goal, index) => goal.status === "achieved" ? [index] : []),
    context: row.instructions, status: row.status === "draft" ? "Draft" : "Finished",
  }
}
