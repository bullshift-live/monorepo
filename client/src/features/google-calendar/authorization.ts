const scope = "https://www.googleapis.com/auth/calendar.events.readonly"
const connectError = "Could not connect to Google Calendar."
const timeoutError = "Google Calendar authorization timed out."

type TokenOptions = {
  client_id: string
  scope: string
  include_granted_scopes: boolean
  callback: (response: { error?: string; access_token?: string; scope?: string }) => void
  error_callback: (error: { type?: string }) => void
}

function authorizationService() {
  const host = window as Window & { google?: { accounts?: { oauth2?: {
    initTokenClient: (options: TokenOptions) => { requestAccessToken: () => void }
  } } } }
  return host.google?.accounts?.oauth2
}

export async function prepareCalendarAuth(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  if (authorizationService()) return
  await new Promise<void>((resolve, reject) => {
    const script = document.createElement("script")
    const timer = setTimeout(() => fail(new Error(timeoutError)), 15_000)
    function cleanup() {
      clearTimeout(timer)
      signal.removeEventListener("abort", abort)
      script.onload = script.onerror = null
    }
    function fail(error: Error) { cleanup(); script.remove(); reject(error) }
    function abort() { fail(new DOMException("Aborted", "AbortError")) }
    signal.addEventListener("abort", abort, { once: true })
    script.onload = () => {
      if (!authorizationService()) { fail(new Error(connectError)); return }
      cleanup()
      resolve()
    }
    script.onerror = () => fail(new Error(connectError))
    script.src = "https://accounts.google.com/gsi/client"
    script.async = true
    document.head.append(script)
  })
}

export function authorizeCalendar(clientId: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const service = authorizationService()
    if (!service || !clientId.trim()) { reject(new Error(connectError)); return }
    const timer = setTimeout(() => fail(timeoutError), 120_000)
    function fail(message: string) { clearTimeout(timer); reject(new Error(message)) }
    try {
      service.initTokenClient({
        client_id: clientId, scope, include_granted_scopes: false,
        callback(response) {
          if (response.error && response.error !== "access_denied") { fail(connectError); return }
          if (response.error || !response.access_token || !response.scope?.split(/\s+/).includes(scope)) {
            fail("Calendar access was denied.")
            return
          }
          clearTimeout(timer)
          resolve(response.access_token)
        },
        error_callback(error) {
          if (error.type === "popup_failed_to_open") fail("Allow pop-ups to connect Google Calendar.")
          else if (error.type === "popup_closed") fail("Google Calendar authorization was closed.")
          else fail(connectError)
        },
      }).requestAccessToken()
    } catch { fail(connectError) }
  })
}
