import { waitForEvenAppBridge } from "@evenrealities/even_hub_sdk"
import { storedToken } from "../../features/account/session-storage"
import i18n from "../../i18n"
import { useEffect, useState, type ReactNode } from "react"
import { GlassesContext, type Glasses } from "./context"
import { openGlassesPage } from "./glasses-page"

export function GlassesProvider({ children }: { children: ReactNode }) {
  const [glasses, setGlasses] = useState<Glasses>()

  useEffect(() => {
    const lifetime = new AbortController()
    let stopWatching: (() => void) | undefined
    let closePage: ((lost: boolean) => void) | undefined
    const simulator = new URLSearchParams(location.search).has("simulator")
    void waitForEvenAppBridge().then(bridge => {
      if (lifetime.signal.aborted) return
      const startedAt = new Date().toISOString()
      let connected: boolean | undefined
      let initialized = false
      let opening = false
      let microphoneMayBeOn = false
      let generation = 0

      async function open() {
        if (lifetime.signal.aborted || connected === false || opening || closePage) return
        const current = generation
        opening = true
        try {
          const initialScreen = storedToken() ? "Bullshift\n\nLoading meetings…" : "Bullshift\n\nSign in on your phone"
          const page = await openGlassesPage(i18n.t(initialScreen), simulator, lifetime.signal, bridge, initialized)
          initialized = true
          if (lifetime.signal.aborted || current !== generation) return
          const listeners = new Set<Parameters<Glasses["listen"]>[0]>()
          const unsubscribe = page.subscribe({
            selectRow: id => listeners.forEach(listener => listener.selectRow?.(id)),
            audio: pcm => listeners.forEach(listener => listener.audio?.(pcm)),
            input: input => {
              listeners.forEach(listener => listener.input(input))
              if (input === "exit") setGlasses(undefined)
            },
          })
          if (microphoneMayBeOn) {
            let ready = false
            try {
              ready = await page.microphone(false) && !lifetime.signal.aborted && current === generation
            } finally {
              if (!ready) unsubscribe()
            }
            if (!ready) return
            microphoneMayBeOn = false
          }
          closePage = lost => {
            closePage = undefined
            if (lost) listeners.forEach(listener => listener.input("disconnect"))
            unsubscribe()
            listeners.clear()
            if (!lifetime.signal.aborted) setGlasses(undefined)
          }
          setGlasses({
            startedAt,
            async microphone(enabled) {
              if (current !== generation || (enabled && lifetime.signal.aborted)) return false
              if (enabled) microphoneMayBeOn = true
              const confirmed = await page.microphone(enabled)
              if (!enabled && confirmed && current === generation) microphoneMayBeOn = false
              return confirmed
            },
            updateText: page.updateText,
            listen(listener) {
              listeners.add(listener)
              return () => { listeners.delete(listener) }
            },
          })
        } catch {
          // A fresh connection can retry an unavailable display.
        } finally {
          opening = false
          if (current !== generation) void open()
        }
      }

      stopWatching = bridge.onDeviceStatusChanged?.(status => {
        if (lifetime.signal.aborted) return
        if (status.isDisconnected() || status.isConnectionFailed()) {
          if (connected === false) return
          connected = false
          generation++
          closePage?.(true)
        } else if (status.isConnected() && connected !== true) {
          connected = true
          void open()
        }
      })
      void open()
    }).catch(() => {})
    return () => {
      lifetime.abort()
      stopWatching?.()
      closePage?.(false)
    }
  }, [])

  return <GlassesContext.Provider value={glasses}>{children}</GlassesContext.Provider>
}
