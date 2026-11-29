import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import { useTranslation } from "react-i18next"
import ui from "../../components/WorkspaceUI/ui.module.css"
import { connectionStatus } from "./connections"
import type { useMeetingSources } from "./use-meeting-sources"

export function MeetingSources({ sources }: { sources: ReturnType<typeof useMeetingSources> }) {
  const { t } = useTranslation()
  return <fieldset className={ui.card}>
    <legend>{t("GBrain sources for the brief")}</legend>
    {sources.error ? <p role="alert">{sources.error} <button type="button" className={ui.button} onClick={() => sources.reload()}>{t("Retry loading sources")}</button></p> :
      !sources.ready ? <LoadingStatus>{t("Loading sources…")}</LoadingStatus> :
      !sources.choices.length ? <p className={ui.muted}>{t("Add a GBrain connection in Settings to include it in a brief.")}</p> :
      sources.choices.map(item => {
        const checked = sources.selected.includes(item.id)
        return <label key={item.id} className={ui.field}><span>
          <input type="checkbox" checked={checked} disabled={!checked && (item.status !== "connected" || sources.selected.length >= 10)}
            onChange={() => sources.toggle(item.id)} /> {item.name}
          {item.status !== "connected" && ` · ${t(connectionStatus[item.status])}`}
        </span></label>
      })}
  </fieldset>
}
