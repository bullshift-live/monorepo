import { memo } from "react"
import { Link } from "react-router-dom"
import { useTranslation } from "react-i18next"
import { sourceLink, type MemorySource, type MemoryTurn } from "./memory"
import styles from "./MemoryPage.module.css"
import { formatSourceDate } from "../../platform/format-date"

function Source({ source }: { source: MemorySource }) {
  const { t, i18n } = useTranslation()
  const link = sourceLink(source.href)
  const label = [t(source.kind, { defaultValue: t("Workspace source") }), source.title, source.location, source.date && formatSourceDate(source.date, i18n.language)].filter(Boolean).join(" · ")
  return <div><q>{source.quote}</q>
    {link?.internal ? <Link to={link.href}>{label}</Link> : link ? <a href={link.href} target="_blank" rel="noopener noreferrer">{label}</a> : <small>{label}</small>}
  </div>
}

export const MemoryAnswer = memo(function MemoryAnswer({ turn, retry, checking }: { turn: MemoryTurn; retry: (id: string) => void; checking: boolean }) {
  const { t } = useTranslation()
  const unavailable = turn.unavailable_sources?.map(source => source === "gbrain" ? "GBrain" : t("Workspace records")).join(", ")
  const citationId = (index: number) => `memory-source-${turn.id}-${index}`
  return <article className={styles.turn}>
    <p className={styles.question}>{turn.question}</p>
    <div className={styles.reply}><span className={styles.avatar} aria-hidden="true">B</span>
      <div className={styles.answer}>
        {turn.status === "answered" ? <>
          {turn.claims.map((claim, index) => <p key={index}>{claim.text} {claim.citations.map(id => {
            const n = turn.sources.findIndex(source => source.id === id)
            return n >= 0 && <button key={id} className={styles.citation} aria-label={t("Source {{number}}", { number: n + 1 })}
              onClick={() => document.getElementById(citationId(n))?.focus()}>[{n + 1}]</button>
          })}</p>)}
          <ol aria-label={t("Sources")}>{turn.sources.map((source, n) => <li key={source.id} id={citationId(n)} tabIndex={-1}>
            <span className={styles.number} aria-hidden="true">{n + 1}</span><Source source={source} />
          </li>)}</ol>
        </> : turn.status === "withheld" ? <div className={styles.sourceNotice}>
          <span>{t("Memory could not verify all sources for this answer.")}</span>
          <button type="button" className={styles.recheck} disabled={checking} onClick={() => retry(turn.id)}>
            {t(checking ? "Checking sources…" : "Recheck sources")}
          </button>
        </div> : <p className={styles.noMatch}>{t("No matching source found in your workspace records.")}</p>}
        {turn.incomplete && <p className={styles.partial} role="status">{unavailable ? t("For this answer, search was incomplete in: {{sources}}.", { sources: unavailable }) : t("Some workspace sources could not be loaded.")}</p>}
      </div>
    </div>
  </article>
})
