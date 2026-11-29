const useSameOrigin = import.meta.env?.DEV || ["evenhub-local", "web"].includes(import.meta.env?.MODE)
const backendOrigin = useSameOrigin ? undefined : import.meta.env?.VITE_BACKEND_ORIGIN as string | undefined

export function apiPath(path: string): string {
  if (!path.startsWith("/api/")) throw new Error("Expected a backend API path")
  return backendOrigin ? new URL(path, backendOrigin).href : path
}

export function apiCredentials(url: string, page = new URL(location.href)): RequestCredentials {
  const api = new URL(url, page)
  const packagedRequest = page.protocol === "http:" && page.hostname === "127.0.0.1" && api.origin !== page.origin
  return packagedRequest ? "omit" : "include"
}

export function socketUrl(path: string): URL {
  const url = new URL(apiPath(path), location.href)
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
  return url
}
