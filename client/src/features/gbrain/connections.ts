export const connectionsPath = "/api/integrations/mcp/connections"

export type Connection = {
  id: string
  name: string
  server_url: string
  status: "pending" | "connected" | "reauthorization_required" | "error"
}
export type Connections = { configured?: boolean; connections: Connection[] }

export const connectionStatus = {
  pending: "Awaiting authorization",
  connected: "Connected",
  reauthorization_required: "Authorization expired",
  error: "Connection failed",
}

export function webUrl(value: string, allowHttp = false) {
  try {
    const url = new URL(value)
    if (!url.username && !url.password && (url.protocol === "https:" || (allowHttp && url.protocol === "http:"))) return url.href
  } catch { /* An invalid URL has no link target. */ }
}
