import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import { useAccount } from "../account/context"
import { useWorkspaceRefresh } from "../account/workspace-events"
import { mapMeeting, type ApiMeeting } from "../meetings/mapping"
import { WorkspaceContext, type Person } from "./context"
import type { Meeting } from "../meetings/model"

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const { api } = useAccount()
  const [data, setData] = useState<{ people: Person[]; meetings: Meeting[] }>()
  const [error, setError] = useState("")
  const version = useRef(0)
  const refresh = useCallback(async () => {
    const request = ++version.current
    const [people, rows] = await Promise.all([
      api<Person[]>("/api/people"),
      api<ApiMeeting[]>("/api/meetings"),
    ])
    if (request === version.current) {
      setData({ people, meetings: rows.map(row => mapMeeting(row, people)) })
    }
  }, [api])
  const load = useCallback(() => {
    void refresh().catch((cause: unknown) => setError(cause instanceof Error ? cause.message : "Could not load workspace"))
  }, [refresh])
  useEffect(() => {
    load()
  }, [load])
  useWorkspaceRefresh(["meetings", "people"], () => {
    if (data) void refresh().catch(() => {})
    else load()
  })
  function retry() { setError(""); load() }
  return <WorkspaceContext.Provider value={{
    ready: Boolean(data), error, retry, people: data?.people ?? [], meetings: data?.meetings ?? [], refresh,
  }}>{children}</WorkspaceContext.Provider>
}
