import { displayError } from "../../platform/display-error.ts"
import { socketUrl } from "../../platform/backend/url"
import { useEffect, useRef, useState } from "react"
import { useAccount } from "../account/context"
import { errorMessage } from "../account/use-api-resource"


const HANDSHAKE_TIMEOUT_MS = 15_000

type HintSource =
  | { id: string; kind?: undefined; material_id: string; title: string; filename: string | null; url: string | null; ordinal: number; excerpt: string }
  | { id: string; kind: "knowledge"; title: string; source_title?: string; locator?: string; excerpt: string; url?: string }
  | { id: string; kind: "person_memory"; memory_kind: "commitment" | "report"; meeting_id: string; source_id: string }
  | { id: string; kind: "mcp"; server_name: string; title?: string | null; locator?: string | null; source_id?: string | null; excerpt: string; url?: string | null }

export type SpokenSegment = {
  guest_confirmed?: boolean
  speaker_reviewed?: boolean
  speaker: string
  transcript: string
  person_id?: string
  person_name?: string
  packet_speaker?: number
  guest_tag?: number
}

export type LiveEvent = {
  guest_confirmed?: boolean
  event_id: number
  type: string
  request_id?: string
  transcript?: string
  text?: string
  speaker?: string
  hint?: { type: string; sources?: HintSource[]; evidence?: "cited" | "unconfirmed" | null } | null
  action?: string
  target_event_id?: number
  segments?: SpokenSegment[]
  segment_index?: number
  person_id?: string
  person_name?: string
  guest_tag?: number
  goal_id?: string
  goal_status?: string
  stage?: string
  code?: string
  message?: string
}
type Action = { action: "next_hint" | "mark_moment" | "dismiss_hint" | "set_goal_status"; target_event_id?: number; goal_id?: string; status?: string }

export type LiveSession = ReturnType<typeof useLiveSession>

export function useLiveSession(meetingId: string) {
  const { api, token } = useAccount()
  const [events, setEvents] = useState<LiveEvent[]>([])
  const [ready, setReady] = useState(false)
  const [error, setError] = useState("")
  const [attempt, setAttempt] = useState(0)
  const socket = useRef<WebSocket>(null)
  const session = useRef<string>(undefined)
  const last = useRef(0)
  useEffect(() => {
    const controller = new AbortController()
    let ws: WebSocket | undefined
    let handshakeTimer: number | undefined
    async function connect() {
      // StrictMode can clean up the effect before it actually starts a session.
      await Promise.resolve()
      if (controller.signal.aborted) return
      const path = `/api/meetings/${encodeURIComponent(meetingId)}`
      const { session_id } = await api<{ session_id: string }>(path + "/live-sessions", { method: "POST", signal: controller.signal })
      if (controller.signal.aborted) return
      if (session.current !== session_id) {
        last.current = 0
        setEvents([])
      }
      session.current = session_id
      const url = socketUrl(path + "/live")
      const client = new WebSocket(url)
      ws = client
      socket.current = client
      handshakeTimer = window.setTimeout(() => {
        setReady(false)
        setError(previous => previous || "Live connection timed out. Reconnect to resume.")
        client.onmessage = null
        client.close()
      }, HANDSHAKE_TIMEOUT_MS)
      client.onopen = () => client.send(JSON.stringify({
        type: "session.start", access_token: token, session_id, after_event_id: last.current,
      }))
      client.onmessage = ({ data }) => {
        if (controller.signal.aborted) return
        if (typeof data !== "string") return
        let event: LiveEvent
        try { event = JSON.parse(data) as LiveEvent } catch { return }
        if (!event || typeof event.type !== "string") return
        if (event.type === "error") setError(displayError(event.message, "Live action failed."))
        if (event.type === "session.resumed") {
          clearTimeout(handshakeTimer)
          setReady(true)
          setError("")
        }
        if (Number.isSafeInteger(event.event_id) && event.event_id > last.current) {
          last.current = event.event_id
          setEvents(previous => !previous.length || previous[previous.length - 1].event_id < event.event_id
            ? [...previous, event] : mergeEvents(previous, [event]))
        }
      }
      client.onclose = () => {
        clearTimeout(handshakeTimer)
        if (!controller.signal.aborted) {
          setReady(false)
          setError(previous => previous || "Live connection closed. Reconnect to resume.")
        }
      }
    }
    void connect().catch(cause => { if (!controller.signal.aborted) setError(errorMessage(cause)) })
    return () => {
      controller.abort()
      clearTimeout(handshakeTimer)
      if (ws) { ws.onopen = null; ws.close() }
      socket.current = null
    }
  }, [api, token, meetingId, attempt])

  function send(action: Action) {
    if (!ready || socket.current?.readyState !== WebSocket.OPEN) return
    try {
      socket.current.send(JSON.stringify({ type: "meeting.action", ...action }))
      setError("")
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }
  function reconnect() {
    setReady(false)
    setError("")
    setAttempt(value => value + 1)
  }
  return { events, ready, error, reconnect, send, session }
}

function mergeEvents(previous: LiveEvent[], incoming: LiveEvent[]) {
  const byId = new Map(previous.map(event => [event.event_id, event]))
  for (const event of incoming) byId.set(event.event_id, event)
  return [...byId.values()].sort((a, b) => a.event_id - b.event_id)
}
