export type DriveConfig = { client_id: string; app_id: string; api_key: string; email?: string }
export type DriveSelection = { file_id: string; resource_key?: string; access_token: string }
type Document = { id: string; name?: string; resourceKey?: string }
type PickerEvent = { action: string; docs?: Document[] }
type Picker = { setVisible: (visible: boolean) => void; dispose: () => void }
type View = { setMimeTypes: (types: string) => void }
interface Builder {
  setAppId(id: string): Builder
  setDeveloperKey(key: string): Builder
  setOAuthToken(token: string): Builder
  addView(view: View): Builder
  setCallback(handler: (event: PickerEvent) => void): Builder
  build(): Picker
}
type TokenResult = { access_token?: string; error?: string }
type GoogleHost = Window & {
  gapi?: { load(name: string, options: { callback(): void; onerror(): void; timeout: number; ontimeout(): void }): void }
  google?: {
    picker?: { PickerBuilder: new () => Builder; View: new (id: string) => View; ViewId: { DOCS: string } }
    accounts?: { oauth2: { initTokenClient(config: {
      client_id: string; scope: string; include_granted_scopes: false; hint?: string
      callback(result: TokenResult): void; error_callback(error: { type?: string }): void
    }): { requestAccessToken(options: { prompt: string }): void } } }
  }
}
const host = window as GoogleHost
const loadError = "Could not load Google Drive Picker."
const scripts = new Map<string, Promise<void>>()
function loadScript(src: string) {
  const pending = scripts.get(src)
  if (pending) return pending
  const promise = new Promise<void>((resolve, reject) => {
    const script = document.createElement("script")
    function fail() { clearTimeout(timer); script.remove(); scripts.delete(src); reject(new Error(loadError)) }
    const timer = window.setTimeout(fail, 15_000)
    script.onload = () => { clearTimeout(timer); resolve() }
    script.onerror = fail
    script.src = src
    document.head.append(script)
  })
  scripts.set(src, promise)
  return promise
}
export async function preparePicker() {
  await Promise.all([
    host.google?.accounts?.oauth2 || loadScript("https://accounts.google.com/gsi/client"),
    host.google?.picker || (async () => {
      if (!host.gapi) await loadScript("https://apis.google.com/js/api.js")
      await new Promise<void>((resolve, reject) => {
        const fail = () => reject(new Error(loadError))
        if (!host.gapi) return fail()
        host.gapi.load("picker", { callback: resolve, onerror: fail, timeout: 15000, ontimeout: fail })
      })
    })(),
  ])
  if (!host.google?.accounts?.oauth2 || !host.google.picker) throw new Error(loadError)
}
export async function chooseFile(config: DriveConfig, signal: AbortSignal) {
  const google = host.google
  if (!google?.accounts?.oauth2 || !google.picker) throw new Error(loadError)
  const auth = google.accounts.oauth2
  signal.throwIfAborted()
  const token = await new Promise<string | null>((resolve, reject) => {
    const timeout = window.setTimeout(() => fail(new Error("Google Drive authorization timed out.")), 120_000)
    const abort = () => fail(signal.reason)
    function cleanup() {
      clearTimeout(timeout)
      signal.removeEventListener("abort", abort)
    }
    function fail(error: unknown) { cleanup(); reject(error instanceof Error ? error : new Error("Drive authorization failed.")) }
    function finish(value: string | null) { cleanup(); resolve(value) }
    signal.addEventListener("abort", abort, { once: true })
    try {
      auth.initTokenClient({ client_id: config.client_id, scope: "openid https://www.googleapis.com/auth/drive.file",
        include_granted_scopes: false, hint: config.email,
        callback: result => {
          if (result.access_token) finish(result.access_token)
          else if (result.error === "access_denied") finish(null)
          else fail(new Error("Drive authorization failed."))
        },
        error_callback: error => {
          if (error.type === "popup_closed") finish(null)
          else fail(new Error(error.type === "popup_failed_to_open" ? "Allow pop-ups to select a Google Drive file." : "Drive authorization failed."))
        },
      }).requestAccessToken({ prompt: "" })
    } catch (error) { fail(error) }
  })
  signal.throwIfAborted()
  if (!token) return null
  const sdk = google.picker
  const view = new sdk.View(sdk.ViewId.DOCS)
  view.setMimeTypes("application/vnd.google-apps.document,text/plain,text/markdown,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document")
  const doc = await new Promise<Document | null>((resolve, reject) => {
    const picker = new sdk.PickerBuilder().setAppId(config.app_id).setDeveloperKey(config.api_key)
      .setOAuthToken(token).addView(view).setCallback(({ action, docs }) => {
        if (action !== "picked" && action !== "cancel") return
        signal.removeEventListener("abort", abort)
        picker.dispose()
        resolve(action === "picked" ? docs?.[0] ?? null : null)
      }).build()
    function abort() { picker.dispose(); reject(new DOMException("Selection cancelled", "AbortError")) }
    signal.addEventListener("abort", abort, { once: true })
    picker.setVisible(true)
  })
  return doc && { name: doc.name || doc.id, selection: { file_id: doc.id, resource_key: doc.resourceKey, access_token: token } }
}
