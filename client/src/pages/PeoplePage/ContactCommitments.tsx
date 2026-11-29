import { useState } from "react"
import { useTranslation } from "react-i18next"
import { Link } from "react-router-dom"
import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import { useApiResource } from "../../features/account/use-api-resource"
import { dateKey } from "../../features/meetings/model"
import styles from "./PeoplePage.module.css"

import { TelegramActionEvidence, type ActionEvidence } from "./TelegramActionEvidence"
import { formatDay } from "../../platform/format-date"

export type Commitment = {
  source?: "telegram" | "report"
  evidence?: ActionEvidence[]
  id: string
  what: string
  who: string | null
  due_date: string | null
  meeting_id: string | null
  status: "open" | "done" | "cancelled"
}

function CommitmentList({ items, contact, busy, complete }: { contact: string; items: Commitment[]; busy?: boolean; complete?: (id: string) => void }) {
  const { t, i18n } = useTranslation()
  return <ul className={styles.commitments}>{items.map(item => {
    const overdue = Boolean(complete && item.due_date && item.due_date < dateKey())
    const assignee = item.who?.trim()
    return <li key={item.id}>
      <div className={styles.itemTitle}>
        <strong>{item.what}</strong>
        {item.status === "done" && <span className={styles.commitmentStatus} data-status="done">{t("Done")}</span>}
        {item.status === "cancelled" && <span className={styles.commitmentStatus}>{t("Cancelled")}</span>}
        {item.due_date && <time dateTime={item.due_date} className={overdue ? styles.overdue : styles.due}>
          {t(overdue ? "Overdue since {{date}}" : "Due {{date}}", { date: formatDay(item.due_date, i18n.language) })}
        </time>}
      </div>
      <span>{assignee ? t("Assignee: {{name}}", { name: assignee }) : t("Assignee not specified")}</span>
      {item.source === "telegram" && <TelegramActionEvidence contact={contact} evidence={item.evidence} />}
      <div className={styles.itemFooter}>
        {item.meeting_id && <Link to={`/meetings/${encodeURIComponent(item.meeting_id)}/report`}>{t("Source report")}</Link>}
        {complete && <button className={styles.quiet} disabled={busy} onClick={() => complete(item.id)}>{t("Mark done")}</button>}
      </div>
    </li>
  })}</ul>
}

const historyPageSize = 25

function ClosedCommitmentsPage({ personId, contact, offset, onPage }: { contact: string; personId: string; offset: number; onPage: (offset: number) => void }) {
  const { t } = useTranslation()
  const { value, error, reload } = useApiResource<Commitment[]>(
    `/api/people/${encodeURIComponent(personId)}/commitments?status=closed&offset=${offset}&limit=${historyPageSize + 1}`, undefined, 30_000)
  return <>
    {error ? <p role="alert">{t(error)} <button className={styles.quiet} onClick={reload}>{t("Retry")}</button></p> :
      !value ? <LoadingStatus>{t("Loading…")}</LoadingStatus> :
      value.length ? <CommitmentList contact={contact} items={value.slice(0, historyPageSize)} /> : <p className={styles.muted}>{t("No closed commitments.")}</p>}
    {offset > 0 && <button className={styles.quiet} onClick={() => onPage(offset - historyPageSize)}>{t("Previous commitments")}</button>}
    {value && value.length > historyPageSize && <button className={styles.quiet} onClick={() => onPage(offset + historyPageSize)}>{t("Next commitments")}</button>}
  </>
}

export function ContactCommitments({ personId, contact, items, busy, complete, revision }: {
  contact: string; personId: string; items: Commitment[]; busy: boolean; complete: (id: string) => void; revision: number
}) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const [offset, setOffset] = useState(0)
  return <section className={styles.card} aria-labelledby="person-commitments">
    <h3 id="person-commitments">{t("Commitments")}</h3>
    {items.length ? <CommitmentList contact={contact} items={items} busy={busy} complete={complete} /> :
      <p className={styles.muted}>{t("No open commitments.")}</p>}
    <details className={styles.portraitEvidence} onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary>{t("Closed commitments")}</summary>
      {expanded && <ClosedCommitmentsPage contact={contact} key={`${revision}-${offset}`} personId={personId} offset={offset} onPage={setOffset} />}
    </details>
  </section>
}
