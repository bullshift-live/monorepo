import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import styles from "./MeetingBriefPage.module.css"
import { MeetingDetailMaterials } from "../../features/meeting-materials/MeetingMaterials"
import { useTranslation } from "react-i18next"
import { displayError } from "../../platform/display-error.ts"
import { webUrl } from "../../features/gbrain/connections"
import { useState } from "react"
import { Link, useNavigate, useParams } from "react-router-dom"
import { Page } from "../../components/Page/Page"
import ui from "../../components/WorkspaceUI/ui.module.css"
import { useAccount } from "../../features/account/context"
import { useWorkspace } from "../../features/workspace/context"
import { participantNames, type Meeting } from "../../features/meetings/model"
import { errorMessage, useApiResource } from "../../features/account/use-api-resource"
import { formatDay } from "../../platform/format-date"

const sourceStatuses = {
  ready: "Used in search", empty: "No matching documents", timeout: "Search timed out",
  unavailable: "Unavailable", unsupported: "Search unsupported", error: "Search failed",
} as const

const sections = {
  key_arguments: "Your arguments",
  expected_objections: "Expect to hear",
  questions: "Questions to ask",
  red_lines: "Red lines",
} as const
type Section = keyof typeof sections
type Source = { id: string; url?: string; server_name?: string; title?: string; source_title?: string; locator?: string; excerpt?: string }
type Briefing = Record<Section, { text: string; source_ids: string[] }[]> & { sources: Source[]; source_statuses?: { connection_id: string; server_name: string; status: keyof typeof sourceStatuses; connection_status?: string }[] }
type Job = { status: string; briefing?: Briefing; error?: string }
const processing = (job: Job) => job.status === "processing"

function Brief({ meeting }: { meeting: Meeting }) {
  const { t, i18n } = useTranslation()
  const base = `/meetings/${meeting.id}`
  const endpoint = "/api" + base
  const { api } = useAccount()
  const { refresh } = useWorkspace()
  const navigate = useNavigate()
  const [changing, setChanging] = useState(false)
  const [actionError, setActionError] = useState("")
  const { value: job, error, reload } = useApiResource<Job>(endpoint + "/briefing", processing)
  const [starting, setStarting] = useState(false)
  const [failure, setFailure] = useState("")
  const busy = starting || job?.status === "processing"
  const brief = job?.briefing
  const participants = participantNames(meeting)

  async function changeMeeting(action: "end" | "delete") {
    const deleting = action === "delete"
    if (!window.confirm(deleting ? t("Delete “{{title}}” and its data?", { title: meeting.title }) : t("End this meeting and generate its report?"))) return
    setChanging(true)
    setActionError("")
    try {
      if (deleting) {
        await api(endpoint, { method: "DELETE" })
        await refresh()
        void navigate("/meetings", { replace: true })
      } else {
        await api(endpoint + "/end", { method: "POST" })
        void navigate(base + "/report")
        void refresh().catch(() => {})
      }
    } catch (cause) {
      setActionError(errorMessage(cause))
    } finally {
      setChanging(false)
    }
  }

  async function prepare() {
    setStarting(true)
    setFailure("")
    try {
      await api(endpoint + "/prepare", { method: "POST" })
      reload()
    } catch (cause) {
      setFailure(errorMessage(cause))
    } finally {
      setStarting(false)
    }
  }

  const schedule = meeting.date
    ? [formatDay(meeting.date, i18n.language), meeting.time].filter(Boolean).join(", ")
    : t("Unscheduled")
  const statusMessage = failure || error || (job?.error && displayError(job.error, "Could not prepare the brief.")) ||
    (busy ? t("Preparing your brief…") : !job ? t("Loading…") : !brief ? t("Ready to prepare.") : t("Brief ready."))

  return <Page workspace={false} className={styles.page}><div className={styles.content}>
    <header className={styles.header}>
      <Link className={styles.back} to="/meetings">← {t("Meetings")}</Link>
      <div className={styles.heading}>
        <div><h1>{meeting.title}</h1><p>{[schedule, participants.join(", "), t(meeting.type)].filter(Boolean).join(" · ")}</p></div>
        <div className={styles.actions}>
          {meeting.status === "Finished"
            ? <Link className={styles.primary} to={base + "/report"}>{t("Open report")}</Link>
            : <><Link className={styles.primary} to={base + "/live"}>{t("Open voice meeting")}</Link>
              <Link className={styles.button} to={base + "/edit"}>{t("Edit")}</Link></>}
        </div>
      </div>
    </header>
    {meeting.context && <p className={styles.lead}>{meeting.context}</p>}
    {meeting.calendarIssue && <p className={styles.issue} role="status">{t(meeting.calendarIssue === "cancelled" ? "Cancelled in Google Calendar" : "Time changed in Google Calendar")} {meeting.calendarIssue === "schedule_conflict" && meeting.calendarScheduledAt && new Date(meeting.calendarScheduledAt).toLocaleString(i18n.language)}</p>}
    <div className={styles.stack}>
      <section className={styles.card}><h2 className={styles.subheading}>{t("Goals")}</h2>
        {meeting.goals.length ? <ol>{meeting.goals.map((goal, index) => <li key={index}>{goal}</li>)}</ol> : <p>{t("No goals set.")}</p>}
      </section>
      <section className={styles.card}><h2 className={styles.subheading}>{t("Meeting brief")}</h2>
        <div className={styles.prepare}>
          {!failure && !error && !job?.error && (busy || !job)
            ? <LoadingStatus>{statusMessage}</LoadingStatus>
            : <p role="status" className={brief && !failure && !error && !job?.error ? styles.ready : styles.status}>{statusMessage}</p>}
          {error ? <button className={styles.button} onClick={reload}>{t("Reload brief")}</button> :
            <button className={styles.button} disabled={!job || busy} onClick={() => void prepare()}>{brief ? t("Regenerate brief") : t("Prepare brief")}</button>}
        </div>
      </section>
      {Boolean(brief?.source_statuses?.length) && <section className={styles.card}>
        <h2 className={styles.subheading}>{t("GBrain search results")}</h2>
        <ul>{brief?.source_statuses?.map(row => <li key={row.connection_id}>{row.server_name} · {t(sourceStatuses[row.status])}
          {row.connection_status === "reauthorization_required" && <> · <Link to="/settings">{t("Reconnect in Settings")}</Link></>}
        </li>)}</ul>
      </section>}
      {brief && (Object.keys(sections) as Section[]).map(key => <section className={styles.card} key={key}>
        <h2 className={styles.subheading}>{t(sections[key])}</h2>
        {brief[key].length ? <ul>{brief[key].map((item, index) => <li key={index}>{item.text}
          {item.source_ids.map(id => {
            const source = brief.sources.find(row => row.id === id)
            const href = source?.url && webUrl(source.url, true)
            return source && <details className={styles.citation} key={id}><summary>{[source.server_name, source.title || source.locator || id].filter(Boolean).join(" · ")}</summary>
              {source.source_title && <small>{[source.source_title, source.locator].filter(Boolean).join(" · ")}</small>}
              <p>{source.excerpt || source.locator || id}</p>
              {href && <a href={href} target="_blank" rel="noopener noreferrer">{t("Open source document")}</a>}
            </details>
          })}
        </li>)}</ul> : <p>{t("No items in this section.")}</p>}
      </section>)}
      <section className={styles.card}><h2 className={styles.subheading}>{t("Materials")}</h2>
        <MeetingDetailMaterials meetingId={meeting.id} readOnly={meeting.status !== "Draft"} />
      </section>
    </div>
    <footer className={styles.footer}>
      {meeting.status !== "Finished" && <button className={`${styles.button} ${styles.danger}`} disabled={changing} onClick={() => void changeMeeting("end")}>{t("End meeting")}</button>}
      <button className={styles.button} disabled={changing} onClick={() => void changeMeeting("delete")}>{t("Delete meeting")}</button>
      {actionError && <p role="alert">{actionError}</p>}
    </footer>
  </div></Page>
}

export function MeetingBriefPage() {
  const { t } = useTranslation()
  const { meetingId } = useParams()
  const { meetings } = useWorkspace()
  const meeting = meetings.find(item => item.id === meetingId)
  if (!meeting) return <Page><h1 className={ui.title}>{t("Meeting unavailable")}</h1><Link className={`${ui.button} ${ui.ghost}`} to="/meetings"><span aria-hidden="true">‹</span>{t("Back to meetings")}</Link></Page>
  return <Brief key={meeting.id} meeting={meeting} />
}
