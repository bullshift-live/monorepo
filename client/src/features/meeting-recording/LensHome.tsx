import type { NativeListModel, NativeSelection } from "../../platform/even-hub/native-list"
import { lensScreen } from "../../platform/even-hub/lens-frame"
import { useTranslation } from "react-i18next"
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react"
import { matchPath, useLocation, useNavigate } from "react-router-dom"
import { useWorkspace } from "../workspace/context"
import { dateKey } from "../meetings/model"
import { useGlasses } from "../../platform/even-hub/context"
import { fitLensLine } from "../../platform/even-hub/layout"
import type { GlassesInput } from "../../platform/even-hub/glasses-page"

import { useG2Replies, type Inbox } from "../glasses-inbox/use-g2-replies"
import { replyScreen } from "../glasses-inbox/g2-reply-screen"
import { handleReplyInput } from "../glasses-inbox/reply-input"

import { useAccount } from "../account/context"
import { useWorkspaceEvents } from "../account/workspace-events"
import { serviceName, type Service, type Notification } from "../glasses-inbox/g2-replies"
import { arrivalServices, arrivalWindow, type Arrival } from "../glasses-inbox/home-arrivals"

const preferencePath = "/api/glasses/notification-preferences"
const preferenceEvent = "glasses-notification-preferences-changed"

export function LensHome() {
  const { t } = useTranslation()
  const { api } = useAccount()
  const glasses = useGlasses()
  const { meetings } = useWorkspace()
  const events = useWorkspaceEvents()
  const [selection, setSelection] = useState<{ id: string; index: number }>()
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const active = !pathname.endsWith("/live")
  const reportId = matchPath("/meetings/:meetingId/report", pathname)?.params.meetingId
  const report = meetings.find(meeting => meeting.id === reportId)
  const day = dateKey()
  const today = useMemo(() => meetings.filter(meeting => meeting.date === day && meeting.status !== "Finished"), [meetings, day])
  const nativeMeetings = useMemo<NativeListModel>(() => ({
    name: "meetings", title: t("Today") + " · " + today.length,
    rows: today.map(meeting => ({ id: meeting.id, label: meeting.time + "  " + meeting.title })),
  }), [today, t])
  const [section,setSection] = useState<"meetings" | "integrations" | Service>("meetings")
  const integrations = section !== "meetings" && active && !report && Boolean(glasses)

  const [arrivals,setArrivals] = useState<Arrival[]>([])
  const [now,setNow] = useState(0)
  const [rotationStart,setRotationStart] = useState(0)
  const [saved,setSaved] = useState<boolean>()
  function arrive(item: Notification) {
    if (saved === false || section !== "meetings" || !item.service) return
    const time = Date.now()
    const provider = item.service
    if (!arrivals.some(a => a.until > time)) setRotationStart(time)
    setNow(time)
    setArrivals(previous => [...previous.filter(a => a.until > time && a.id !== item.id), {id:item.id,service:provider,until:time + arrivalWindow}])
  }
  const [saving,setSaving] = useState(false)
  const [saveError,setSaveError] = useState(false)
  const version = useRef(0)
  const writing = useRef(false)
  function synchronize(service:Service, inbox:Inbox) {
    const eligible = new Set(inbox.alertEligibleIds ?? inbox.ids)
    setArrivals(previous => previous.filter(item => item.service !== service || eligible.has(item.id)))
    if (inbox.notificationsEnabled !== undefined) {
      ++version.current
      setSaved(inbox.notificationsEnabled)
      if (!inbox.notificationsEnabled) setArrivals([])
    }
  }
  const streaming = active && !report && Boolean(glasses)
  const telegram = useG2Replies(streaming, glasses?.startedAt, "telegram", arrive, synchronize)
  const gmail = useG2Replies(streaming, glasses?.startedAt, "gmail", arrive, synchronize)
  const services = {telegram,gmail}
  useEffect(() => {
    if (!streaming) return
    const lifetime = new AbortController()
    function refresh() {
      const request = ++version.current
      void api<{enabled:boolean}>(preferencePath,{signal:lifetime.signal}).then(value => {
        if (lifetime.signal.aborted || request !== version.current) return
        setSaved(value.enabled)
        if (!value.enabled) setArrivals([])
      }).catch(() => {})
    }
    refresh()
    window.addEventListener(preferenceEvent, refresh)
    const unsubscribe = events.subscribe(changed => {
      if (changed.has("notifications") || changed.has("all")) refresh()
    })
    return () => {unsubscribe(); lifetime.abort(); window.removeEventListener(preferenceEvent,refresh)}
  }, [api, events, streaming])
  async function toggle() {
    if (saved === undefined || writing.current) return
    writing.current = true
    ++version.current
    setSaving(true)
    setSaveError(false)
    try {
      const result = await api<{enabled:boolean}>(preferencePath, {method:"PATCH",body:JSON.stringify({enabled:!saved})})
      setSaved(result.enabled)
      if (!result.enabled) setArrivals([])
      window.dispatchEvent(new Event(preferenceEvent))
    } catch {setSaveError(true)}
    finally {writing.current = false; setSaving(false)}
  }
  const [menuIndex,setMenuIndex] = useState(0)
  const integrationRows = useMemo(() => {
    const rows: { id: Service | "preferences"; label: string }[] = []
    if (telegram.connected) rows.push({ id: "telegram", label: serviceName.telegram + " · " + telegram.unreadCount })
    if (gmail.connected) rows.push({ id: "gmail", label: serviceName.gmail + " · " + gmail.unreadCount })
    rows.push({ id: "preferences", label: t("Notifications on glasses") + " · " +
      (saving || saved === undefined ? "…" : t(saved ? "On" : "Off")) })
    return rows
  }, [telegram.connected, telegram.unreadCount, gmail.connected, gmail.unreadCount, saving, saved, t])
  const entries = integrationRows.map(row => row.label)
  const selectedEntry = Math.min(menuIndex, entries.length - 1)
  const selectedService = section === "gmail" ? "gmail" : "telegram"
  const {state,replies,streamStatus} = services[selectedService]
  const browsing = integrations && (section === "telegram" || section === "gmail") && services[section].connected
  const activeArrivals = arrivals.filter(item => {
    const inbox = services[item.service].inbox
    return (inbox?.alertEligibleIds ?? inbox?.ids)?.includes(item.id)
  })
  const hasArrivals = arrivals.length > 0
  useEffect(() => {
    if (!hasArrivals) return
    const timer = setInterval(() => {
      const time = Date.now()
      setNow(time)
      setArrivals(previous => previous.filter(item => item.until > time))
    }, 200)
    return () => clearInterval(timer)
  }, [hasArrivals])
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches
  const labels = arrivalServices(activeArrivals, now, Math.max(0,now - rotationStart), reduced)
  const rows = today.map(meeting => meeting.time + "  " + meeting.title)
  const selectionIndex = today.findIndex(meeting => meeting.id === selection?.id)
  const selected = selectionIndex >= 0 ? selectionIndex : Math.max(0, Math.min(selection?.index ?? 0, today.length - 1))
  const start = Math.max(0, selected - 3)
  const lines = rows.slice(start, start + 4).map((label, row) =>
    fitLensLine((selected === row + start ? "> " : "") + label, 500))
  const menu = !report && !integrations && rows.length > 0
  const home = report
    ? lensScreen(t("Meeting ended"), report.title, [t("Open the report on your phone"), t("Double tap · Main menu")].join("\n"))
    : lensScreen(selected < today.length ? `${t("Today")} · ${selected + 1}/${today.length}` : t("Today"),
      lines.join("\n") || t("No meetings today"), t("Double tap · Integrations"))
  const overlay = browsing ? replyScreen(state,serviceName[selectedService],t,true) : undefined
  const {heading,body,footer} = overlay ?? (browsing ? lensScreen(serviceName[selectedService],
    streamStatus === "ready" ? t("No unread messages") : streamStatus === "retrying" ? t("Reconnecting…") : t("Loading…"),
    t("Double tap · Integrations")) : integrations ? lensScreen(t("Integrations"),
      entries.map((label,i) => (i === selectedEntry ? "> " : "") + label).join("\n"),
      saveError ? t("Could not save · Tap to retry") : t("Double tap · Back to meetings")) : home)
  const view = overlay?.view ?? (browsing ? "inbox-empty" : integrations ? "menu" : menu ? "home" : "message")
  const arrivalLabel = labels.length === 1 ? t(labels[0] === "telegram" ? "New Telegram message" : "New Gmail message") : labels.map(name => serviceName[name]).join(" + ")
  const pulse = arrivalLabel && !reduced && Math.floor((now - rotationStart) / 800) % 2 === 0 ? " ●" : ""
  const notice = !integrations && !report ? (saved === false ? "" : arrivalLabel + pulse) : undefined
  const participant = overlay?.participant
  const quote = overlay?.quote
  const homeList = useMemo<NativeListModel | undefined>(() => {
    if (menu) return nativeMeetings
    if (integrations && !browsing) return {name: "integrations", title: t("Integrations"), rows: integrationRows}
    if (browsing && state.items.length && (state.stage === "carousel" || state.stage === "card")) {
      return {name: selectedService, title: serviceName[selectedService] + " · " + state.items.length,
        rows: state.items.map(item => ({id: item.id, label: item.name + " · " + (item.subject || item.text)}))}
    }
  }, [nativeMeetings, menu, integrations, browsing, t, integrationRows, state.items, state.stage, selectedService])
  const nativeList = overlay?.nativeList ?? homeList
  function enterService(provider: Service) {
    if (services[provider].state.stage === "deferred") services[provider].replies.open()
    setSection(provider)
  }
  const handleInput = useEffectEvent((input: GlassesInput) => {
    if (browsing) {
      const exit = () => setSection("meetings")
      if (input === "double-tap" && state.stage === "reading" && (state.mail?.failed || state.mail?.loading)) {
        replies.leaveReader()
        exit()
      } else if (input === "double-tap" || (!state.items.length && input === "tap")) setSection("integrations")
      else handleReplyInput(replies,input,true,exit)
      return
    }
    if (integrations) {
      if (input === "double-tap") setSection("meetings")
      if (input === "up" || input === "down") setMenuIndex(previous => (Math.min(previous, entries.length - 1) + entries.length + (input === "up" ? -1 : 1)) % entries.length)
      if (input === "tap") {
        const provider = integrationRows[selectedEntry].id
        if (provider !== "preferences") enterService(provider)
        else void toggle()
      }
      return
    }
    if (report) {
      if (input === "tap" || input === "double-tap") void navigate("/meetings")
      return
    }
    if (rows.length && (input === "up" || input === "down")) {
      const step = input === "up" ? -1 : 1
      setSelection(previous => {
        const current = today.findIndex(meeting => meeting.id === previous?.id)
        const index = current >= 0 ? current : Math.min(previous?.index ?? 0, today.length - 1)
        const next = (index + today.length + step) % today.length
        return { id: today[next].id, index: next }
      })
    }
    if (input === "double-tap" || (!rows.length && input === "tap")) {
      setArrivals([])
      setMenuIndex(0)
      setSection("integrations")
    } else if (input === "tap" && today[selected]) void navigate(`/meetings/${today[selected].id}/live`)
  })

  const selectRow = useEffectEvent(({list, id}: NativeSelection) => {
    if (!active || list !== nativeList?.name) return
    if (list === "reply-options" || list === "mail-actions") {
      replies.selectInboxRow(id)
      if (replies.snapshot().stage === "deferred") setSection("meetings")
    } else if (list === "integrations") {
      if (id === "preferences") void toggle()
      else if ((id === "telegram" || id === "gmail") && services[id].connected) enterService(id)
    } else if (browsing && list === selectedService) replies.open(id)
    else if (menu) {
      const index = today.findIndex(meeting => meeting.id === id)
      if (index >= 0) {
        setSelection({ id, index })
        void navigate(`/meetings/${id}/live`)
      }
    }
  })
  useEffect(() => {
    if (active && glasses) return glasses.listen({ selectRow: row => selectRow(row), input: input => handleInput(input) })
  }, [active, glasses])
  useEffect(() => {
    if (active) void glasses?.updateText({ heading, body, footer, quote, notice, nativeList }, view, participant).catch(() => {})
  }, [active, glasses, heading, body, footer, quote, notice, view, participant, nativeList])

  return null
}
