import { useTranslation } from "react-i18next"
import styles from "./IntegrationsPage.module.css"

const scope = {
  telegram: {
    how: "Sign in with Telegram, then choose which chats to use for meetings.",
    reads: "Messages from the selected chats, including sender and date",
    access: "You choose the permitted chats and can change the selection.",
    lens: "Hints informed by imported conversations",
  },
  calendar: {
    how: "Connect your Google account to import upcoming meetings.",
    reads: "Event titles, times, attendees and descriptions",
    access: "Calendar import uses read-only access.",
    lens: "Today’s imported meetings and their start times",
  },
  notion: {
    how: "Shared Notion pages appear in the knowledge base. Choose individual pages in meeting materials.",
    reads: "Text from shared Notion pages and their subpages",
    access: "You choose which pages Bullshift can read in Notion.",
    lens: "Meeting hints can cite relevant passages from shared pages.",
  },
  drive: {
    how: "Pick a document in Google Drive when adding materials to a meeting.",
    reads: "Documents, contracts and notes you select",
    access: "The picker grants access to selected files.",
    lens: "Hints informed by the meeting’s documents",
  },
  gbrain: {
    how: "Authorize GBrain in your browser and select its connection for a meeting.",
    reads: "Relevant pages returned by the selected knowledge base",
    access: "Read-only search in the knowledge bases you select",
    lens: "Hints informed by live search results",
  },
}

export function ServiceScope({ service }: { service: keyof typeof scope }) {
  const { t } = useTranslation()
  const information = scope[service]
  return <>
    <p className={styles.scopeIntro}>{t(information.how)}</p>
    <dl className={styles.scope}>
      <div><dt>{t("Reads")}</dt><dd>{t(information.reads)}</dd></div>
      <div><dt>{t("Access")}</dt><dd>{t(information.access)}</dd></div>
      <div><dt>{t("On the lens")}</dt><dd>{t(information.lens)}</dd></div>
    </dl>
  </>
}
