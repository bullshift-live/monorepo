import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import { requiresSystemBrowser } from "../../platform/workspace-browser"
import { LinkedCalendarImport } from "./LinkedCalendarImport"
import { useApiResource } from "../account/use-api-resource"
import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Link, useNavigate } from "react-router-dom"
import { CalendarEventButton, CalendarImportLayout } from "./CalendarImportLayout"
import ui from "../../components/WorkspaceUI/ui.module.css"
import { useGlasses } from "../../platform/even-hub/context"
import { authorizeCalendar, prepareCalendarAuth } from "./authorization"
import { CalendarAccessExpired, listCalendarEvents, type CalendarEvent } from "./calendar"
import { useCalendarDraft } from "./draft"

const clientId = import.meta.env.VITE_GOOGLE_CALENDAR_CLIENT_ID?.trim() ?? ""

export function CalendarImport() {
  const { t } = useTranslation()
  const { value, error } = useApiResource<{ connected: boolean; configured?: boolean }>("/api/integrations/google-calendar/status")
  if (value?.connected) return <LinkedCalendarImport />
  if (value?.configured && !value.connected) return <CalendarImportLayout>
    <Link className={ui.button} to="/settings/integrations">{t("Connect Google Calendar")}</Link>
  </CalendarImportLayout>
  if (!value && !error) return <CalendarImportLayout><LoadingStatus>{t("Loading…")}</LoadingStatus></CalendarImportLayout>
  return <BrowserCalendarImport />
}

function BrowserCalendarImport() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { select } = useCalendarDraft()
  const glasses = useGlasses()
  const embedded = requiresSystemBrowser(Boolean(glasses))
  const [initialized, setInitialized] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [events, setEvents] = useState<CalendarEvent[]>([])
  const [authorized, setAuthorized] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [cursor, setCursor] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const token = useRef("")
  const lifetime = useRef<AbortController | null>(null)

  useEffect(() => {
    if (embedded || !clientId) return
    const controller = new AbortController()
    lifetime.current = controller
    void prepareCalendarAuth(controller.signal).then(() => {
      if (!controller.signal.aborted) setInitialized(true)
    }).catch(() => {
      if (!controller.signal.aborted) setError("Could not load Google Calendar.")
    })
    return () => { controller.abort(); token.current = ""; lifetime.current = null }
  }, [embedded, attempt])

  async function load() {
    const signal = lifetime.current?.signal
    if (!signal || busy) return
    setBusy(true)
    setError("")
    try {
      const access = token.current || await authorizeCalendar(clientId)
      if (signal.aborted) return
      token.current = access
      setAuthorized(true)
      const page = await listCalendarEvents(access, cursor, signal)
      if (signal.aborted) return
      setEvents(previous => [...new Map([...previous, ...page.events].map(event => [event.id, event])).values()])
      setCursor(page.nextPageToken)
      setLoaded(true)
    } catch (cause) {
      if (signal.aborted) return
      if (cause instanceof CalendarAccessExpired) {
        token.current = ""
        setAuthorized(false)
        setEvents([])
        setLoaded(false)
        setCursor(undefined)
      }
      setError(cause instanceof Error ? cause.message : "Could not load Google Calendar.")
    } finally {
      if (!signal.aborted) setBusy(false)
    }
  }

  const actionLabel = t(authorized ? cursor ? "Load more" : "Retry" : "Connect Google Calendar")
  return <CalendarImportLayout>
    {embedded ? <p>{t("Open this workspace in your system browser to import a meeting. Saved meetings also appear here.")}</p>
      : !clientId ? <p role="status">{t("Google Calendar import is not configured.")}</p>
      : <section className={ui.stack}>
        {error && <p className={ui.error} role="alert">{t(error)}</p>}
        {!initialized && error ? <button className={ui.button} onClick={() => { setError(""); setAttempt(value => value + 1) }}>{t("Retry")}</button>
          : (!loaded || cursor) && <button className={ui.button} disabled={busy || !initialized} onClick={() => void load()}>
            {busy || !initialized ? <LoadingStatus inline>{actionLabel}</LoadingStatus> : actionLabel}</button>}
        {loaded && !events.length && <p role="status">{t("No upcoming Google Meet events on this page.")}</p>}
        {events.map(event => <CalendarEventButton key={event.id} title={event.title} start={event.start} onClick={() => {
          select(event)
          void navigate("/meetings/new?import=google")
        }} />)}
      </section>}
  </CalendarImportLayout>
}
