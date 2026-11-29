import type { NativeSelection } from "./native-list"
import {
  CreateStartUpPageContainer,
  type EvenAppBridge,
  OsEventTypeList,
  StartUpPageCreateResult,
  TextContainerProperty,
  TextContainerUpgrade,
  waitForEvenAppBridge,
} from "@evenrealities/even_hub_sdk"

import { lensFrame, lensScreen, type LensScreen, type LensView } from "./lens-frame"
import { fitLensText, formatLensScreen, lensDisplay } from "./layout"

import { NativeListRenderer } from "./native-list"

const textContainer = { containerID: 1, containerName: "main" }
export type GlassesInput = "tap" | "double-tap" | "background" | "foreground" | "exit" | "disconnect" | "up" | "down"
interface GlassesHandlers {
  audio(pcm: Uint8Array): void
  input(input: GlassesInput): void
  selectRow?(row: NativeSelection): void
}

export async function openGlassesPage(initialText: string, simulator: boolean, signal: AbortSignal, existingBridge?: EvenAppBridge, rebuild = false) {
  const bridge = existingBridge ?? await waitForEvenAppBridge()
  signal.throwIfAborted()
  const container = new CreateStartUpPageContainer({
    containerTotalNum: 1,
    textObject: [new TextContainerProperty({
      ...textContainer, xPosition: 0, yPosition: 0, width: lensDisplay.width, height: lensDisplay.height,
      paddingLength: lensDisplay.padding, isEventCapture: 1, content: fitLensText(initialText),
    })],
  })
  if (rebuild) {
    // An older host can retain the existing container across a reconnection.
    const restored = typeof bridge.rebuildPageContainer === "function"
      ? await bridge.rebuildPageContainer(container)
      : await bridge.textContainerUpgrade(new TextContainerUpgrade({ ...textContainer, content: fitLensText(initialText) }))
    if (!restored) throw new Error("Glasses display unavailable")
  } else if (await bridge.createStartUpPageContainer(container) !== StartUpPageCreateResult.success) {
    throw new Error("Glasses display unavailable")
  }

  const desktopMic = simulator && location.hostname === "127.0.0.1" &&
    new URLSearchParams(location.search).get("mic") === "desktop"
  let releaseMic: (() => Promise<boolean>) | undefined
  let input: AbortController | undefined
  let emit: GlassesHandlers | undefined
  let lastAudioAt = 0
  let closed = false
  let revision = 0
  let displayWrite = Promise.resolve()
  let layout = ""
  let displayed: ReturnType<typeof lensFrame> = []
  let redraw = 0
  const native = new NativeListRenderer(bridge)
  let painted = 0

  return {
    async microphone(this: void, enabled: boolean) {
      if (desktopMic) {
        if (!enabled) return releaseMic ? releaseMic() : true
        if (closed || input) return false
        const capture = new AbortController()
        input = capture
        const headers = { "X-Simulator-Capture": "1", "X-Capture-Id": crypto.randomUUID() }
        const control = (action: string) => fetch("/__simulator/microphone/" + action, {
          method: "POST", headers, keepalive: true, signal: AbortSignal.timeout(3000),
        })
        let nextHeartbeat = performance.now() + 4000
        const release = async () => {
          if (input === capture) input = undefined
          capture.abort()
          try {
            const confirmed = (await control("stop")).ok
            if (confirmed && releaseMic === release) releaseMic = undefined
            return confirmed
          } catch { return false }
        }
        releaseMic = release
        const opening = setTimeout(() => capture.abort(), 8000)
        try {
          const response = await fetch("/__simulator/microphone", { method: "POST",
            headers, signal: AbortSignal.any([signal, capture.signal]) })
          if (!response.ok || !response.body || !response.headers.get("content-type")?.startsWith("application/octet-stream")) {
            throw new Error("Desktop microphone unavailable")
          }
          const reader = response.body.getReader()
          void (async () => {
            let odd: Uint8Array = new Uint8Array()
            try {
              while (!capture.signal.aborted) {
                const { value, done } = await reader.read()
                if (done || !value) break
                if (performance.now() >= nextHeartbeat && !capture.signal.aborted) {
                  nextHeartbeat = performance.now() + 4000
                  void control("keepalive").catch(() => {})
                }
                const data = new Uint8Array(odd.length + value.length)
                data.set(odd); data.set(value, odd.length)
                const length = data.length - data.length % 2
                if (length && !capture.signal.aborted) emit?.audio(data.subarray(0, length))
                odd = data.slice(length)
              }
            } catch { /* Cancellation also interrupts read(). */ }
            finally {
              reader.releaseLock()
              if (input === capture) {
                input = undefined
                if (!signal.aborted && !closed) emit?.input("disconnect")
              }
            }
          })()
          return true
        } catch {
          await release()
          return false
        } finally {
          clearTimeout(opening)
        }
      }
      const confirmed = await bridge.audioControl(enabled)
      if (enabled || confirmed || !simulator) return confirmed

      // Simulator 0.7.3 can return false after stopping and emit a final PCM burst.
      const deadline = performance.now() + 1500
      lastAudioAt = performance.now()
      do {
        await new Promise(resolve => setTimeout(resolve, 100))
        if (performance.now() - lastAudioAt >= 350) return true
      } while (performance.now() < deadline)
      return false
    },

    updateText(this: void, content: string | LensScreen, view: LensView = "message", participant = "", force = false) {
      // A slow bridge needs only the newest waiting frame after the in-flight write.
      const requested = ++revision
      if (force) redraw++
      const generation = redraw
      const write = displayWrite.then(async () => {
        if (closed || requested !== revision) return
        if (typeof bridge.rebuildPageContainer !== "function") {
          const text = typeof content === "string" ? fitLensText(content) : formatLensScreen([content.heading, content.notice].filter(Boolean).join(" · "), [content.quote, content.body].filter(Boolean).join("\n"), content.footer)
          const updated = await bridge.textContainerUpgrade(new TextContainerUpgrade({ ...textContainer, content: text }))
          if (!updated) throw new Error("Glasses display unavailable")
          return
        }
        const [title, ...paragraphs] = typeof content === "string" ? content.split("\n\n") : []
        const screen: LensScreen = typeof content === "string" ? lensScreen(title, paragraphs.join("\n\n")) : content
        if (screen.nativeList) {
          layout = ""
          if (await native.render(screen.nativeList, screen.notice ?? "", screen.footer, force)) return
        } else native.clear()
        const frame = lensFrame(screen, view, participant)
        const geometry = JSON.stringify(frame.map(box => ({ ...box, content: "" })))
        // At the fourth/fifth boundary the selection stays in the bottom slot.
        // Send the counter and shifted rows together: upgrading the counter as
        // a text change makes the simulator animate it vertically.
        const listWindowChanged = (view === "menu" || view === "replies") &&
          displayed.find(box => box.containerName === "option1")?.content !== frame.find(box => box.containerName === "option1")?.content
        const homeSelectionChanged = view === "home" && displayed.find(box => box.containerName === "heading")?.content !== screen.heading
        if (generation !== painted || geometry !== layout || homeSelectionChanged || listWindowChanged) {
          layout = ""
          const rebuilt = await bridge.rebuildPageContainer(new CreateStartUpPageContainer({
            containerTotalNum: frame.length, textObject: frame.map(box => new TextContainerProperty(box)),
          }))
          if (!rebuilt) throw new Error("Glasses display unavailable")
          painted = generation
          layout = geometry
        } else {
          const changed = frame.filter((box, index) => box.content !== displayed[index]?.content)
          for (const { containerID, containerName, content } of changed) {
            const updated = await bridge.textContainerUpgrade(new TextContainerUpgrade({ containerID, containerName, content }))
            if (!updated) {
              layout = ""
              throw new Error("Glasses display unavailable")
            }
          }
        }
        displayed = frame
      })
      displayWrite = write.catch(() => {})
      return write
    },

    subscribe(handlers: GlassesHandlers) {
      emit = handlers
      const unsubscribe = bridge.onEvenHubEvent(event => {
        if (event.audioEvent) {
          lastAudioAt = performance.now()
          if (!desktopMic) handlers.audio(event.audioEvent.audioPcm)
          return
        }

        if (event.listEvent) {
          if (!native.active) return
          const kind = event.listEvent.eventType ?? OsEventTypeList.CLICK_EVENT
          if (kind === OsEventTypeList.DOUBLE_CLICK_EVENT) handlers.input("double-tap")
          if (kind === OsEventTypeList.CLICK_EVENT) {
            const id = native.selection(event.listEvent)
            if (id) handlers.selectRow?.(id)
          }
          return
        }
        const envelope = event.sysEvent ?? event.textEvent
        if (!envelope) return
        // Protobuf omits a zero-valued CLICK_EVENT from an existing envelope.
        switch (envelope.eventType ?? OsEventTypeList.CLICK_EVENT) {
          case OsEventTypeList.CLICK_EVENT: if (!native.active) handlers.input("tap"); break
          case OsEventTypeList.SCROLL_TOP_EVENT: if (!native.active) handlers.input("up"); break
          case OsEventTypeList.SCROLL_BOTTOM_EVENT: if (!native.active) handlers.input("down"); break
          case OsEventTypeList.DOUBLE_CLICK_EVENT: handlers.input("double-tap"); break
          case OsEventTypeList.FOREGROUND_ENTER_EVENT: handlers.input("foreground"); break
          case OsEventTypeList.FOREGROUND_EXIT_EVENT: handlers.input("background"); break
          case OsEventTypeList.SYSTEM_EXIT_EVENT:
          case OsEventTypeList.ABNORMAL_EXIT_EVENT: handlers.input("exit"); break
        }
      })
      return () => {
        closed = true
        emit = undefined
        void releaseMic?.()
        unsubscribe()
      }
    },

    requestExit() {
      return bridge.shutDownPageContainer(1)
    },
  }
}
