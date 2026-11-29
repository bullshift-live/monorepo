import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import { useTranslation } from "react-i18next"
import ui from "../../components/WorkspaceUI/ui.module.css"
import { HintSources } from "../../features/meeting-recording/HintSources"
import { categoryLabels, meetingTimeline } from "../../features/meeting-recording/meeting-timeline"
import type { ReportHistory } from "./use-report-history"
import styles from "./ReportPage.module.css"

export function ReportHints({ history }: { history: ReportHistory }) {
  const { t } = useTranslation()
  const hints = history.sessions?.flatMap(session => meetingTimeline(session.events).results
    .filter(row => row.type === "response" && row.text?.trim()))
    .sort((a, b) => a.event_id - b.event_id)
  return <section className={styles.card} aria-labelledby="report-lens-hints">
    <h2 id="report-lens-hints">{t("Lens hints")}</h2>
    {history.error && <p role="alert">{history.error} <button type="button" className={ui.button} onClick={history.reload}>{t("Retry")}</button></p>}
    {!history.error && !hints && <LoadingStatus>{t("Loading hints…")}</LoadingStatus>}
    {hints?.length === 0 && <p>{t("No retained hints.")}</p>}
    {hints?.map(row => <div className={styles.hint} key={row.event_id}>
      {row.transcript && !row.request_id?.startsWith("hint_") ? <p>{row.transcript}</p> :
        row.hint && <p>{t(categoryLabels[row.hint.type] ?? "HINT")}</p>}
      <div className={styles.evidence}><p>{row.text}</p>{row.hint && <HintSources hint={row.hint} expanded />}</div>
    </div>)}
  </section>
}
