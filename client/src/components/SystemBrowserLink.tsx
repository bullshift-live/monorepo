import { useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import ui from "./WorkspaceUI/ui.module.css"

export function SystemBrowserLink({ href, children, className }: { href: string; children: ReactNode; className?: string }) {
  const [showAddress, setShowAddress] = useState(false)
  return <>
    <a href={href} className={className} target="_blank" rel="noopener noreferrer" onClick={() => setShowAddress(true)}>{children}</a>
    {showAddress && <SystemBrowserAddress href={href} />}
  </>
}

export function SystemBrowserAddress({ href }: { href: string }) {
  const { t } = useTranslation()
  return <label className={ui.field}>{t("If the browser did not open, copy this address into it.")}
      <input className={ui.control} readOnly value={href} onFocus={event => event.target.select()} />
    </label>
}
