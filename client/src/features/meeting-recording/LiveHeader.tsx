import type { ReactNode } from "react"
import { participantNames, type Meeting } from "../meetings/model"
import styles from "../../pages/LiveMeetingPage/LiveMeetingPage.module.css"

export function LiveHeader({ meeting, status, active }: { meeting: Meeting; status: ReactNode; active: boolean }) {
  const names = participantNames(meeting).join(", ")
  return <header className={styles.header}>
    <div><h1>{names || meeting.title}</h1>
      <p>{[names && meeting.title, meeting.time].filter(Boolean).join(" · ")}</p></div>
    <span role="status" className={styles.badge} data-active={active}>{status}</span>
  </header>
}
