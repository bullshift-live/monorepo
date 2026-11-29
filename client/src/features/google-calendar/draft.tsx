import { createContext, useContext, useState, type ReactNode } from "react"
import type { CalendarEvent } from "./calendar"

const DraftContext = createContext<{
  event: CalendarEvent | null
  select: (event: CalendarEvent | null) => void
} | null>(null)

export function CalendarDraftProvider({ children }: { children: ReactNode }) {
  const [event, select] = useState<CalendarEvent | null>(null)
  return <DraftContext.Provider value={{ event, select }}>{children}</DraftContext.Provider>
}

export function useCalendarDraft() {
  const value = useContext(DraftContext)
  if (!value) throw new Error("CalendarDraftProvider is required")
  return value
}
