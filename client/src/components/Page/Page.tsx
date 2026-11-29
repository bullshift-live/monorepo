import type { ReactNode } from "react"
import styles from "./Page.module.css"

interface PageProps {
  children: ReactNode
  className?: string
  workspace?: boolean
}

export function Page({ children, className, workspace = true }: PageProps) {
  return <main className={[styles.root, workspace && styles.workspace, className].filter(Boolean).join(" ")}>{children}</main>
}
