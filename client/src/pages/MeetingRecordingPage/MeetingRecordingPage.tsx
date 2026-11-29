import { translateStatus } from "../../i18n"
import { useTranslation } from "react-i18next"
import { useCallback, useRef, type SubmitEvent } from "react"
import { useMeetingRecording, type RecordingPhase } from "../../features/meeting-recording/use-meeting-recording"
import { Page } from "../../components/Page/Page"
import styles from "./MeetingRecordingPage.module.css"

const actionLabel: Record<RecordingPhase, string> = {
  "connecting-device": "Start recording",
  idle: "Start recording",
  starting: "Connecting…",
  recording: "Stop recording",
  stopping: "Finishing…",
  retry: "Retry delivery",
  "mic-error": "Stop microphone",
  closed: "Closed",
}

export function MeetingRecordingPage({ simulator }: { simulator: boolean }) {
  const { t } = useTranslation()
  const form = useRef<HTMLFormElement>(null)
  const submitFromGlasses = useCallback(() => form.current?.requestSubmit(), [])
  const { phase, message, activate } = useMeetingRecording(simulator, submitFromGlasses)

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const meetingId = fields.get("meetingId")
    const token = fields.get("token")
    activate(typeof meetingId === "string" ? meetingId.trim() : "", typeof token === "string" ? token.trim() : "")
  }

  const active = phase === "idle" || phase === "recording" || phase === "retry" || phase === "mic-error"

  return (
    <Page workspace={false} className={styles.page}>
      <h1 className={styles.title}>{t("Meeting audio")}</h1>
      <form ref={form} onSubmit={submit}>
        <label className={styles.field}>
          {t("Meeting ID")}
          <input className={styles.input} id="meeting-id" name="meetingId" required spellCheck={false} autoComplete="off" disabled={phase !== "idle"} />
        </label>
        <label className={styles.field}>
          {t("Access token")}
          <input className={styles.input} id="token" name="token" type="password" required autoComplete="off" disabled={phase !== "idle"} />
        </label>
        <button className={styles.submit} type="submit" disabled={!active}>{t(actionLabel[phase])}</button>
      </form>
      <p role="status">{translateStatus(message)}</p>
    </Page>
  )
}
