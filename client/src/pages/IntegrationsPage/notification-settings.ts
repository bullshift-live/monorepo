import { useEffect, useState } from "react"
import { useAccount } from "../../features/account/context"
import { errorMessage, useApiResource } from "../../features/account/use-api-resource"

export type NotificationPreferences = {
  enabled: boolean
  telegramEnabled: boolean
  telegramChatIds: string[] | null
  gmailEnabled: boolean
  gmailFilter: "primary" | "all" | "labels"
  gmailLabelIds: string[]
}
const endpoint = "/api/glasses/notification-preferences"
const changed = "glasses-notification-preferences-changed"

export function useNotificationSettings() {
  const { api } = useAccount()
  const { value, commit, error, reload } = useApiResource<NotificationPreferences>(endpoint, undefined, 5000)
  const [pending, setPending] = useState<Partial<NotificationPreferences>>()
  const [failure, setFailure] = useState("")
  useEffect(() => {
    window.addEventListener(changed, reload)
    window.addEventListener("focus", reload)
    return () => { window.removeEventListener(changed, reload); window.removeEventListener("focus", reload) }
  }, [reload])

  async function save(patch: Partial<NotificationPreferences>) {
    setFailure("")
    setPending(patch)
    try {
      const result = await api<NotificationPreferences>(endpoint, { method: "PATCH", body: JSON.stringify(patch) })
      commit(() => result)
      window.dispatchEvent(new Event(changed))
    } catch (cause) {
      setFailure(errorMessage(cause))
      reload()
    } finally { setPending(undefined) }
  }
  return { value: value && { ...value, ...pending }, disabled: !value || !!pending, error: failure || error, save, reload: () => { setFailure(""); reload() } }
}
export type NotificationSettings = ReturnType<typeof useNotificationSettings>
