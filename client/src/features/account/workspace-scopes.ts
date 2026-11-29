export type WorkspaceScope = "account" | "meetings" | "meeting-data" | "people" | "people-data" | "integrations" | "knowledge" | "memory" | "notifications"

export function resourceScopes(path: string | undefined): readonly WorkspaceScope[] {
  const endpoint = path?.split("?", 1)[0]
  if (!endpoint) return []
  if (endpoint.startsWith("/api/glasses/notification-preferences")) return ["notifications"]
  if (endpoint.startsWith("/api/integrations/")) return ["integrations", "account"]
  if (endpoint.startsWith("/api/knowledge")) return ["knowledge", "integrations", "people", "meeting-data"]
  if (endpoint.startsWith("/api/memory/")) return ["memory"]
  if (endpoint.startsWith("/api/people/") || endpoint.startsWith("/api/commitments")) return ["people", "people-data", "meetings", "meeting-data", "knowledge", "integrations"]
  if (endpoint.startsWith("/api/meetings/")) return ["meeting-data", "meetings", "integrations", "knowledge"]
  if (endpoint === "/api/me" || endpoint.startsWith("/api/me/")) return ["account"]
  return []
}
