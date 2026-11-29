import { useEffect, useEffectEvent, useMemo, useState, useSyncExternalStore } from "react"
import { useTranslation } from "react-i18next"
import { apiPath } from "../../platform/backend/url"
import { readEvents } from "../../platform/backend/sse"
import { useAccount } from "../account/context"
import { Replies, servicePath, type Service, type Notification } from "./g2-replies"

export type Inbox = {ids:string[]; connected?:boolean; notificationsEnabled?:boolean; alertEligibleIds?:string[]}
type Status = "connecting" | "ready" | "retrying"

// Manual inboxes retain every accessible message. The meeting queue contains only
// live arrivals from this recording window that are still eligible for alerts.
export function useG2Replies(active: boolean, startedAt: string | undefined, service?: Service, onArrival?: (item: Notification) => void, onInbox?: (service:Service,inbox:Inbox) => void) {
  const [streamStatus,setStreamStatus] = useState<Status>("connecting")
  const [inbox,setInbox] = useState<Inbox>()
  const notify = useEffectEvent((item: Notification) => onArrival?.(item))
  const sync = useEffectEvent((service:Service,inbox:Inbox) => onInbox?.(service,inbox))
  const { api, token } = useAccount()
  const { i18n } = useTranslation()
  const replies = useMemo(() => new Replies(api, service === "gmail" ? undefined : startedAt, i18n.language), [api, startedAt, service, i18n.language])
  const state = useSyncExternalStore(replies.subscribe, replies.snapshot)
  useEffect(() => () => replies.dispose(), [replies])
  useEffect(() => {
    if (!active || !startedAt) return
    const lifetime = new AbortController()
    const timers = new Set<ReturnType<typeof setTimeout>>()
    const members = new Map<Service,Set<string>>()
    const seen = new Set<string>()
    const start = Date.parse(startedAt)
    const since = service === "gmail" ? new Date(0).toISOString() : startedAt
    const query = "?since=" + encodeURIComponent(since) + "&sync=1&include_muted=1"
    async function connect(provider: Service, delay = 1000) {
      const key = (id:string) => provider + ":" + id
      try {
        const response = await fetch(apiPath(servicePath(provider) + "/stream" + query), { headers: {
          Authorization: "Bearer " + token, Accept: "text/event-stream",
        }, signal: lifetime.signal, cache: "no-store" })
        if (!response.ok || !response.body) throw Error("Notification stream unavailable")
        await readEvents<Notification | Inbox>(response.body, [provider+".message",provider+".inbox"], event => {
          if (lifetime.signal.aborted) return
          setStreamStatus("ready")
          if ("ids" in event) {
            const ids = event.ids.map(key)
            const eligible = event.alertEligibleIds?.map(key)
            members.set(provider, new Set(service ? ids : eligible ?? ids))
            replies.synchronize(Array.from(members.values()).flatMap(ids => [...ids]))
            if (service) {
              const snapshot = {...event, ids, alertEligibleIds:eligible}
              setInbox(snapshot)
              sync(provider,snapshot)
            }
          } else {
            const item = {...event, service:provider, externalId:event.id, id:key(event.id), quick_replies:event.quick_replies ?? []}
            const arrival = item.alert === true && item.alertEligible !== false && !seen.has(item.id)
              && !!item.sent_at && Date.parse(item.sent_at) >= start
            seen.add(item.id)
            if (service || arrival || replies.snapshot().items.some(existing => existing.id === item.id)) {
              const activeIds = members.get(provider) ?? new Set<string>()
              activeIds.add(item.id)
              members.set(provider, activeIds)
              replies.receive(item)
            }
            if (arrival) notify(item)
          }
          delay = 1000
        })
      } catch { if (!lifetime.signal.aborted) setStreamStatus("retrying") }
      if (lifetime.signal.aborted) return
      const timer = setTimeout(() => {timers.delete(timer); void connect(provider, Math.min(30000, delay * 2))}, delay)
      timers.add(timer)
    }
    if (service) void connect(service)
    else { void connect("telegram"); void connect("gmail") }
    return () => {
      lifetime.abort()
      timers.forEach(clearTimeout)
      replies.pause()
      setInbox(undefined)
      setStreamStatus("connecting")
    }
  }, [active, replies, token, startedAt, service])
  return { replies, state, streamStatus, inbox, connected:inbox?.connected ?? (state.items.length ? true : undefined), unreadCount:replies.unreadCount(inbox?.ids) }
}
