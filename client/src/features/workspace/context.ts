import { createContext, useContext } from "react"
import type { Meeting } from "../meetings/model"

export type Person = { id: string; name: string; notes: string; emails?: string[]; telegram_chat_id?: string | null }

export const WorkspaceContext = createContext<{
  ready: boolean
  error: string
  retry: () => void
  meetings: Meeting[]
  people: Person[]
  refresh: () => Promise<void>
} | null>(null)

export function useWorkspace() {
  const workspace = useContext(WorkspaceContext)
  if (!workspace) throw new Error("Missing workspace provider")
  return workspace
}
