import { useNotificationSettings } from "./notification-settings"
import { useTranslation } from "react-i18next"
import { Link } from "react-router-dom"
import { GBrainSettings } from "../../features/gbrain/GBrainSettings"
import { NotionIntegration } from "./NotionIntegration"
import { TelegramIntegration } from "../../features/telegram/TelegramIntegration"
import { useGlasses } from "../../platform/even-hub/context"
import { GoogleIntegration } from "./GoogleIntegration"
import { IntegrationRow } from "./IntegrationRow"
import { UpcomingServices } from "./UpcomingServices"
import styles from "./IntegrationsPage.module.css"

export function IntegrationsPage() {
  const { t } = useTranslation()
  const glasses = useGlasses()
  const settings = useNotificationSettings()
  return <main className={styles.page}>
    <header><h1>{t("Integrations")}</h1><p>{t("Choose the services that give your meetings and person profiles context.")}</p></header>
    <section className={styles.group} aria-labelledby="integrations-services">
      <h2 id="integrations-services">{t("Services")}</h2>
      {settings.error && <p role="alert">{t(settings.error)} <button className={styles.action} onClick={settings.reload}>{t("Retry")}</button></p>}
      <div className={styles.rows}><TelegramIntegration settings={settings} /><GoogleIntegration settings={settings} /><NotionIntegration /><GBrainSettings /></div>
    </section>
    <section className={styles.group} aria-labelledby="integrations-glasses">
      <h2 id="integrations-glasses">{t("Glasses")}</h2>
      <div className={styles.rows}><IntegrationRow mark="G2" title="Even G2"
        tone={glasses ? "ready" : "neutral"} status={t(glasses ? "Connected" : "Not connected")}
        description={t("Pair your G2 in the Even app, then open this workspace in Even Hub.")}
        action={<Link className={styles.action} to="/settings">{t("Settings")}</Link>} /></div>
    </section>
    <UpcomingServices />
  </main>
}
