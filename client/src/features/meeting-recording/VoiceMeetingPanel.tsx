import { useState } from "react"
import { translateStatus } from "../../i18n"
import { useTranslation } from "react-i18next"
import { Link } from "react-router-dom"
import { Page } from "../../components/Page/Page"
import ui from "../../components/WorkspaceUI/ui.module.css"
import { type Meeting } from "../meetings/model"
import type { Glasses } from "../../platform/even-hub/context"
import { useMeetingCapture } from "./use-meeting-capture"
import { useApiResource } from "../account/use-api-resource"
import { LiveHeader } from "./LiveHeader"
import styles from "../../pages/LiveMeetingPage/LiveMeetingPage.module.css"
import { MeetingFeed } from "./MeetingFeed"
import type { LiveSession } from "./use-live-session"

export function VoiceMeetingPanel({ meeting, glasses, live }: { meeting: Meeting; glasses: Glasses; live: LiveSession }) {
  const { t, i18n } = useTranslation()
  const readingLanguage = i18n.resolvedLanguage === "ru" ? "ru" : "en"
  const { value: prompt } = useApiResource<{
    language?: "en" | "ru"
    text: string
    has_profile: boolean
    can_save_profile: boolean
  }>(`/api/me/speaker-profile/reading-prompt?language=${readingLanguage}`)
  const { testAvailable,testBusy,testStatus,startTest, events, timeline, ready, error, reconnect, send, phase, ending, calibrating,
    calibration, accountSaved, busy, ended, message, clock, displayFailed, activate, recordCalibration, stopCalibration, endMeeting } = useMeetingCapture({
      meeting, glasses, live, hasVoiceProfile: prompt?.has_profile,
    })
  const { latestTurn } = timeline
  const recording = phase === "recording" && !calibrating
  const setup = phase === "idle" && !timeline.results.length
  const feed = <MeetingFeed {...{ timeline, ready, ending, send, meeting }} />
  const instruction = t("Start once. Speech is sent automatically during pauses while the microphone stays on.")
  const endButton = <button className={styles.danger} type="button" disabled={busy || phase !== "idle"} onClick={() => void endMeeting()}>{t("End meeting")}</button>
  const readingText = (prompt?.language ?? "ru") === readingLanguage ? prompt?.text : undefined
  const [saveToAccount, setSaveToAccount] = useState(false)
  const [editProfile, setEditProfile] = useState(false)
  const hasProfile = accountSaved || prompt?.has_profile
  const calibrationControls = <section className={ui.card}>
    <h2 className={ui.subheading}>{t("Calibrate my voice")}</h2>
    {hasProfile && <p>{t("Your voice profile is ready for future meetings.")}</p>}
    {hasProfile && !editProfile && !calibrating ? <button className={ui.button} type="button" onClick={() => { setSaveToAccount(false); setEditProfile(true) }}>{t("Record another sample")}</button> : <>
    <p>{t("Read aloud in your usual voice. You can stop early. Recording stops after one minute.")}</p>
    <p lang={readingLanguage}>{readingText || t("Tomorrow morning I will check the delivery time, call my colleague and confirm where we should meet.")}</p>
    {prompt?.can_save_profile && <label><input type="checkbox" checked={saveToAccount} disabled={calibrating || busy}
      onChange={event => setSaveToAccount(event.target.checked)} /> {t(hasProfile ? "Replace my saved voice profile" : "Save my voice for future meetings")}</label>}
    {calibrating && <p>{clock} / 01:00</p>}
    <button className={ui.button} type="button" disabled={busy || ended || (!calibrating && (phase !== "idle" || !ready))}
      onClick={calibrating ? stopCalibration : () => recordCalibration(saveToAccount)}>
      {calibrating ? phase === "mic-error" ? t("Retry microphone stop") : t("Save voice sample") : t("Calibrate my voice")}
    </button></>}
  </section>
  return <Page className={styles.page}>
    <div className={styles.stage} data-live-meeting>
      <LiveHeader meeting={meeting} active={recording} status={<>{calibrating && phase === "recording" ? t("Recording voice sample…") : ready || calibration ? message : t("Connecting to live session…")}{recording && ` · ${clock}`}</>} />
      {displayFailed && <p role="alert">{t("Glasses display unavailable")}</p>}
      {error && <p role="alert">{translateStatus(error)} <button type="button" className={ui.button} onClick={reconnect}>{t("Reconnect")}</button></p>}
      {setup || calibrating ? <div className={styles.intro}>
        {meeting.goals.length > 0 && <p>{meeting.goals[0]}</p>}
        <p className={styles.help}>{instruction}</p>
        {calibrationControls}
      </div> : feed}
      <p className={styles.help}>{t("Keep Bullshift open on your glasses while recording. You can minimize Even on your phone.")}</p>
      {testAvailable && <div>
        {phase==="idle" && <button type="button" className={styles.primary} disabled={!ready || busy || ended || testBusy} onClick={()=>void startTest()}>{t("Start test recording")}</button>}
        {testStatus && <p role="status">{testStatus}</p>}
      </div>}
      <div className={styles.controls}>
        <button className={styles.primary} type="button" onClick={activate} disabled={calibrating || busy || ended || (phase === "idle" && !ready)}>
          {!calibrating && (phase === "recording" || phase === "mic-error") ? t("Stop listening") : phase === "retry" ? t("Retry delivery") : t("Start recording")}
        </button>
        {!setup && endButton}
      </div>
    </div>
    <div className={styles.extra}>
      {!setup && !calibrating && calibrationControls}
      {setup && endButton}
      {setup && feed}
      <section className={ui.card}><h2 className={ui.subheading}>{t("Goals")}</h2>
        {meeting.goals.map((goal, index) => {
          const goalId = meeting.goalIds?.[index]
          const update = events.filter(row => row.action === "set_goal_status" && row.goal_id === goalId).at(-1)
          const status = update?.goal_status ?? (meeting.completedGoals?.includes(index) ? "achieved" : "open")
          return <label key={goalId || index} className={ui.field}>{goal}
            <select className={ui.control} disabled={!ready || !latestTurn || !goalId} value={status}
              onChange={event => send({ action: "set_goal_status", goal_id: goalId, target_event_id: latestTurn?.event_id, status: event.target.value })}>
              <option value="open">{t("Open")}</option><option value="in_progress">{t("In progress")}</option><option value="achieved">{t("Achieved")}</option>
            </select></label>
        })}
      </section>
      <Link className={`${ui.button} ${ui.ghost}`} to="/meetings"><span aria-hidden="true">‹</span>{t("Back to meetings")}</Link>
    </div>
  </Page>
}
