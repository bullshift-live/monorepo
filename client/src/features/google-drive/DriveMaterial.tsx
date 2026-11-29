import { SystemBrowserLink } from "../../components/SystemBrowserLink"
import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import { requiresSystemBrowser, workspaceBrowserUrl } from "../../platform/workspace-browser"
import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Link } from "react-router-dom"
import ui from "../../components/WorkspaceUI/ui.module.css"
import { useAccount } from "../account/context"
import { errorMessage, useApiResource } from "../account/use-api-resource"
import { useGlasses } from "../../platform/even-hub/context"
import { chooseFile, preparePicker, type DriveConfig, type DriveSelection } from "./picker"

type Props = { meetingId?: string; library?: boolean; saveForHandoff?: () => Promise<string | undefined>; refresh: () => void; onSelect?: (name: string, selection: DriveSelection) => void }

export function DriveMaterial(props: Props) {
  const config = useApiResource<DriveConfig>("/api/integrations/google/drive/config")
  if (config.error || !config.value?.client_id) return null
  return <ConnectedDriveMaterial {...props} config={config.value} />
}

function ConnectedDriveMaterial({ meetingId, library, refresh, onSelect, saveForHandoff, config }: Props & { config: DriveConfig }) {
  const { api } = useAccount()
  const { t } = useTranslation()
  const glasses = useGlasses()
  const embedded = requiresSystemBrowser(Boolean(glasses))
  const [ready, setReady] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [handoff, setHandoff] = useState<{ code: string; path: string }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [message, setMessage] = useState("")
  const active = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => active.current?.abort(), [])
  useEffect(() => {
    if (!handoff) return
    window.addEventListener("focus", refresh)
    return () => window.removeEventListener("focus", refresh)
  }, [handoff, refresh])
  useEffect(() => {
    if (embedded) return
    let current = true
    preparePicker().then(() => { if (current) setReady(true) })
      .catch(cause => { if (current) setError(errorMessage(cause)) })
    return () => { current = false }
  }, [embedded, attempt])

  async function select() {
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    setError("")
    setMessage("")
    try {
      if (embedded) {
        const id = saveForHandoff ? await saveForHandoff() : meetingId
        if ((!id && !library) || controller.signal.aborted) return
        const result = await api<{ code: string }>("/api/auth/browser-handoff", { method: "POST", signal: controller.signal })
        setHandoff({ code: result.code, path: id ? "/meetings/" + encodeURIComponent(id) : "/knowledge" })
      } else {
        const file = await chooseFile(config, controller.signal)
        if (file && library) {
          await api("/api/knowledge/drive", { method: "POST", signal: controller.signal, body: JSON.stringify(file.selection) })
          refresh()
        } else if (file && onSelect) {
          onSelect(file.name, file.selection)
        } else if (file && meetingId) {
          await api("/api/meetings/" + meetingId + "/google-drive", { method: "POST", signal: controller.signal, body: JSON.stringify(file.selection) })
          refresh()
        }
        setMessage(file ? (!onSelect ? "Drive document added" : "") : "Selection cancelled")
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(errorMessage(cause))
        if (library) refresh()
      }
    }
    finally { if (!controller.signal.aborted) setBusy(false) }
  }
  const actionLabel = t(library ? "From Google Drive" : "Add from Google Drive")
  return <div>
    <button type="button" className={ui.button} disabled={busy || (!embedded && !ready)} onClick={() => void select()}>
      {busy || (!embedded && !ready && !error) ? <LoadingStatus inline>{actionLabel}</LoadingStatus> : actionLabel}</button>
    {handoff && <p>{t(library ? "Open the knowledge base in your browser and sign in with this code if needed." : "Open this meeting in your browser and sign in with this code if needed.")} <strong>{handoff.code}</strong>{" "}
      <SystemBrowserLink href={workspaceBrowserUrl(handoff.path)}>{t(library ? "Open knowledge base in browser" : "Open meeting in browser")}</SystemBrowserLink></p>}
    {message && <p role="status">{t(message)}</p>}
    {error && <p role="alert">{t(error)} {!ready && !embedded && <button type="button" onClick={() => { setError(""); setAttempt(n => n + 1) }}>{t("Retry")}</button>} <Link to="/settings/integrations">{t("Integrations")}</Link></p>}
  </div>
}
