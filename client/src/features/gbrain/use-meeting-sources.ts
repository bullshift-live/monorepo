import { useState } from "react"
import { useAccount } from "../account/context"
import { useApiResource } from "../account/use-api-resource"
import { connectionsPath, type Connections, type Connection } from "./connections"

const sourcesPath = (id: string) => `/api/meetings/${encodeURIComponent(id)}/mcp-sources`

export function useMeetingSources(meetingId: string) {
  const { api } = useAccount()
  const available = useApiResource<Connections>(connectionsPath)
  const current = useApiResource<{ sources: Connection[] }>(meetingId ? sourcesPath(meetingId) : undefined)
  const [edited, setEdited] = useState<string[]>()
  const original = current.value?.sources ?? []
  const selected = edited ?? original.map(item => item.id)
  const choices = new Map(original.map(item => [item.id, item]))
  for (const item of available.value?.connections ?? []) {
    if (item.status === "connected" || choices.has(item.id)) choices.set(item.id, item)
  }
  return {
    choices: [...choices.values()], selected,
    ready: Boolean(available.value && (!meetingId || current.value)),
    error: available.error || current.error,
    reload() { available.reload(); current.reload() },
    toggle(id: string) {
      setEdited(selected.includes(id) ? selected.filter(item => item !== id) : [...selected, id])
    },
    async save(id: string) {
      if (edited === undefined) return
      await api(sourcesPath(id), { method: "PUT", body: JSON.stringify({ connection_ids: edited }) })
    },
  }
}
