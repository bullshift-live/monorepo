import { useTranslation } from "react-i18next"
import { Link, NavLink, Outlet, useMatch } from "react-router-dom"
import { useGlasses } from "../../platform/even-hub/context"
import styles from "./WorkspaceShell.module.css"

export function WorkspaceShell() {
  const { t } = useTranslation()
  const glasses = useGlasses()

  const memory = useMatch("/memory")
  return <div className={styles.shell} data-memory={memory ? true : undefined}>
    <aside className={styles.sidebar}>
      <Link className={styles.brand} to="/">Bullshift</Link>
      <nav className={styles.nav} aria-label={t("Main navigation")}>
        <NavLink className={styles.link} to="/meetings">{t("Meetings")}</NavLink>
        <NavLink className={styles.link} to="/people">{t("People")}</NavLink>
        <NavLink className={styles.link} to="/memory">{t("Memory")}</NavLink>
        <NavLink className={styles.link} to="/knowledge">{t("Knowledge base")}</NavLink>
        <NavLink className={styles.link} to="/settings/integrations">{t("Integrations")}</NavLink>
        <NavLink className={styles.link} to="/settings" end>{t("Settings")}</NavLink>
      </nav>
      {glasses && <span className={styles.device}>{t("Even G2 connected")}</span>}
    </aside>
    <div className={styles.content}><Outlet /></div>
  </div>
}
