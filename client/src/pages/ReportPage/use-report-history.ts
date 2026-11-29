import { useEffect, useState } from "react"
import { useAccount, type AccountContextValue } from "../../features/account/context"
import { errorMessage } from "../../features/account/use-api-resource"
import type { LiveEvent } from "../../features/meeting-recording/use-live-session"

type Session = { session_id: string; created_at: string }
type RetainedSession = Session & { events: LiveEvent[] }

async function readEvents(api: AccountContextValue["api"], path: string, signal: AbortSignal) {
  const events: LiveEvent[] = []
  let after = 0
  for (;;) {
    const page = await api<LiveEvent[]>(path + "/events?after=" + after, { signal })
    events.push(...page.filter(row => row.type === "transcript.final" || row.type === "response"))
    if (page.length < 200) return events
    const next = page[page.length - 1].event_id
    if (!(next > after)) throw new Error("Transcript could not be loaded.")
    after = next
  }
}

export function reportSessionsPath(meetingId: string) {
  return `/api/meetings/${encodeURIComponent(meetingId)}/report/sessions`
}

export function useReportHistory(meetingId: string, reportVersion: string | undefined, updatedAt?: string) {
  const { api } = useAccount()
  const [revision, refresh] = useState(0)
  const [history, setHistory] = useState<{ version: string; sessions?: RetainedSession[]; error?: string }>()
  useEffect(() => {
    if (!reportVersion) return
    const version = reportVersion
    const controller = new AbortController()
    const { signal } = controller
    async function read() {
      await Promise.resolve()
      if (signal.aborted) return
      const result = await api<{ sessions: Session[] }>(reportSessionsPath(meetingId), { signal })
      const sessions = await Promise.all((result.sessions ?? []).map(async session => ({
        ...session, events: await readEvents(api, reportSessionsPath(meetingId) + "/" + encodeURIComponent(session.session_id), signal),
      })))
      if (!signal.aborted) setHistory({ version, sessions })
    }
    void read().catch(reason => { if (!signal.aborted) setHistory({ version, error: errorMessage(reason) }) })
    return () => controller.abort()
  }, [api, meetingId, reportVersion, updatedAt, revision])
  return { ...(history?.version === reportVersion ? history : undefined), reload: () => refresh(value => value + 1) }
}

export type ReportHistory = ReturnType<typeof useReportHistory>
