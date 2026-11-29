import { translateStatus } from "../../i18n"
import { useEffect, useRef, useState } from "react"
import { openGlassesPage } from "../../platform/even-hub/glasses-page"
import { AudioTransport } from "./audio-transport"
import { Capture, type CapturePhase } from "./capture"

export type RecordingPhase = CapturePhase | "connecting-device"

export function useMeetingRecording(simulator: boolean, submitFromGlasses: () => void) {
  const action = useRef<(meetingId: string, token: string) => void>(() => {})
  const [status, setStatus] = useState<{ phase: RecordingPhase; message: string }>({
    phase: "connecting-device",
    message: "Waiting for Even Hub or simulator…",
  })

  useEffect(() => {
    const lifetime = new AbortController()
    let disposeCapture: (() => void) | undefined

    function close() {
      lifetime.abort()
      disposeCapture?.()
      action.current = () => {}
      window.removeEventListener("pagehide", close)
    }

    async function connectGlasses() {
      const glasses = await openGlassesPage(translateStatus("Enter meeting details on phone"), simulator, lifetime.signal)
      if (lifetime.signal.aborted) return

      let meetingId = ""
      let token = ""
      const capture = new Capture(glasses.microphone, (phase, message) => {
        if (lifetime.signal.aborted) return
        setStatus({ phase, message })
        void glasses.updateText(translateStatus(message)).catch(() => {
          if (lifetime.signal.aborted) return
          setStatus({ phase: capture.phase, message: "Glasses display unavailable" })
          if (capture.phase === "recording") void capture.stop()
        })
      }, onFailure => new AudioTransport(meetingId, token, onFailure))

      action.current = (id, accessToken) => {
        switch (capture.phase) {
          case "idle":
            if (!id || !accessToken) {
              setStatus({ phase: "idle", message: "Enter a meeting ID and access token" })
              return
            }
            meetingId = id
            token = accessToken
            void capture.start()
            break
          case "retry": void capture.retry(); break
          case "mic-error":
          case "recording": void capture.stop(); break
        }
      }

      const disconnect = glasses.subscribe({
        audio: pcm => capture.audio(pcm),
        input(input) {
          switch (input) {
            case "tap": submitFromGlasses(); break
            case "double-tap":
              if (capture.phase === "idle") {
                void glasses.requestExit().catch(() => {
                  if (!lifetime.signal.aborted) setStatus({ phase: capture.phase, message: "Could not close glasses page" })
                })
              } else if (capture.phase === "recording") void capture.stop()
              break
            case "background": void capture.stop(); break
            case "exit":
              close()
              setStatus({ phase: "closed", message: "Recording screen closed" })
              break
          }
        },
      })

      disposeCapture = () => {
        disconnect()
        capture.dispose()
      }
      setStatus({ phase: "idle", message: "Ready · Start here or tap your glasses" })
    }

    window.addEventListener("pagehide", close, { once: true })
    void connectGlasses().catch(() => {
      if (!lifetime.signal.aborted) {
        setStatus({ phase: "closed", message: "Could not initialize the glasses. Reopen the app in Even Hub." })
      }
    })
    return close
  }, [simulator, submitFromGlasses])

  return { ...status, activate: (meetingId: string, token: string) => action.current(meetingId, token) }
}
