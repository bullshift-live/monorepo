import type { ComponentPropsWithoutRef } from "react"
import styles from "./Switch.module.css"

type Props = Pick<ComponentPropsWithoutRef<"input">, "disabled" | "aria-label" | "aria-describedby"> & {
  checked: boolean
  onChange?: (checked: boolean) => void
  label?: string
}

export function Switch({ label, checked, onChange, ...input }: Props) {
  return <label className={styles.choice}>
    {label}
    <input {...input} type="checkbox" role="switch" checked={checked}
      onChange={event => onChange?.(event.target.checked)} />
  </label>
}
