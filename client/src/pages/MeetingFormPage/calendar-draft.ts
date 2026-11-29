import type { CalendarEvent } from "../../features/google-calendar/calendar"
import { blankMeeting, type Meeting } from "../../features/meetings/model.ts"

export function calendarDraftMeeting(event: CalendarEvent): Meeting {
  const start = new Date(event.start)
  const pad = (value: number) => String(value).padStart(2, "0")
  return {
    ...blankMeeting(), title: event.title, context: event.meetUrl,
    date: [start.getFullYear(), pad(start.getMonth() + 1), pad(start.getDate())].join("-"),
    time: [pad(start.getHours()), pad(start.getMinutes())].join(":"),
    participants: event.attendees.map(attendee => attendee.name || attendee.email),
  }
}

export function scheduledAt(date: string, time: string, initial: Meeting, event?: CalendarEvent) {
  // Preserve the occurrence offset on days when a wall-clock hour occurs twice.
  if (event && date === initial.date && time === initial.time) return new Date(event.start).toISOString()
  return new Date(date + "T" + time).toISOString()
}
