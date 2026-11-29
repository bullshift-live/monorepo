import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { Link, useNavigate } from "react-router-dom"
import { CalendarEventButton, CalendarImportLayout } from "./CalendarImportLayout"
import ui from "../../components/WorkspaceUI/ui.module.css"
import { useAccount } from "../account/context"
import { errorMessage } from "../account/use-api-resource"
import { useWorkspace } from "../workspace/context"

type Event = { id: string; title: string | null; start: string; all_day: boolean }
type Result = { status: string; events: Event[]; time_min: string; time_max: string; next_page_token: string | null }

export function LinkedCalendarImport() {
  const { t } = useTranslation()
  const { api } = useAccount()
  const { refresh } = useWorkspace()
  const navigate = useNavigate()
  const [events, setEvents] = useState<Event[]>([])
  const [query, setQuery] = useState("")
  const [next, setNext] = useState("")
  const [loading, setLoading] = useState(true)
  const [retry, setRetry] = useState(0)
  const [selecting, setSelecting] = useState(false)
  const [error, setError] = useState("")
  useEffect(() => {
    const controller = new AbortController()
    void api<Result>("/api/integrations/google-calendar/events" + query, { signal: controller.signal }).then(page => {
      if (controller.signal.aborted) return
      if (page.status !== "ready") throw new Error(page.status === "reauthorization_required" ? "Reconnect Google Calendar" : "Could not load Google Calendar.")
      setEvents(previous => [...new Map([...previous, ...page.events].map(event => [event.id, event])).values()])
      setNext(page.next_page_token ? "?" + new URLSearchParams({ page_token: page.next_page_token, time_min: page.time_min, time_max: page.time_max }).toString() : "")
    }).catch(cause => { if (!controller.signal.aborted) setError(errorMessage(cause)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [api, query, retry])
  async function select(event: Event) {
    setSelecting(true)
    setError("")
    try {
      const draft = await api<{ meeting_id: string }>("/api/integrations/google/calendar/select", {
        method: "POST", body: JSON.stringify({ event_id: event.id }),
      })
      await refresh()
      void navigate("/meetings/" + draft.meeting_id + "/edit")
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setSelecting(false) }
  }
  return <CalendarImportLayout>
    <div className={ui.stack}>
      {events.map(event => <CalendarEventButton key={event.id} title={event.title} start={event.start} allDay={event.all_day} disabled={selecting}
        onClick={() => void select(event)} />)}
      {!events.length && !loading && !error && <p>{t("No upcoming events.")}</p>}
      {next && !loading && <button className={ui.button} onClick={() => { setLoading(true); setError(""); setQuery(next) }}>{t("Load more")}</button>}
      {loading && <LoadingStatus>{t("Loading…")}</LoadingStatus>}
      {error && <p role="alert">{t(error)} <Link to="/settings/integrations">{t("Integrations")}</Link>{" "}
        <button className={ui.button} onClick={() => { setLoading(true); setError(""); setRetry(n => n + 1) }}>{t("Retry")}</button></p>}
    </div>
  </CalendarImportLayout>
}
