import { request as apiRequest } from "../features/account/request"
import { useCallback, useEffect, useRef, type MouseEvent } from "react"

const googleAuthorization = (url: string) => new URL(url).origin === "https://accounts.google.com"

export function useAuthorizationPopup(isAllowed = googleAuthorization, failure = "Google sign-in failed", fallback: "redirect" | "link" = "redirect",
  placeholder?: {title: string; loading: string; retry: string; help: string}) {
  const generation = useRef(0)
  const destination = useRef("")
  const current = useRef<Window | null>(null)
  const close = useCallback(() => {
    generation.current++
    current.current?.close()
    destination.current = ""
    current.current = null
  }, [])
  useEffect(() => close, [close])

  function open(url = "about:blank") {
    if (fallback === "redirect" && window.matchMedia("(pointer: coarse)").matches) return null
    const width = Math.min(520, window.outerWidth)
    const height = Math.min(680, window.outerHeight)
    const left = Math.round(window.screenX + (window.outerWidth - width) / 2)
    const top = Math.round(window.screenY + (window.outerHeight - height) / 2)
    try {
      current.current = window.open(url, "_blank", `popup,width=${width},height=${height},left=${left},top=${top}`)
    } catch { current.current = null }
    return current.current
  }

  async function redirect(url: string, save?: () => void) {
    const state = new URL(url).searchParams.get("state")
    const provider = googleAuthorization(url) ? "google" : "gbrain"
    const attempt = generation.current
    const workspace = new URL(location.pathname, location.origin)
    if (location.hash.startsWith("#/")) workspace.hash = location.hash
    await apiRequest("/api/auth/oauth/return", { method: "POST",
      body: JSON.stringify({ state, provider, url: workspace.href }) })
    if (attempt !== generation.current) return
    save?.()
    location.assign(url)
  }

  async function start<T extends { authorization_url: string }>(request: () => Promise<T>, saveForRedirect: (flow: T) => void, externalFallback = false) {
    // Reserve the window during the click, before the network request consumes user activation.
    close()
    const attempt = generation.current
    const popup = open()
    try {
      if (popup && placeholder) {
        popup.document.title = placeholder.title
        popup.document.documentElement.lang = document.documentElement.lang
        popup.document.body.style.cssText = "font: 1rem/1.5 system-ui; margin: 2rem; max-width: 32rem"
        const heading = popup.document.createElement("h1")
        heading.textContent = placeholder.loading
        popup.document.body.replaceChildren(heading)
      }
      const flow = await request()
      if (generation.current !== attempt) throw new Error(failure)
      if (!isAllowed(flow.authorization_url)) {
        if (!externalFallback) throw new Error(failure)
        close()
        return flow
      }
      destination.current = flow.authorization_url
      if (popup && !popup.closed) {
        if (placeholder) {
          const help = popup.document.createElement("p")
          help.textContent = placeholder.help
          const link = popup.document.createElement("a")
          link.href = flow.authorization_url
          link.textContent = placeholder.retry
          popup.document.body.append(help, link)
        }
        popup.location.replace(flow.authorization_url)
      }
      else if (fallback === "redirect") await redirect(flow.authorization_url, () => saveForRedirect(flow))
      return flow
    } catch (error) {
      if (generation.current === attempt) close()
      throw error
    }
  }

  function reopen(event: MouseEvent<HTMLAnchorElement>, onError: (error: unknown) => void, saveForRedirect?: () => void) {
    if (!isAllowed(event.currentTarget.href)) { event.preventDefault(); return }
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
    // An explicit retry must also recover a browser-owned network error page.
    if (fallback !== "link" && destination.current === event.currentTarget.href && current.current && !current.current.closed) {
      current.current.focus()
      event.preventDefault()
      return
    }
    close()
    const popup = open(fallback === "link" ? event.currentTarget.href : undefined)
    if (popup) {
      destination.current = event.currentTarget.href
      if (fallback === "redirect") popup.location.replace(destination.current)
      event.preventDefault()
    } else if (fallback === "redirect") {
      event.preventDefault()
      void redirect(event.currentTarget.href, saveForRedirect).catch(onError)
    }
  }
  return { start, close, reopen, ownsWindow: (source: MessageEventSource | null) => !!source && source === current.current }
}
