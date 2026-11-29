import { useState } from "react"
import { useTranslation } from "react-i18next"
import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import ui from "../../components/WorkspaceUI/ui.module.css"
import { useAccount } from "../../features/account/context"
import { errorMessage } from "../../features/account/use-api-resource"
import { interlocutorNumbers } from "../../features/meeting-recording/meeting-timeline"
import { TranscriptSegment } from "../../features/meeting-recording/TranscriptSegment"
import type { SpokenSegment } from "../../features/meeting-recording/use-live-session"
import type { Meeting } from "../../features/meetings/model"
import { reportSessionsPath, type ReportHistory } from "./use-report-history"
import { formatDateTime } from "../../platform/format-date"

function groupKey(segment: SpokenSegment) {
  if (!segment.guest_tag || segment.speaker_reviewed || segment.speaker === "user" || !segment.transcript.trim()) return
  return `${segment.guest_tag}/${segment.person_id ?? ""}`
}

function SpeakerEditor({ meeting, segment, groupCount, assign }: {
  meeting: Meeting; segment: SpokenSegment; groupCount: number
  assign: (personId: string, groupCount?: number) => Promise<void>
}) {
  const { t } = useTranslation()
  const [choice, select] = useState(segment.person_id ?? "")
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")
  async function save(count?: number) {
    setPending(true)
    setError("")
    try { await assign(choice, count) }
    catch (cause) { setError(errorMessage(cause)) }
    finally { setPending(false) }
  }
  const enabled = choice && choice !== segment.person_id && !pending
  return <div>
    <label className={ui.field}>{t("Assign speaker")}
      <select className={ui.control} value={choice} disabled={pending} onChange={event => select(event.target.value)}>
        <option disabled value="">{t("Select participant")}</option>
        {meeting.participantIds?.map((id, i) => <option value={id} key={id}>{meeting.participants?.[i] ?? id}</option>)}
      </select>
    </label>
    <div className={ui.actions}>
      <button className={ui.button} type="button" disabled={!enabled} onClick={() => void save()}>{t("Apply to this segment")}</button>
      {groupCount > 1 && <button className={ui.button} type="button" disabled={!enabled} onClick={() => void save(groupCount)}>
        {t("Apply to {{number}} guest segments", { number: groupCount })}
      </button>}
    </div>
    {error && <p role="alert">{error}</p>}
  </div>
}

export function ReportTranscript({ meeting, reloadReport, history }: {
  meeting: Meeting; reloadReport: () => void; history: ReportHistory
}) {
  const { t, i18n } = useTranslation()
  const { api } = useAccount()
  const [open, setOpen] = useState(false)
  async function assign(sessionId: string, eventId: number, index: number, personId: string, expected: string | null, count?: number) {
    try {
      await api(reportSessionsPath(meeting.id) + "/" + encodeURIComponent(sessionId) + "/speaker-labels", {
        method: "PATCH", body: JSON.stringify({ event_id: eventId, segment_index: index, person_id: personId,
          expected_person_id: expected, ...(count && { scope: "guest", expected_count: count }) }),
      })
    } finally {
      reloadReport()
      history.reload()
    }
  }
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{t("Review transcript speakers")}</summary>
    {open && <>
      {history.error && <p role="alert">{history.error} <button type="button" className={ui.button} onClick={history.reload}>{t("Retry")}</button></p>}
      {!history.error && !history.sessions && <LoadingStatus>{t("Loading transcript…")}</LoadingStatus>}
      {history.sessions?.length === 0 && <p>{t("No retained transcript.")}</p>}
      {history.sessions?.map(session => {
        const rows = session.events.filter(row => row.type === "transcript.final" && (row.segments?.length || row.transcript))
        const numbers = interlocutorNumbers(rows)
        const counts = new Map<string, number>()
        for (const row of rows) for (const segment of row.segments ?? []) {
          const key = groupKey(segment)
          if (key) counts.set(key, (counts.get(key) ?? 0) + 1)
        }
        return <section key={session.session_id} className={ui.card}>
          <h3 className={ui.subheading}>{formatDateTime(session.created_at, i18n.language)}</h3>
          {rows.length === 0 && <p>{t("No retained transcript.")}</p>}
          {rows.map(row => <div key={row.event_id}>{row.segments?.length
            ? row.segments.map((segment, index) => <div key={index}>
              <TranscriptSegment segment={segment} meeting={meeting} number={segment.guest_tag && numbers.get(segment.guest_tag)} />
              {segment.speaker !== "user" && Boolean(meeting.participantIds?.length) && <SpeakerEditor
                key={segment.person_id ?? ""} meeting={meeting} segment={segment} groupCount={counts.get(groupKey(segment) ?? "") ?? 0}
                assign={(personId, count) => assign(session.session_id, row.event_id, index, personId, segment.person_id ?? null, count)} />}
            </div>) : <p>{row.transcript}</p>}</div>)}
        </section>
      })}
    </>}
  </details>
}
