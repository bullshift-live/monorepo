import { Switch } from "../../components/Switch/Switch"
import { useNotificationSettings } from "../IntegrationsPage/notification-settings"
import { useState } from "react"
import { useTranslation } from "react-i18next"
import { useGlasses } from "../../platform/even-hub/context"
import styles from "./SettingsPage.module.css"

export function GlassesSettings() {
  const { t } = useTranslation()
  const settings = useNotificationSettings()
  const glasses = useGlasses()
  const [showGuide, setShowGuide] = useState(false)
  return <section className={styles.card}>
    <div className={styles.device}>
      <div className={styles.deviceInfo}>
        <h2>{t("Glasses")}</h2>
        <p>{t(glasses ? "Even G2 connected" : "Even G2 is not connected")}</p>
      </div>
      <button className={styles.button} type="button" aria-expanded={showGuide}
        onClick={() => setShowGuide(open => !open)}>{t("Pairing instructions")}</button>
    </div>
      <Switch label={t("Notifications on glasses")} disabled={settings.disabled} checked={!!settings.value?.enabled}
        onChange={enabled => void settings.save({ enabled })} />
    {settings.error && <p role="alert">{t(settings.error)} <button className={styles.button} onClick={settings.reload}>{t("Retry")}</button></p>}
    {showGuide && <p className={styles.help}>{t("Pair your G2 in the Even app, then open this workspace in Even Hub.")}</p>}
  </section>
}
