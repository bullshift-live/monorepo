const useDevProxy = import.meta.env?.DEV || import.meta.env?.MODE === "evenhub-local"
const backendOrigin = useDevProxy ? undefined : import.meta.env?.VITE_BACKEND_ORIGIN as string | undefined

export function apiPath(path: string): string {
  if (!path.startsWith("/api/")) throw new Error("Expected a backend API path")
  return backendOrigin ? new URL(path, backendOrigin).href : path
}

export function socketUrl(path: string): URL {
  const url = new URL(apiPath(path), location.href)
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
  return url
}
