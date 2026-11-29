export type MemoryThread = { id: string; title: string; updated_at: string; person_id: string | null }
export type MemorySource = { id: string; kind: string; title: string; quote: string; href?: string | null; date?: string | null; location?: string | null }
export type MemoryTurn = {
  id: string
  question: string
  status: "answered" | "no_evidence" | "withheld"
  claims: { text: string; citations: string[] }[]
  sources: MemorySource[]
  incomplete: boolean
  unavailable_sources?: ("workspace" | "gbrain")[]
}
export type ConversationData = { thread: MemoryThread; turns: MemoryTurn[] }

export function sourceLink(href?: string | null) {
  if (!href || /[\s\p{Cc}\\]/u.test(href)) return null
  if (href.startsWith("/") && !href.startsWith("//")) return { internal: true, href }
  try {
    const url = new URL(href)
    if (url.protocol === "https:" && !url.username && !url.password) return { internal: false, href: url.href }
  } catch { /* Some records have only a source label. */ }
  return null
}

// getRandomValues is also available in the companion on LAN HTTP.
export function memoryId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-")
}
