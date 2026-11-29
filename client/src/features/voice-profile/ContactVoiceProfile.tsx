import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import { useState } from "react"
import { useTranslation } from "react-i18next"
import ui from "../../components/WorkspaceUI/ui.module.css"
import styles from "./ContactVoiceProfile.module.css"
import { useAccount } from "../account/context"
import { errorMessage, useApiResource } from "../account/use-api-resource"

type Profile = { has_profile: boolean }

export function ContactVoiceProfile({ personId }: { personId: string }) {
  const { t } = useTranslation()
  const { api } = useAccount()
  const path = `/api/people/${encodeURIComponent(personId)}/speaker-profile`
  const { value, error, reload } = useApiResource<Profile>(path)
  const [updated, setUpdated] = useState<Profile>()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState("")
  const profile = updated ?? value

  async function save(file?: File) {
    if (!profile || busy) return
    setFailure("")
    if (file && (!file.size || file.size > 10 * 1024 * 1024)) {
      setFailure("Select a non-empty audio file up to 10 MiB.")
      return
    }
    if (!file && !window.confirm(t("Remove this contact’s voice profile?"))) return
    setBusy(true)
    try {
      const body = file ? new FormData() : undefined
      if (file) body?.append("file", file)
      setUpdated(await api<Profile>(path, { method: file ? "POST" : "DELETE", body }))
    } catch (cause) {
      setFailure(errorMessage(cause))
      setUpdated(undefined)
      reload()
    } finally {
      setBusy(false)
    }
  }

  return <fieldset className={ui.card} disabled={busy}>
    <legend>{t("Contact voice profile")}</legend>
    {error && <p role="alert">{t(error)} <button type="button" className={ui.button} onClick={reload}>{t("Retry")}</button></p>}
    {!profile && !error && <LoadingStatus>{t("Loading…")}</LoadingStatus>}
    {profile && <>
      <p role="status">{t(profile.has_profile ? "Voice profile saved." : "No voice profile saved.")}</p>
      <p className={ui.muted}>{t("Choose up to 30 seconds of this person speaking alone. A new sample replaces the saved voice profile. WAV, MP3, OGG or WebM, up to 10 MiB.")}</p>
      <label className={styles.upload}>
        <span aria-hidden="true">{t(profile.has_profile ? "Replace voice sample" : "Upload voice sample")}</span>
        <input aria-label={t("Voice sample file")} type="file" accept=".wav,.mp3,.ogg,.oga,.opus,.webm,audio/ogg" onChange={event => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ""
          if (file) void save(file)
        }} />
      </label>
      {profile.has_profile && <button type="button" className={ui.button} onClick={() => void save()}>{t("Remove voice profile")}</button>}
    </>}
    {failure && <p role="alert">{t(failure)}</p>}
  </fieldset>
}
