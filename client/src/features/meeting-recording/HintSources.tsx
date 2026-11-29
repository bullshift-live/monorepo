import { useTranslation } from "react-i18next"
import { Link } from "react-router-dom"
import type { LiveEvent } from "./use-live-session"

export function HintSources({ hint, expanded = false }: { hint: NonNullable<LiveEvent["hint"]>; expanded?: boolean }) {
  const { t } = useTranslation()
  const sources = hint.sources ?? []
  return <>
    {hint.type === "fact_check" && hint.evidence === "unconfirmed" && <p>{t("Unconfirmed fact check")}</p>}
    {sources.length > 0 && <details open={expanded}>
      <summary>{t("Hint sources")} ({sources.length})</summary>
      <ul>{sources.map(source => {
        if (source.kind === "person_memory") return <li key={source.id}>
          <Link to={`/meetings/${encodeURIComponent(source.meeting_id)}/report`}>
            {t(source.memory_kind === "commitment" ? "Commitment from a prior meeting" : "Prior meeting report")}
          </Link>
        </li>
        const title = source.kind === "mcp" ? source.title || source.locator || source.source_id || source.server_name
          : source.kind === "knowledge" ? source.source_title || source.title
          : source.title || source.filename || source.material_id
        return <li key={source.id}>
          {source.url && /^https?:\/\//i.test(source.url)
            ? <a href={source.url} target="_blank" rel="noreferrer">{title}</a> : title}
          {source.kind === "mcp" ? title !== source.server_name && ` · ${source.server_name}`
            : source.kind === "knowledge" ? source.locator && ` · ${source.locator}`
            : ` · ${t("Fragment {{number}}", { number: source.ordinal + 1 })}`}
          {source.excerpt && <blockquote>{source.excerpt}</blockquote>}
        </li>
      })}</ul>
    </details>}
  </>
}
