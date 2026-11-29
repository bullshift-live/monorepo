export function requiresSystemBrowser(glassesAvailable: boolean) {
  return glassesAvailable || "flutter_inappwebview" in window || new URLSearchParams(location.search).has("simulator")
}

export function workspaceBrowserUrl(route: string) {
  const url = new URL((import.meta.env.VITE_WORKSPACE_WEB_URL as string | undefined) || location.href)
  url.pathname = "/"
  url.search = "?handoff=1"
  url.hash = route
  return url.href
}
