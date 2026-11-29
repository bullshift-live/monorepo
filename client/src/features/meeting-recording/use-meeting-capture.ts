import { handleReplyInput } from "../glasses-inbox/reply-input"
import { AudioTestCapture } from "./audio-test"
import { useG2Replies } from "../glasses-inbox/use-g2-replies"
import { replyScreen } from "../glasses-inbox/g2-reply-screen"
import { useHintReader } from "./use-hint-reader"
import { useLensHint } from "./use-lens-hint"
import { categoryLabels, meetingTimeline } from "./meeting-timeline"
import { translateStatus } from "../../i18n"
import { useTranslation } from "react-i18next"
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react"
import { useNavigate } from "react-router-dom"
import { useWorkspace } from "../workspace/context"
import { type Meeting } from "../meetings/model"
import type { Glasses } from "../../platform/even-hub/context"
import type { NativeListModel, NativeSelection } from "../../platform/even-hub/native-list"
import type { GlassesInput } from "../../platform/even-hub/glasses-page"
import { fitLensLine, hintTextWidth } from "../../platform/even-hub/layout"
import { lensScreen } from "../../platform/even-hub/lens-frame"
import { CALIBRATION_SECONDS, VoiceCalibration } from "./voice-calibration"
import { SileroDetector } from "./silero/detector"
import { ContinuousDelivery } from "./continuous-delivery"
import { AudioTransport } from "./audio-transport"
import { Capture, type CapturePhase } from "./capture"
import { useAccount } from "../account/context"
import type { LiveSession } from "./use-live-session"
import { errorMessage } from "../account/use-api-resource"

type Menu = "listening" | "actions" | "pause" | "confirm"
type Choice = "Hint history" | "Open Telegram" | "Open Gmail" | "Request hint" | "Dismiss hint" | "Save moment" | "Return to listening" | "Resume listening" | "Main menu" | "End meeting" | "Cancel"

function actionIndex(choices: Choice[], selection: Choice | "", menu: Menu) {
  const index = selection ? choices.indexOf(selection) : -1
  // A replay or another client can dismiss the selected hint while the menu is open.
  return selection && index < 0 && menu === "actions" ? choices.indexOf("Return to listening") : Math.max(0, index)
}

export function useMeetingCapture({ meeting, glasses, live, hasVoiceProfile }: {
  meeting: Meeting; glasses: Glasses; live: LiveSession; hasVoiceProfile?: boolean
}) {
  const { t } = useTranslation()
  const { refresh } = useWorkspace()
  const { token, api } = useAccount()
  const navigate = useNavigate()
  const meetingId = meeting.id
  const [status, setStatus] = useState<{ phase: CapturePhase; message: string }>({ phase: "idle", message: "Ready" })
  const { events, ready, error, reconnect, send, session } = live
  const timeline = meetingTimeline(events)
  const { latestHint, results, marked } = timeline
  const markTarget = results.filter(row => row.type === "response" && row.transcript
    && !row.request_id?.startsWith("hint_") && !marked.has(row.event_id)).at(-1)
  const [{ menu, selection }, setNavigation] = useState<{ menu: Menu; selection: Choice | "" }>({ menu: "listening", selection: "" })
  const [inboxSince,setInboxSince] = useState<string>()
  const recordingStartedAt = useRef<number | null>(null)
  const [seconds, setSeconds] = useState(0)
  const [accountSaved, setAccountSaved] = useState(false)
  const [calibration, setCalibration] = useState(false)
  const [voiceSetup, setVoiceSetup] = useState(false)
  const [displayFailed, setDisplayFailed] = useState(false)
  const [ending, setEnding] = useState(false)
  const [displayRevision, redraw] = useState(0)
  const paintedRevision = useRef(0)
  const captureRef = useRef<Capture | undefined>(undefined)
  const { phase } = status
  const message = translateStatus(status.message)
  const ended = phase === "closed"
  const busy = phase === "starting" || phase === "stopping" || ending
  const clock = [Math.floor(seconds / 60), seconds % 60].map(value => String(value).padStart(2, "0")).join(":")
  const calibrating = calibration && !ended && phase !== "idle"
  const calibrationSaved = status.message === "Voice calibrated" || status.message === "Voice saved for future meetings"
  const offerVoiceRetry = ready && !busy && calibration && !calibrationSaved && phase === "idle"
  const offerVoiceSetup = ready && !busy && !hasVoiceProfile && !accountSaved && !calibration && menu === "listening" && phase === "idle"
  const { replies, state: notifications } = useG2Replies(phase === "recording" && !calibrating, inboxSince)
  const inboxActive = menu === "listening" && phase === "recording" && !calibrating &&
    notifications.items.length > 0 && notifications.stage !== "deferred"
  const reader = useHintReader(timeline.hints, timeline.dismissed, !busy && !calibration &&
    ((phase === "recording" && menu === "listening" && !inboxActive) ||
      (phase === "idle" && (menu === "listening" || menu === "pause"))))
  function showMenu(next: Menu) {
    setNavigation({ menu: next, selection: "" })
  }

  const inboxAction: Choice | undefined = (latestHint || notifications.stage === "deferred") && notifications.items.length
    ? notifications.items[0].service === "gmail" ? "Open Gmail" : "Open Telegram" : undefined
  const hasHint = Boolean(latestHint)
  const canMark = Boolean(markTarget)
  const hasHistory = Boolean(timeline.hints.length)
  const availableActions = useMemo(() => {
    const actions: Choice[] = []
    if (inboxAction) actions.push(inboxAction)
    if (ready) {
      actions.push("Request hint")
      if (hasHint) actions.push("Dismiss hint")
      if (canMark) actions.push("Save moment")
    }
    actions.push("End meeting", "Return to listening")
    if (hasHistory) actions.push("Hint history")
    return actions
  }, [inboxAction, ready, hasHint, canMark, hasHistory])
  const choices = useMemo(() => {
    if (menu === "actions" && phase === "recording") return availableActions
    const options: Choice[] = []
    if (menu === "pause" && phase === "idle" && !calibration) {
      options.push("Resume listening", "End meeting", "Main menu")
      if (hasHistory) options.push("Hint history")
    } else if (menu === "confirm" && (phase === "idle" || phase === "recording")) {
      options.push("Cancel", "End meeting")
    }
    return options
  }, [menu, phase, calibration, hasHistory, availableActions])
  const selected = actionIndex(choices, selection, menu)
  const menuBody = choices.map((choice, index) => (index === selected ? "> " : "") + t(choice)).join("\n")
  const hint = reader.preview
  const previewLine = fitLensLine(hint?.text.trim().split(/\r?\n/, 1)[0] ?? "", 500, hintTextWidth)
  const hintBody = useLensHint(previewLine, hint?.event_id)
  const lensView = hint ? "hint-preview"
    : !busy && !calibrating && choices.length ? "menu"
    : !calibrating && phase === "recording" ? "listening"
    : phase === "retry" ? "offline" : "message"
  const participant = meeting.participants?.join(", ") || meeting.title
  const source = hint?.hint?.sources?.[0]
  const sourceName = source?.kind === "mcp" ? source.title || source.server_name
    : source?.kind === "person_memory" ? t(source.memory_kind === "commitment" ? "Commitment from a prior meeting" : "Prior meeting report")
    : source?.kind === "knowledge" ? source.source_title || source.title
    : source?.title || source?.filename
  const hintLabel = hint?.hint && t(categoryLabels[hint.hint.type] ?? "HINT")
  const hintCaption = hintLabel && fitLensLine([hintLabel, sourceName].filter(Boolean).join(" · "), 500, hintTextWidth)
  const recordingHint = [hintCaption, hintBody].filter(Boolean).join("\n")
  const sampleText = t("Tomorrow morning I will check the delivery time, call my colleague and confirm where we should meet.")
  const goals = meeting.goals.map((goal, index) => `${index + 1}. ${goal}`).join("\n")
  const { heading, body, footer } = ended ? lensScreen(t("MEETING ENDED"), meeting.title, clock)
    : phase === "mic-error" ? lensScreen(t("REC?"), t("Microphone stop unconfirmed"), t("Press to retry"))
    : voiceSetup && phase === "idle" ? lensScreen(t("VOICE CALIBRATION"), sampleText,
      t("Tap — record voice") + " ·\n" + t("Double tap — back"))
    : voiceSetup && calibrating && phase === "recording" ? lensScreen(`${t("VOICE CALIBRATION")} — ${clock}`, sampleText,
      t("Tap — save sample") + " ·\n" + t("Double tap — cancel"))
    : calibrating ? lensScreen(t("VOICE CALIBRATION"), phase === "recording" ? t("Speak in your normal voice") + " · " + clock + " / 01:00" : message,
      phase === "recording" ? t("Press to save sample") : undefined)
    : hint ? lensScreen(phase === "recording" ? `${t("LISTENING · REC")}  ${clock}`
      : menu === "pause" ? `${t("PAUSED")} · ${clock}` : t("HINT"), recordingHint, t("Tap to expand"))
    : choices.length && !busy ? lensScreen(menu === "actions" ? `${t("LISTENING · REC")}  ${clock}`
      : menu === "confirm" ? t("End this meeting?") : `${t("PAUSED")} · ${clock}`, menuBody, menu === "pause" ? t("Double tap · Main menu") : t("Swipe to move · Press to select"))
    : phase === "recording" ? lensScreen(`${t("LISTENING · REC")}  ${clock}`, meeting.title, t("Tap to pause · Swipe for actions · Double tap for home"))
    : phase === "retry" ? lensScreen(`${t("NOT LISTENING")}  ${clock}`, t("Connection interrupted"), t("Press to retry delivery"))
    : busy ? lensScreen(phase === "starting" ? t("CONNECTING") : ending ? t("ENDING MEETING") : t("PROCESSING AUDIO"), meeting.title)
    : calibration ? lensScreen(t("VOICE CALIBRATION"), message,
      [t("Tap — start meeting"), offerVoiceRetry && t("Swipe up — try again")].filter(Boolean).join(" ·\n"))
    : lensScreen(`${t("READY")} — ${meeting.title}`, goals,
      t("Tell participants · Tap — start") + "\n" + t(offerVoiceSetup ? "Swipe up — voice · Double tap — menu" : "Double tap — main menu"))

  const test = useRef<AudioTestCapture | undefined>(undefined)
  const testLifetime = useRef<AbortSignal | undefined>(undefined)
  const [testStatus,setTestStatus]=useState("")
  const [testBusy,setTestBusy]=useState(false)
  const testScope: unknown = import.meta.env.VITE_LIVE_AUDIO_TEST_MEETING
  const testAvailable = location.hostname === "127.0.0.1" && (testScope === "*" || testScope === meetingId)
  const testDeadline = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  function finishTest() {
    clearTimeout(testDeadline.current)
    const recording=test.current
    if(!recording) return
    test.current=undefined
    void recording.finish().then(seconds=>setTestStatus(seconds > 0 ? t("Test recording saved")+` · ${seconds.toFixed(1)} s` : t("Microphone returned no audio")))
      .catch(()=>setTestStatus(t("Test recording incomplete"))).finally(()=>setTestBusy(false))
  }
  async function startTest() {
    const current=session.current, lifetime=testLifetime.current
    if (!testAvailable || !current || !lifetime || lifetime.aborted || testBusy || captureRef.current?.phase!=="idle" || !ready) return
    setTestBusy(true)
    try {
      const recording=await AudioTestCapture.start(api,meetingId,current)
      if (lifetime.aborted || captureRef.current?.phase!=="idle" || session.current!==current) {
        await recording.finish();setTestBusy(false);return
      }
      test.current=recording
      setTestStatus(t("Test recording active"))
      testDeadline.current = setTimeout(() => {
        if (test.current === recording) {
          void captureRef.current?.stop()
          finishTest()
        }
      }, recording.limitMs)
      activate()
    } catch {setTestStatus(t("Test recording unavailable"));setTestBusy(false)}
  }
  const finishTestEvent=useEffectEvent(finishTest)
  function recordCalibration(saveToAccount = false) {
    const capture = captureRef.current
    const sessionId = session.current
    if (!capture || capture.phase !== "idle" || busy || ended || !ready || !sessionId) return
    setDisplayFailed(false)
    showMenu("listening")
    setCalibration(true)
    void capture.start(() => new VoiceCalibration(api, meetingId, sessionId, saveToAccount))
  }

  function activate() {
    const capture = captureRef.current
    if (!capture || busy || ended) return
    switch (capture.phase) {
      case "idle": {
        if (!ready || !session.current) return
        setDisplayFailed(false)
        showMenu("listening")
        setVoiceSetup(false)
        setCalibration(false)
        setSeconds(0)
        void capture.start()
        break
      }
      case "recording":
      case "mic-error": void capture.stop(); break
      case "retry": void capture.retry(); break
    }
  }

  const reading = !busy && !calibrating && (phase === "recording" || phase === "idle") ? reader.display : undefined
  const notificationsVisible = !reading && inboxActive
  const notification = notificationsVisible ? replyScreen(notifications, heading, t) : undefined
  const overlay = reading ?? notification
  const quote = notification?.quote
  const displayHeading = reading && phase === "recording" ? `${t("LISTENING · REC")} · ${reading.heading}` : overlay?.heading ?? heading
  const displayBody = overlay?.body ?? body
  const displayFooter = overlay?.footer ?? footer
  const displayView = overlay?.view ?? lensView
  const displayPerson = overlay?.participant ?? ((lensView === "hint-preview" || notifications.stage === "deferred") && notifications.items.length
    ? t("{{count}} msg", {count:notifications.items.length}) : participant)

  async function leaveMeeting() {
    const capture = captureRef.current
    if (!capture || ending) return
    await capture.stop()
    // Stay on the retry screen if the microphone or final delivery needs attention.
    if (captureRef.current === capture && capture.phase === "idle") void navigate("/meetings")
  }

  const showNative = !overlay && lensView === "menu"
  const meetingList = useMemo<NativeListModel | undefined>(() => showNative && menu !== "listening" ? {
    name: menu,
    title: menu === "confirm" ? t("End this meeting?") : t(menu === "pause" ? "PAUSED" : "LISTENING · REC"),
    rows: choices.map(choice => ({ id: choice, label: t(choice) })),
  } : undefined, [showNative, menu, choices, t])
  const nativeList = notification?.nativeList ?? reading?.nativeList ?? meetingList
  function chooseAction(choice: Choice) {
    if (menu === "actions") showMenu("listening")
    switch (choice) {
      case "Open Gmail":
      case "Open Telegram": replies.open(); break
      case "Hint history": reader.history(); break
      case "Request hint": send({ action: "next_hint" }); break
      case "Dismiss hint": if (latestHint) send({ action: "dismiss_hint", target_event_id: latestHint.event_id }); break
      case "Save moment": if (markTarget) send({ action: "mark_moment", target_event_id: markTarget.event_id }); break
      case "Main menu": void leaveMeeting(); break
      case "Resume listening": activate(); break
      case "Cancel": showMenu(phase === "recording" ? "actions" : "pause"); break
      case "End meeting":
        if (menu === "confirm") void endMeeting()
        else showMenu("confirm")
        break
    }
  }
  const selectAction = useEffectEvent(({ list, id }: NativeSelection) => {
    if (!nativeList || list !== nativeList.name) return
    if (list === "hint-history") return reader.selectHistory(id)
    if (list === "mail-actions" || list === "reply-options") return replies.selectInboxRow(id)
    const choice = choices.find(option => option === id)
    if (choice) chooseAction(choice)
  })

  const onGlassesInput = useEffectEvent((input: GlassesInput) => {
    if (voiceSetup && phase === "idle") {
      if (input === "tap") recordCalibration()
      if (input === "double-tap") setVoiceSetup(false)
      return
    }
    if (voiceSetup && input === "double-tap") {
      void captureRef.current?.cancel()
      return
    }
    if (reading && reader.handle(input)) {
      if (input === "double-tap" && notifications.items.length) replies.deferCard()
      return
    }
    if (input === "double-tap") {
      void leaveMeeting()
      return
    }
    if (busy || ended) return
    if (notificationsVisible) {
      if (handleReplyInput(replies, input, false, () => showMenu("actions"))) return
    }
    if (hint && input === "tap") {
      reader.open(hint)
      return
    }
    if (hint && phase === "idle" && (input === "up" || input === "down")) {
      reader.hidePreview()
      return
    }
    if (input === "up" || input === "down") {
      if (input === "up" && (offerVoiceSetup || offerVoiceRetry)) {
        setVoiceSetup(true)
        return
      }
      const step = input === "up" ? -1 : 1
      setNavigation(current => {
        if (current.menu === "listening" && !calibrating && phase === "recording") {
          return { menu: "actions", selection: "" }
        }
        // The first swipe can open the menu before React paints the next frame.
        const options = current.menu === "actions" && phase === "recording" ? availableActions : choices
        if (!options.length) return current
        const index = actionIndex(options, current.selection, current.menu)
        return { ...current, selection: options[(index + options.length + step) % options.length] }
      })
    } else if (input === "tap") {
      if (!choices.length) activate()
      else {
        chooseAction(choices[selected])
      }
    }
  })

  const closeReader = useEffectEvent(reader.close)
  const onPhoneHidden = useEffectEvent(() => {
    // Calibration is a short, explicitly timed sample; background timers can be throttled.
    if (calibration) void captureRef.current?.stop()
  })

  useEffect(() => {
    const lifetime = new AbortController()
    testLifetime.current=lifetime.signal
    const sileroEnabled = import.meta.env.VITE_SILERO_VAD === "1"
    let warmDetector = sileroEnabled ? new SileroDetector() : undefined
    void warmDetector?.start().catch(() => { /* Recording can use the level detector if loading fails. */ })
    let previousPhase: CapturePhase = "idle"
    const capture = new Capture(glasses.microphone, (phase, message) => {
      if (lifetime.signal.aborted) return
      if (phase === "recording" && previousPhase !== phase) setInboxSince(new Date().toISOString())
      if (phase !== previousPhase) closeReader()
      previousPhase = phase
      if (phase === "stopping") showMenu("pause")
      if (phase === "idle") {
        setVoiceSetup(false)
        if (message === "Recording cancelled") {
          setCalibration(false)
          showMenu("listening")
        }
      }
      if (message === "Voice saved for future meetings") setAccountSaved(true)
      setStatus({ phase, message })
      if (phase === "idle" || phase === "closed") finishTestEvent()
    }, onFailure => {
      const sessionId = session.current
      if (!sessionId) throw new Error("Live session unavailable")
      const detector = warmDetector ?? (sileroEnabled ? new SileroDetector() : undefined)
      warmDetector = undefined
      return new ContinuousDelivery(() => new AudioTransport(meetingId, token, () => {}, sessionId), onFailure, detector, import.meta.env.VITE_SILERO_GAIN !== "0")
    })
    captureRef.current = capture
    const simulator = new URLSearchParams(location.search).has("simulator")
    const restoreDisplay = () => {
      if (recordingStartedAt.current !== null) setSeconds(Math.floor((performance.now() - recordingStartedAt.current) / 1000))
      redraw(value => value + 1)
    }
    const unsubscribe = glasses.listen({
      selectRow: row => selectAction(row),
      audio: pcm => { test.current?.append(pcm); capture.audio(pcm) },
      input: input => {
        if (lifetime.signal.aborted) return
        if (input === "foreground") restoreDisplay()
        if (input === "disconnect") void capture.disconnect()
        if (input === "tap" || input === "up" || input === "down" || input === "double-tap") onGlassesInput(input)
        if ((input === "background" && !simulator) || input === "exit") void capture.stop()
      },
    })
    const close = () => {
      if (lifetime.signal.aborted) return
      lifetime.abort()
      warmDetector?.dispose()
      void capture.close().finally(() => { finishTestEvent(); unsubscribe() })
      captureRef.current = undefined
    }
    const onVisibility = () => {
      if (!document.hidden) restoreDisplay()
      else if (!simulator) onPhoneHidden()
    }
    window.addEventListener("focus", restoreDisplay)
    document.addEventListener("visibilitychange", onVisibility)
    window.addEventListener("pagehide", close, { once: true })
    return () => {
      window.removeEventListener("focus", restoreDisplay)
      document.removeEventListener("visibilitychange", onVisibility)
      window.removeEventListener("pagehide", close)
      close()
    }
  }, [glasses, meetingId, token, session])

  useEffect(() => {
    const capture = captureRef.current
    const force = paintedRevision.current !== displayRevision
    paintedRevision.current = displayRevision
    void glasses.updateText({ heading:displayHeading, body:displayBody, footer:displayFooter, quote, nativeList, notice: meetingList && menu !== "confirm" ? clock : undefined }, displayView, displayPerson, force).catch(() => {
      if (!capture || capture !== captureRef.current) return
      setDisplayFailed(true)
      if (capture.phase === "starting" || capture.phase === "recording") void capture.stop()
    })
  }, [glasses, displayHeading, displayBody, displayFooter, quote, displayView, displayPerson, displayRevision, nativeList, meetingList, menu, clock])

  useEffect(() => {
    if (phase !== "recording") return
    const stopTimer = calibration ? setTimeout(() => void captureRef.current?.stop(), CALIBRATION_SECONDS * 1000) : undefined
    const startedAt = performance.now()
    recordingStartedAt.current = startedAt
    const tick = () => setSeconds(Math.floor((performance.now() - startedAt) / 1000))
    tick()
    const timer = setInterval(tick, 1000)
    return () => {
      clearInterval(timer)
      clearTimeout(stopTimer)
      recordingStartedAt.current = null
    }
  }, [phase, calibration])

  async function endMeeting() {
    const capture = captureRef.current
    if (busy || !capture || (capture.phase !== "idle" && capture.phase !== "recording")) return
    setEnding(true)
    try {
      if (capture.phase === "recording") await capture.stop()
      if (capture.phase !== "idle") return
      await api(`/api/meetings/${meetingId}/end`, { method: "POST" })
      setStatus({ phase: "closed", message: t("Meeting ended.") })
      void navigate(`/meetings/${meetingId}/report`)
      void refresh().catch(() => {})
    } catch (error) {
      setStatus({ phase: "idle", message: errorMessage(error) })
    } finally {
      setEnding(false)
    }
  }

  return { testAvailable,testBusy,testStatus,startTest, events, timeline, ready, error, reconnect, send, phase, ending, calibrating, calibration, busy, ended, message, accountSaved, clock, displayFailed, activate, recordCalibration, stopCalibration: () => captureRef.current?.stop(), endMeeting }
}
