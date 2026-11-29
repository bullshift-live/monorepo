import { useTranslation } from "react-i18next"
import styles from "./PeoplePage.module.css"
import { formatDateTime } from "../../platform/format-date"

export type ActionEvidence = { message_id: number; quote: string; actor: "owner" | "contact"; sent_at: string }

export function TelegramActionEvidence({ evidence, contact }: { evidence?: ActionEvidence[]; contact: string }) {
  const { t, i18n } = useTranslation()
  if (!evidence?.length) return null
  return <details className={styles.portraitEvidence}>
    <summary>{t("Telegram messages")}</summary>
    {evidence.map(ref => <blockquote key={`${ref.message_id}:${ref.quote}`}>
      <p>{ref.quote}</p>
      <footer><strong>{ref.actor === "owner" ? t("You") : contact}</strong>{" · "}
        <time dateTime={ref.sent_at}>{formatDateTime(ref.sent_at, i18n.language)}</time>
      </footer>
    </blockquote>)}
  </details>
}
