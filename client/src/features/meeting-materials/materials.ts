import type { DriveSelection } from "../google-drive/picker"
import { useState } from "react"
import { useAccount } from "../account/context"
import { errorMessage, useApiResource } from "../account/use-api-resource"

type Material = {
  id: string; title: string; status: string; error?: string; index_status?: string; index_error?: string
}
type Addition = { id: string; file: File } | { id: string; url: string } | { id: string; name: string; drive: DriveSelection }

function status(row: Material) {
  if (row.status === "queued") return "pending"
  if (row.status === "fetching") return "processing"
  return row.status === "ready" ? row.index_status || row.status : row.status
}
function indexing(rows: Material[]) {
  return rows.some(row => ["pending", "processing"].includes(status(row)))
}

export function useMaterials(meetingId: string) {
  const { api } = useAccount()
  const [savedId, setSavedId] = useState(meetingId)
  const stored = useApiResource<Material[]>(savedId ? `/api/meetings/${savedId}/materials` : undefined, indexing)
  const [added, setAdded] = useState<Addition[]>([])
  const [removed, setRemoved] = useState<string[]>([])
  const [failure, setFailure] = useState<{ id: string; text: string }>()
  const [link, setLink] = useState("")
  const [inputError, setInputError] = useState("")

  async function save(id: string) {
    const path = `/api/meetings/${id}/materials`
    setSavedId(id)
    setFailure(undefined)
    try {
      for (const key of removed) {
        await api(`${path}/${key}`, { method: "DELETE" })
        stored.commit(items => items.filter(item => item.id !== key))
        setRemoved(keys => keys.filter(value => value !== key))
      }
      for (const item of added) {
        try {
          if ("drive" in item) {
            await api(`/api/meetings/${id}/google-drive`, { method: "POST", body: JSON.stringify(item.drive) })
          } else {
            let body: string | FormData
            if ("file" in item) {
              body = new FormData()
              body.append("file", item.file)
              body.append("request_id", item.id)
            } else {
              body = JSON.stringify({ request_id: item.id, type: "url", title: item.url.slice(0, 200), url: item.url })
            }
            await api(path, { method: "POST", body })
          }
          setAdded(items => items.filter(other => other.id !== item.id))
        } catch (cause) {
          setFailure({ id: item.id, text: errorMessage(cause) })
          throw cause
        }
      }
    } finally {
      if (added.length || removed.length) stored.reload()
    }
  }

  return {
    items: [
      ...(stored.value ?? []).filter(item => !removed.includes(item.id)).map(item => ({
        key: item.id, label: item.title, status: status(item), error: item.error || item.index_error,
        remove: () => setRemoved(keys => [...keys, item.id]),
      })),
      ...added.map(item => ({
        key: item.id, label: "file" in item ? item.file.name : "drive" in item ? item.name : item.url,
        status: failure?.id === item.id ? "failed" : "Pending save", error: failure?.id === item.id ? failure.text : undefined,
        remove: () => setAdded(items => items.filter(other => other.id !== item.id)),
      })),
    ],
    addFiles: (files: File[]) => setAdded(items => [...items, ...files.map(file => ({ id: crypto.randomUUID(), file }))]),
    addDrive: (name: string, drive: DriveSelection) => setAdded(items => [...items, { id: crypto.randomUUID(), name, drive }]),
    addLink: (url: string) => setAdded(items => [...items, { id: crypto.randomUUID(), url }]),
    link, setLink, inputError, setInputError, dirty: Boolean(added.length || removed.length), savedId,
    loading: Boolean(savedId && !stored.value && !stored.error), save, loadError: stored.error, retry: stored.reload,
  }
}
