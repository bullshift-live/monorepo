import { useId, useState, type ReactNode } from "react"
import styles from "./IntegrationsPage.module.css"

type RowProps = {
  mark: string
  title: string
  status?: string
  tone?: "ready" | "warning" | "neutral"
  description?: string
  feedback?: ReactNode
  action?: ReactNode
  children?: ReactNode
  initiallyOpen?: boolean
  open?: boolean
  onToggle?: (open: boolean) => void
}

export function IntegrationRow({ mark, title, status, tone = "neutral", description, action, feedback, children,
  initiallyOpen = false, open, onToggle }: RowProps) {
  const [expanded, setExpanded] = useState(initiallyOpen)
  const visible = open ?? expanded
  const id = useId()
  const label = <>
    <span className={styles.mark} aria-hidden="true">{mark}</span>
    <span className={styles.label}>
      <span className={styles.line}><strong>{title}</strong>{status &&
        <span className={styles.status} data-tone={tone}>{status}</span>}</span>
      {description && <span className={styles.description}>{description}</span>}
    </span>
  </>
  return <section className={styles.row} aria-label={title}>
    <div className={styles.rowHead}>
      {children ? <button type="button" className={styles.summary} aria-expanded={visible} aria-controls={id}
        onClick={() => { setExpanded(!visible); onToggle?.(!visible) }}>
        {label}<span className={styles.chevron} aria-hidden="true" />
      </button> : <div className={styles.summary}>{label}</div>}
      {action && <div className={styles.rowAction}>{action}</div>}
    </div>
    {feedback}
    {children && <div id={id} hidden={!visible} className={styles.details}>{children}</div>}
  </section>
}
