import { useState } from "react"
import { useAccount } from "../account/context"
import { useApiResource } from "../account/use-api-resource"
import type { KnowledgeItem } from "./types"

const path = (id: string) => `/api/meetings/${encodeURIComponent(id)}/knowledge-sources`
export const sourceLimit = 10

export function useKnowledgeSelection(meetingId: string) {
  const { api } = useAccount()
  const catalog = useApiResource<{ items: KnowledgeItem[] }>("/api/knowledge")
  const stored = useApiResource<{ ids: string[] }>(meetingId ? path(meetingId) : undefined)
  const [edited, setEdited] = useState<string[]>()
  const [importing, setImporting] = useState(false)
  const [imported, setImported] = useState<KnowledgeItem[]>([])
  const original = stored.value?.ids ?? []
  const ids = edited ?? original
  const items = new Map(imported.map(item => [item.id, item]))
  for (const item of catalog.value?.items ?? []) items.set(item.id, item)

  function add(id: string) {
    setEdited(previous => {
      const current = previous ?? original
      return current.includes(id) || current.length >= sourceLimit ? current : [...current, id]
    })
  }
  return {
    ids, items, dirty: edited !== undefined, pending: (id: string) => !original.includes(id), importing, setImporting, ready: Boolean(catalog.value && (!meetingId || stored.value)),
    error: catalog.error || stored.error,
    reload() { catalog.reload(); stored.reload() },
    add,
    remove(id: string) { setEdited(previous => (previous ?? original).filter(value => value !== id)) },
    imported(item: KnowledgeItem) {
      setImported(previous => [...previous.filter(value => value.id !== item.id), item])
      add(item.id)
      catalog.reload()
    },
    async save(id: string) {
      if (edited !== undefined) await api(path(id), { method: "PUT", body: JSON.stringify({ ids: edited }) })
    },
  }
}
