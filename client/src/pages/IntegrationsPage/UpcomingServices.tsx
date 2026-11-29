import { useTranslation } from "react-i18next"
import styles from "./IntegrationsPage.module.css"

const services = [
  ["ME", "Google Meet", "Call transcripts"],
  ["ZM", "Zoom", "Call transcripts"],
  ["MT", "Microsoft Teams", "Call transcripts"],
  ["SL", "Slack", "Messages in chosen channels"],
  ["WA", "WhatsApp", "Chosen chats"],
  ["OL", "Outlook", "Threads with a person"],
  ["CF", "Confluence", "Specs and meeting notes"],
  ["SP", "SharePoint", "Documents"],
  ["JI", "Jira", "Scope changes, deadlines"],
  ["LN", "Linear", "Issues and cycles"],
  ["TR", "Trello", "Boards and cards"],
  ["HS", "HubSpot", "Deals and stages"],
  ["SF", "Salesforce", "Deals and stages"],
  ["PD", "Pipedrive", "Deals and stages"],
  ["OB", "Obsidian", "Chosen folders"],
  ["M0", "Mem0", "AI memory"],
  ["SM", "Supermemory", "AI memory"],
] as const

export function UpcomingServices() {
  const { t } = useTranslation()
  return <section className={styles.group} aria-labelledby="upcoming-services">
    <div className={styles.catalogHeader}>
      <h2 id="upcoming-services">{t("Coming soon")}</h2>
    </div>
    <ul className={styles.catalog}>{services.map(([mark, name, description]) =>
      <li key={name} className={styles.catalogCard}>
        <span className={styles.catalogMark} aria-hidden="true">{mark}</span>
        <span className={styles.catalogText}><strong title={name}>{name}</strong><small title={t(description)}>{t(description)}</small></span>
        <span className={styles.soon}>{t("Soon")}</span>
      </li>
    )}</ul>
  </section>
}
