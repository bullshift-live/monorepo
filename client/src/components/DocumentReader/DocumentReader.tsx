import type { ReactNode } from "react"
import styles from "./DocumentReader.module.css"

export function DocumentReader({ labelledBy, children }: { labelledBy: string; children: ReactNode }) {
  return <div className={styles.reader} role="region" aria-labelledby={labelledBy} tabIndex={0}>{children}</div>
}
