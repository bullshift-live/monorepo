import { useTranslation } from "react-i18next"
import { Link, useParams } from "react-router-dom"
import { Page } from "../../components/Page/Page"
import ui from "../../components/WorkspaceUI/ui.module.css"
import { useWorkspace } from "../../features/workspace/context"
import { useGlasses } from "../../platform/even-hub/context"
import { VoiceMeetingPanel } from "../../features/meeting-recording/VoiceMeetingPanel"
import type { Meeting } from "../../features/meetings/model"
import { MeetingFeed } from "../../features/meeting-recording/MeetingFeed"
import { meetingTimeline } from "../../features/meeting-recording/meeting-timeline"
import { useLiveSession } from "../../features/meeting-recording/use-live-session"
import { LiveHeader } from "../../features/meeting-recording/LiveHeader"
import styles from "./LiveMeetingPage.module.css"
import { translateStatus } from "../../i18n"

export function LiveMeetingPage() {
  const { t } = useTranslation()
  const { meetingId } = useParams()
  const { meetings } = useWorkspace()
  const meeting = meetings.find(item => item.id === meetingId)
  if (!meeting) return <Page><h1>{t("Meeting unavailable")}</h1><Link className={`${ui.button} ${ui.ghost}`} to="/meetings"><span aria-hidden="true">‹</span>{t("Back to meetings")}</Link></Page>
  if (meeting.status === "Finished") return <Page><h1>{t("Meeting ended")}</h1><Link to={`/meetings/${meeting.id}/report`}>{t("Open report")}</Link></Page>
  return <LiveMeeting key={meeting.id} meeting={meeting} />
}

function LiveMeeting({ meeting }: { meeting: Meeting }) {
  const { t } = useTranslation()
  const live = useLiveSession(meeting.id)
  const glasses = useGlasses()
  if (glasses) return <VoiceMeetingPanel meeting={meeting} glasses={glasses} live={live} />
  const timeline = meetingTimeline(live.events)
  const guidance = <p className={styles.help}>{t("Connect your glasses and open this meeting in Even Hub to record.")}</p>
  return <Page className={styles.page}>
    <div className={styles.stage} data-live-meeting>
      <LiveHeader meeting={meeting} active={live.ready} status={live.ready ? t("Watching live") : live.error ? t("Connection interrupted") : t("Connecting to live session…")} />
      {live.error && <p role="alert">{translateStatus(live.error)} <button className={ui.button} onClick={live.reconnect}>{t("Reconnect")}</button></p>}
      {timeline.results.length > 0 ? <MeetingFeed timeline={timeline} meeting={meeting} ready={live.ready} /> :
        <div className={styles.intro}><p>{t("Hints appear here as the conversation progresses.")}</p>{guidance}</div>}
      <Link className={styles.primary} to={`/meetings/${meeting.id}`}>{t("Back to meeting brief")}</Link>
    </div>
    {timeline.results.length > 0 && guidance}
  </Page>
}
