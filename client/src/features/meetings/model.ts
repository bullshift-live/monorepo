export const meetingTypes = ["Technical dispute", "Negotiation", "Interview", "First meeting"] as const
export type Meeting = {
  id: string
  title: string
  participantIds?: string[]
  goalIds?: string[]
  participants?: string[]
  type: typeof meetingTypes[number]
  date: string
  time: string
  goals: string[]
  context: string
  status: "Draft" | "Finished"
  calendarIssue?: "cancelled" | "schedule_conflict" | null
  calendarScheduledAt?: string | null
  completedGoals?: number[]
}
export function participantNames(meeting: Meeting): string[] {
  return meeting.participants ?? []
}

export function uniqueParticipantNames(values: FormDataEntryValue[]): string[] {
  const known = new Set<string>()
  return values.flatMap(value => {
    if (typeof value !== "string") return []
    const name = value.trim().replace(/\s+/g, " ")
    const key = name.toLowerCase()
    if (!key || known.has(key)) return []
    known.add(key)
    return [name]
  })
}

export function dateKey(offset = 0) {
  const date = new Date()
  date.setDate(date.getDate() + offset)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, "0")
  const day = String(date.getDate()).padStart(2, "0")
  return `${year}-${month}-${day}`
}

export function blankMeeting(): Meeting {
  return { id: "", title: "", participants: [], type: "Technical dispute", date: dateKey(), time: "14:00", goals: [], context: "", status: "Draft" }
}

