export type CalendarEvent = {
  id: string
  title: string
  start: string
  meetUrl: string
  attendees: { name: string; email: string }[]
  attendeesOmitted: boolean
}

type GoogleEvent = {
  id?: string
  summary?: string
  start?: { dateTime?: string }
  status?: string
  hangoutLink?: string
  conferenceData?: { entryPoints?: { entryPointType?: string; uri?: string }[] }
  attendees?: { email?: string; displayName?: string; self?: boolean; resource?: boolean }[]
  attendeesOmitted?: boolean
}

const listError = "Could not load Google Calendar."
export class CalendarAccessExpired extends Error {
  constructor() { super("Google Calendar access expired.") }
}

function meetLink(value?: string) {
  if (!value || !URL.canParse(value)) return
  const url = new URL(value)
  if (url.origin === "https://meet.google.com" && !url.username && !url.password && url.pathname.length > 1) return url.href
}

function normalize(event: GoogleEvent, since: number): CalendarEvent | undefined {
  const start = Date.parse(event.start?.dateTime ?? "")
  if (!event.id || event.status === "cancelled" || !Number.isFinite(start) || start < since) return
  const meetUrl = meetLink(event.hangoutLink) || event.conferenceData?.entryPoints
    ?.filter(point => point.entryPointType === "video").map(point => meetLink(point.uri)).find(Boolean)
  if (!meetUrl) return
  const attendees: CalendarEvent["attendees"] = []
  const seen = new Set<string>()
  for (const guest of event.attendees ?? []) {
    const email = guest.email?.trim()
    if (!email || guest.self || guest.resource || seen.has(email.toLowerCase())) continue
    seen.add(email.toLowerCase())
    attendees.push({ email, name: guest.displayName?.trim() || email })
  }
  return { id: event.id, title: event.summary?.trim() ?? "", start: new Date(start).toISOString(), meetUrl,
    attendees, attendeesOmitted: event.attendeesOmitted === true }
}

type CalendarPage = { events: CalendarEvent[]; nextPageToken?: string }

export async function listCalendarEvents(token: string, pageToken: string | undefined, signal: AbortSignal): Promise<CalendarPage> {
  // Google requires the same query parameters when following an opaque provider cursor.
  const cursor = new URLSearchParams(pageToken)
  const timeMin = cursor.get("timeMin") || new Date().toISOString()
  const url = new URL("https://www.googleapis.com/calendar/v3/calendars/primary/events")
  url.search = new URLSearchParams({
    timeMin, singleEvents: "true", orderBy: "startTime", timeZone: "UTC", maxResults: "50",
    fields: "nextPageToken,items(id,summary,start/dateTime,status,hangoutLink,conferenceData/entryPoints(entryPointType,uri),attendees(email,displayName,self,resource),attendeesOmitted)",
  }).toString()
  const next = cursor.get("pageToken")
  if (next) url.searchParams.set("pageToken", next)
  try {
    const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal, cache: "no-store", credentials: "omit" })
    if (response.status === 401) throw new CalendarAccessExpired()
    if (!response.ok) throw new Error(listError)
    const page = await response.json() as { items?: GoogleEvent[]; nextPageToken?: string }
    const events = (page.items ?? []).map(event => normalize(event, Date.parse(timeMin))).filter(event => event !== undefined)
    return { events, nextPageToken: page.nextPageToken ? new URLSearchParams({ timeMin, pageToken: page.nextPageToken }).toString() : undefined }
  } catch (cause) {
    signal.throwIfAborted()
    if (cause instanceof CalendarAccessExpired) throw cause
    throw new Error(listError, { cause })
  }
}
