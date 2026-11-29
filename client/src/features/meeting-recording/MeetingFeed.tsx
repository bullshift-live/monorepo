import styles from "../../pages/LiveMeetingPage/LiveMeetingPage.module.css"
import { HintSources } from "./HintSources"
import { useTranslation } from "react-i18next"
import ui from "../../components/WorkspaceUI/ui.module.css"
import { liveRequestError } from "./live-request-error"
import { categoryLabels, groupLiveSegments, visibleFeedRows, interlocutorNumbers, type meetingTimeline } from "./meeting-timeline"
import { TranscriptSegment } from "./TranscriptSegment"
import type { Meeting } from "../meetings/model"
import type { useLiveSession } from "./use-live-session"

type Props = {
  timeline: ReturnType<typeof meetingTimeline>
  meeting: Meeting
  ready?: boolean
  ending?: boolean
  send?: ReturnType<typeof useLiveSession>["send"]
}

export function MeetingFeed({ timeline, ready, ending, send, meeting }: Props) {
  const { t } = useTranslation()
  const { results, marked, dismissed } = timeline
  const numbers = interlocutorNumbers(results)
  const rows = visibleFeedRows(results, dismissed)
  return <section className={styles.feed}>
    <h2 className={styles.feedTitle}>{t("Transcript and hints")}</h2>
    {send && <button className={ui.button} type="button" disabled={!ready || ending} onClick={() => send({ action: "next_hint" })}>{t("Request hint")}</button>}
    {rows.length ? rows.reverse().map(row => <article className={styles.turn} key={row.transcriptEventId ?? row.event_id}>
      {row.type === "request.error" && <p role="alert">{t(liveRequestError(row))}</p>}
      {row.text && <>
        {row.hint && <span className={styles.category} data-kind={row.hint.type}>{t(categoryLabels[row.hint.type] ?? "HINT")} · </span>}
        <p>{row.text}</p>
        {row.hint && <div className={styles.sources}><HintSources hint={row.hint} /></div>}
      </>}
      {!row.request_id?.startsWith("hint_") && (row.segments?.length ? groupLiveSegments(row.segments).map((segment, index) =>
        <TranscriptSegment key={index} segment={segment} meeting={meeting} number={segment.guest_tag && numbers.get(segment.guest_tag)} />) : row.transcript && <p><strong>{row.speaker === "user" ? t("You") : row.speaker === "other" ? t("Other speaker") : t("Unknown")} · </strong>{row.transcript}</p>)}
      {send && <div className={ui.actions}>
        {row.transcript && row.type === "response" && !row.request_id?.startsWith("hint_") &&
          <button className={ui.button} disabled={!ready || marked.has(row.event_id)} onClick={() => send({ action: "mark_moment", target_event_id: row.event_id })}>{marked.has(row.event_id) ? t("Moment saved") : t("Save moment")}</button>}
        {row.text && <button className={ui.button} disabled={!ready} onClick={() => send({ action: "dismiss_hint", target_event_id: row.event_id })}>{t("Dismiss hint")}</button>}
      </div>}
    </article>) : <p className={ui.muted}>{t("Hints appear here as the conversation progresses.")}</p>}
  </section>
}
