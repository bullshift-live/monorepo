import styles from "./LoadingStatus.module.css"

export function LoadingStatus({ children, inline = false }: { children: string; inline?: boolean }) {
  return <span role={inline ? undefined : "status"} className={styles.status}>{children}</span>
}
