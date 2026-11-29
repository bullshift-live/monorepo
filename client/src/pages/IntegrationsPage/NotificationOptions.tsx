import { useTranslation } from "react-i18next"
import styles from "./IntegrationsPage.module.css"

type Option = { id: string; name: string }

export function NotificationOptions({ title, options, selected, disabled, onChange }: {
  title: string; options: Option[]; selected: string[]; disabled: boolean; onChange: (ids: string[]) => void
}) {
  const { t } = useTranslation()
  return <fieldset className={styles.options} disabled={disabled}>
    <legend>{title}</legend>
    {options.length === 0 && <p>{t("No options available")}</p>}
    {options.map(option => <label key={option.id}>
      <input type="checkbox" checked={selected.includes(option.id)} onChange={event =>
        onChange(event.target.checked ? [...selected, option.id] : selected.filter(id => id !== option.id))} />
      {option.name}
    </label>)}
  </fieldset>
}
