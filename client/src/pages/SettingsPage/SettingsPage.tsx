import { SignInCodeDialog } from "../../features/account/SignInCodeDialog"
import { Switch } from "../../components/Switch/Switch"
import { useTranslation } from "react-i18next"
import { setInterfaceLanguage, type InterfaceLanguage } from "../../i18n"
import { displayError } from "../../platform/display-error.ts"
import { Link } from "react-router-dom"
import { useState } from "react"
import { Page } from "../../components/Page/Page"
import ui from "../../components/WorkspaceUI/ui.module.css"
import { useAccount, type Preferences } from "../../features/account/context"
import { GlassesSettings } from "./GlassesSettings"
import styles from "./SettingsPage.module.css"

const hintLabels = { fact_check: "Fact check", question: "Question", goal: "Back to goal", tactic: "Tactic", progress: "Progress" }

export function SettingsPage() {
  const { t, i18n } = useTranslation()
  const { account, preferences, savePreferences, logout } = useAccount()
  const [edits, setEdits] = useState<Partial<Preferences>>({})
  const draft = { ...preferences, ...edits }
  const [pending, setPending] = useState(false)
  const [message, setMessage] = useState("")
  const [error, setError] = useState("")
  const [showCode, setShowCode] = useState(false)
  function change(patch: Partial<Preferences>) {
    setEdits(value => ({ ...value, ...patch }))
    setMessage("")
  }
  async function run(action: () => Promise<void>) {
    setPending(true)
    setError("")
    setMessage("")
    try { await action() }
    catch (err) { setError(displayError(err, "Request failed")) }
    finally { setPending(false) }
  }
  return <Page workspace={false} className={styles.page}><div className={styles.content}>
    <h1>{t("Settings")}</h1>
    <GlassesSettings />
    <form className={styles.form} onSubmit={event => {
      event.preventDefault()
      void run(async () => { await savePreferences(edits); setEdits({}); setMessage("Preferences saved.") })
    }}>
      <section className={styles.card} aria-labelledby="settings-hints">
        <h2 id="settings-hints">{t("Hints on the lens")}</h2>
        {Object.entries(hintLabels).map(([key, label]) => <Switch key={key} label={t(label)} disabled={pending}
          checked={draft.hint_types.includes(key)} onChange={checked => change({
            hint_types: checked ? [...draft.hint_types, key] : draft.hint_types.filter(value => value !== key),
          })} />)}
      </section>
      <div className={`${styles.card} ${styles.fields}`}>
        <label>{t("Hint frequency")}
          <select disabled={pending} value={draft.hint_frequency} onChange={event => change({ hint_frequency: event.target.value as Preferences["hint_frequency"] })}>
            <option value="rare">{t("Rare")}</option><option value="normal">{t("Normal")}</option><option value="on_demand">{t("On demand")}</option>
          </select>
        </label>
        <label>{t("Conversation language")}
          <select disabled={pending} value={draft.language} onChange={event => change({ language: event.target.value as Preferences["language"] })}>
            <option value="en">{t("English")}</option><option value="ru">{t("Russian")}</option>
          </select>
        </label>
        <div>
          <label>{t("Assistant language")}
            <select disabled={pending} aria-describedby="assistant-language-help" value={draft.assistant_language ?? ""}
              onChange={event => change({ assistant_language: (event.target.value || null) as Preferences["assistant_language"] })}>
              <option value="">{t("Use conversation language")}</option>
              <option value="en">{t("English")}</option><option value="ru">{t("Russian")}</option>
            </select>
          </label>
          <p className={styles.help} id="assistant-language-help">{t("Used for generated briefings, meeting hints and reports.")}</p>
        </div>
        <label>{t("Microphone")}
          <input className={styles.source} readOnly value={t("Glasses")} />
        </label>
      </div>
      <section className={styles.card} aria-labelledby="settings-privacy">
        <h2 id="settings-privacy">{t("Privacy")}</h2>
        <Switch label={t("Keep audio after the meeting")} checked={false} disabled aria-describedby="settings-audio-policy" />
        <Switch label={t("Keep transcript")}
          disabled={pending} checked={draft.retain_transcript} onChange={checked => change({ retain_transcript: checked })} />
        <p className={styles.help} id="settings-audio-policy">{t("Meeting audio is only used during processing.")} {t("When transcript retention is off, the report keeps short excerpts.")}</p>
      </section>
      <div className={styles.actions}><button className={styles.save} disabled={pending || !Object.keys(edits).length}>{t("Save preferences")}</button>
        {message && <p role="status" className={styles.feedback}>{t(message)}</p>}
      </div>
    </form>
    <section className={styles.card}>
      <h2>{t("Account")}</h2>
      <p className={styles.account}>{account.name}{account.email && ` · ${account.email}`}</p>
      <div className={styles.accountLanguage}>
        <label>{t("Interface language")}
          <select value={i18n.resolvedLanguage} onChange={event => setInterfaceLanguage(event.target.value as InterfaceLanguage)}>
            <option value="en" lang="en">English</option><option value="ru" lang="ru">{t("Russian", { lng: "ru" })}</option>
          </select>
        </label>
      </div>
      <div className={styles.actions}>
        <Link className={styles.button} to="/settings/integrations">{t("Manage integrations")}</Link>
        <button className={styles.button} disabled={pending} onClick={() => setShowCode(true)}>{t("Get a sign-in code")}</button>
        <button className={`${styles.button} ${styles.danger}`} disabled={pending} onClick={() => void run(logout)}>{t("Sign out")}</button>
      </div>
      {showCode && <SignInCodeDialog close={() => setShowCode(false)} />}
    </section>
    {error && <p role="alert" className={ui.error}>{error}</p>}
  </div></Page>
}
