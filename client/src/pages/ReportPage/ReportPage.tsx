import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import { useTranslation } from "react-i18next"
import { displayError } from "../../platform/display-error.ts"
import { useState } from "react"
import { Link, useParams } from "react-router-dom"
import { Page } from "../../components/Page/Page"
import ui from "../../components/WorkspaceUI/ui.module.css"
import { ApiError } from "../../features/account/request"
import { useAccount } from "../../features/account/context"
import { useWorkspace } from "../../features/workspace/context"
import { type Meeting } from "../../features/meetings/model"
import { errorMessage, useApiResource } from "../../features/account/use-api-resource"
import { ParticipantObservation, type Observation, type SavedNote } from "./ParticipantObservations"
import { useReportHistory, type ReportHistory } from "./use-report-history"
import { ReportHints } from "./ReportHints"
import { ReportTranscript } from "./ReportTranscript"
import styles from "./ReportPage.module.css"
import { formatDay } from "../../platform/format-date"

type Commitment = { what: string; who: string | null; due_date: string | null; event_ids: number[]; speaker_ref?: { event_id: number; segment_index: number } }
type Report = {
  summary: string
  commitments: Commitment[]
  disputed_points: { text: string; quotes: { event_id: number; transcript: string }[] }[]
  goal_statuses: { goal_id: string; status: string; manual_status: string | null }[]
  important_moments: { event_id: number; transcript: string }[]
  follow_up_draft: string
  participant_observations?: Observation[]
  counterparty_behavior_observations?: string
}
type Job = { report_status: string; report?: Report; saved_behavior_notes?: SavedNote[]; updated_at?: string; confirmed_at?: string; error?: string }
const processing = (job: Job) => job.report_status === "processing"

const assessmentLabels: Record<string, string> = {
  achieved: "Achieved", partially_achieved: "Partially achieved", not_achieved: "Not achieved",
}

function Review({ report, meeting, confirmed, reload, commit, history }: { history: ReportHistory; report: Report; meeting: Meeting; confirmed: boolean; reload: () => void; commit: (job: Job) => void }) {
  const { t } = useTranslation()
  const { api } = useAccount()
  const { refresh } = useWorkspace()
  const base = `/api/meetings/${meeting.id}`
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState("")
  const [summaryEdit, setSummary] = useState<string>()
  const [followUpEdit, setFollowUp] = useState<string>()
  const summary = summaryEdit ?? report.summary
  const followUp = followUpEdit ?? report.follow_up_draft
  const [goalEdits, setGoalEdits] = useState<Record<string, string>>({})
  const [editedRows, setRows] = useState<Commitment[] | null>(null)
  const rows = editedRows?.map(row => {
    const ref = row.speaker_ref
    if (!ref) return row
    const linked = report.commitments.find(item => item.speaker_ref?.event_id === ref.event_id
      && item.speaker_ref.segment_index === ref.segment_index)
    return linked ? { ...row, who: linked.who } : { ...row, speaker_ref: undefined }
  }) ?? report.commitments
  function editRow(index: number, changes: Partial<Commitment>) {
    setRows(rows.map((item, i) => i === index ? {
      ...item, ...changes, ...(Object.hasOwn(changes, "who") && { speaker_ref: undefined }),
    } : item))
  }

  async function save(form: HTMLFormElement, confirm = false) {
    if (saving || !form.reportValidity()) return
    const fields = new FormData(form)
    setSaving(true)
    setNotice("")
    try {
      const saved = await api<Job>(base + "/report", { method: "PATCH", body: JSON.stringify({
        summary: fields.get("summary"), follow_up_draft: followUp, confirm,
        commitments: rows.map(row => row.speaker_ref ? { ...row, expected_who: row.who } : row),
        goal_statuses: report.goal_statuses.flatMap(({ goal_id }) => {
          const status = fields.get(goal_id)
          return status ? [{ goal_id, status }] : []
        }),
      }) })
      if (saved?.report) {
        commit(saved)
        setSummary(undefined)
        setFollowUp(undefined)
        setGoalEdits({})
      }
      setRows(current => current === editedRows ? null : current)
      setNotice(confirm ? t("Report confirmed.") : t("Changes saved."))
      if (!saved?.report) reload()
      void refresh().catch(() => {})
    } catch (cause) {
      setNotice(errorMessage(cause))
      if (cause instanceof ApiError && cause.status === 409) reload()
    } finally {
      setSaving(false)
    }
  }
  async function generate() {
    setSaving(true)
    try {
      const result = await api<{ follow_up_draft: string }>(base + "/follow-up-draft", { method: "POST" })
      setFollowUp(result.follow_up_draft)
      setNotice(t("New follow-up draft generated. Save to keep it."))
    } catch (cause) {
      setNotice(errorMessage(cause))
    } finally {
      setSaving(false)
    }
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(followUp)
      setNotice(t("Follow-up copied."))
    } catch {
      setNotice(t("Select the follow-up text and copy it."))
    }
  }
  return <form className={styles.stack} onSubmit={event => { event.preventDefault(); void save(event.currentTarget) }}>
    <section className={styles.card}>
      <h2><label htmlFor="report-summary">{t("Summary")}</label></h2>
      {!confirmed && <p>{t("Check the summary, agreements and speakers before confirming. Confirmation locks speaker assignments.")}</p>}
      <div className={styles.reviewActions}>
        <p className={styles.notice} data-confirmed={confirmed} role="status">{confirmed ? t("Report confirmed.") : t("Awaiting review.")}</p>
        {!confirmed && <button className={styles.primary} type="button" disabled={saving}
          onClick={event => { if (event.currentTarget.form) void save(event.currentTarget.form, true) }}>{t("Review and confirm")}</button>}
      </div>
      {notice && notice !== t("Report confirmed.") && <p role="status">{notice}</p>}
      <div className={styles.summaryEditor}>
        <span aria-hidden="true">{summary + " "}</span>
        <textarea id="report-summary" name="summary" required maxLength={2500} rows={1}
          value={summary} onChange={event => setSummary(event.target.value)} />
      </div>
    </section>
    <section className={styles.card}>
      <div className={styles.cardHeader}><h2><label htmlFor="report-followup">{t("Follow-up draft")}</label></h2>
        <span className={styles.badge}>{t("Draft")}</span></div>
      <textarea id="report-followup" className={styles.followUp} maxLength={4000} rows={5} value={followUp} onChange={event => setFollowUp(event.target.value)} />
      <div className={ui.actions}>
        <button className={`${ui.button} ${styles.primary}`} type="button" disabled={saving} onClick={() => void generate()}>{t("Generate follow-up")}</button>
        <button className={ui.button} type="button" disabled={!followUp} onClick={() => void copy()}>{t("Copy follow-up")}</button>
      </div>
    </section>
    <section className={styles.card}><h2>{t("Agreements")}</h2>
      {!rows.length && <p>{t("No agreements recorded.")}</p>}
      {rows.length > 0 && <div className={styles.agreements}><table>
        <thead><tr><th>{t("What")}</th><th>{t("Who")}</th><th>{t("Due")}</th><th aria-label={t("Remove agreement")} /></tr></thead>
        <tbody>{rows.map((row, index) => <tr key={index}>
          <td><input aria-label={t("What")} required maxLength={500} value={row.what} onChange={event => editRow(index, { what: event.target.value })} /></td>
          <td><input aria-label={t("Who")} maxLength={160} value={row.who ?? ""} onChange={event => editRow(index, { who: event.target.value || null })} /></td>
          <td><input aria-label={t("Due")} type="date" value={row.due_date ?? ""} onChange={event => editRow(index, { due_date: event.target.value || null })} /></td>
          <td><button type="button" className={styles.remove} title={t("Remove agreement")} aria-label={t("Remove agreement")} onClick={() => setRows(rows.filter((_, i) => i !== index))}>×</button></td>
        </tr>)}</tbody>
      </table></div>}
      <button type="button" className={ui.button} disabled={rows.length >= 12} onClick={() => setRows([...rows, { what: "", who: null, due_date: null, event_ids: [] }])}>{t("Add agreement")}</button>
    </section>
    <ReportHints history={history} />
    <section className={ui.card}><h2 className={ui.subheading}>{t("Doubtful claims")}</h2>
      {report.disputed_points.length ? <ul>{report.disputed_points.map((row, index) => <li key={index}>{row.text}{row.quotes.map(quote => <blockquote key={quote.event_id}>{quote.transcript}</blockquote>)}</li>)}</ul> : <p>{t("No claims flagged.")}</p>}
    </section>
    <section className={ui.card}><h2 className={ui.subheading}>{t("Saved moments")}</h2>
      {report.important_moments.length ? <ul>{report.important_moments.map(item => <li key={item.event_id}>{item.transcript}</li>)}</ul> : <p>{t("No saved moments.")}</p>}
    </section>
    {report.goal_statuses.length > 0 && <section className={ui.card}><h2 className={ui.subheading}>{t("Goals")}</h2>
      {report.goal_statuses.map((goal, index) => <div className={ui.field} key={goal.goal_id}>
        <strong>{meeting.goals[meeting.goalIds?.indexOf(goal.goal_id) ?? index] || t("Goal")}</strong>
        <span>{t("Assistant assessment")} · {t(assessmentLabels[goal.status] ?? "Unreviewed")}</span>
        <label className={ui.field}>{t("Your goal status")}
          <select className={ui.control} name={goal.goal_id} value={goalEdits[goal.goal_id] ?? goal.manual_status ?? ""}
            onChange={event => {
              const status = event.target.value
              setGoalEdits(current => ({ ...current, [goal.goal_id]: status }))
            }}>
            <option value="">{t("Unreviewed")}</option><option value="open">{t("Open")}</option><option value="in_progress">{t("In progress")}</option><option value="achieved">{t("Achieved")}</option>
          </select>
        </label>
      </div>)}
    </section>}
    <div className={ui.actions}>
      <button className={ui.button} type="submit" disabled={saving}>{t("Save changes")}</button>
    </div>
  </form>
}

function MeetingReport({ meeting }: { meeting: Meeting }) {
  const { t, i18n } = useTranslation()
  const { api } = useAccount()
  const path = `/api/meetings/${meeting.id}/report`
  const { value: job, error, reload, commit } = useApiResource<Job>(path, processing)
  const history = useReportHistory(meeting.id, !error && job?.report_status === "ready" && job.report ? job.confirmed_at || "review" : undefined, job?.updated_at)
  const [retrying, setRetrying] = useState(false)
  const [failure, setFailure] = useState("")
  async function retry() {
    setRetrying(true)
    setFailure("")
    try {
      await api(path + "/retry", { method: "POST" })
      reload()
    } catch (cause) {
      setFailure(errorMessage(cause))
    } finally {
      setRetrying(false)
    }
  }
  return <Page className={styles.page}>
    <header className={styles.header}><div><h1>{meeting.title}</h1><p>{meeting.date ? formatDay(meeting.date, i18n.language) : t("Meeting report")}
      {meeting.participants?.map((name, index) => <span key={meeting.participantIds?.[index] ?? index}>{index === 0 ? " · " : ", "}
        {meeting.participantIds?.[index] ? <Link to={`/people/${encodeURIComponent(meeting.participantIds[index])}`}>{name}</Link> : name}</span>)}</p></div>
      <Link className={ui.button} to={`/meetings/new?from=${encodeURIComponent(meeting.id)}`}>{t("Plan next meeting")}</Link></header>
    {error && <p role="alert">{error} <button className={ui.button} onClick={reload}>{t("Reload report")}</button></p>}
    {!error && !job && <LoadingStatus>{t("Loading report…")}</LoadingStatus>}
    {job?.report_status === "not_started" && <p>{t("The report will be available after the meeting ends.")} <Link to={`/meetings/${meeting.id}/live`}>{t("Open meeting")}</Link></p>}
    {job?.report_status === "processing" && <><LoadingStatus>{t("Preparing the report…")}</LoadingStatus><p>{t("Speaker review is available after generation.")}</p></>}
    {job?.report_status === "failed" && <p role="alert">{failure || displayError(job.error, "Could not generate the report.")} <button className={ui.button} disabled={retrying} onClick={() => void retry()}>{t("Retry report")}</button></p>}
    {!error && job?.report && <div className={styles.stack}>
      <Review history={history} report={job.report} meeting={meeting} confirmed={Boolean(job.confirmed_at)} reload={reload} commit={saved => commit(() => saved)} />
      {job.report.participant_observations ? <section className={ui.stack}>
        <h2 className={ui.subheading}>{t("Participant observations")}</h2>
        {!job.report.participant_observations.length && <p>{t("No participant observations suggested.")}</p>}
        {job.report.participant_observations.map(observation => <ParticipantObservation key={observation.person_id}
          observation={observation} savedText={job.saved_behavior_notes?.find(note => note.person_id === observation.person_id)?.text}
          path={path} reload={reload} />)}
      </section> : job.report.counterparty_behavior_observations && <section className={ui.card}>
        <h2 className={ui.subheading}>{t("Participant observations")}</h2><p>{job.report.counterparty_behavior_observations}</p>
      </section>}
      {job.confirmed_at && <p>{t("Speaker assignments are locked in the confirmed report.")}</p>}
      {job.report_status === "ready" && !job.confirmed_at && <ReportTranscript history={history} meeting={meeting} reloadReport={reload} />}
    </div>}
  </Page>
}

export function ReportPage() {
  const { t } = useTranslation()
  const { meetingId } = useParams()
  const { meetings } = useWorkspace()
  const meeting = meetings.find(item => item.id === meetingId)
  if (!meeting) return <Page><h1 className={ui.title}>{t("Meeting unavailable")}</h1><Link className={`${ui.button} ${ui.ghost}`} to="/meetings"><span aria-hidden="true">‹</span>{t("Back to meetings")}</Link></Page>
  return <MeetingReport key={meeting.id} meeting={meeting} />
}
