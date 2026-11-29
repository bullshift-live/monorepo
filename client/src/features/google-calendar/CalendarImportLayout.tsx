import type { ReactNode } from "react"
import { Link } from "react-router-dom"
import { useTranslation } from "react-i18next"
import { Page } from "../../components/Page/Page"
import styles from "./CalendarImport.module.css"
import { formatDateTime, formatDay } from "../../platform/format-date"

export function CalendarImportLayout({ children }: { children: ReactNode }) {
  const { t } = useTranslation()
  return <Page workspace={false} className={styles.page}>
    <header className={styles.header}>
      <h1>{t("Import from Google")}</h1>
      <Link to="/meetings">{t("Cancel")}</Link>
    </header>
    {children}
  </Page>
}

export function CalendarEventButton({ title, start, allDay, disabled, onClick }: {
  title: string | null; start: string; allDay?: boolean; disabled?: boolean; onClick: () => void
}) {
  const { t, i18n } = useTranslation()
  return <button type="button" className={styles.event} disabled={disabled} onClick={onClick}>
    <strong>{title || t("Untitled meeting")}</strong>
    <time dateTime={start}>{allDay ? formatDay(start.slice(0, 10), i18n.language) : formatDateTime(start, i18n.language)}</time>
  </button>
}
