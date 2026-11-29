import { readEvents } from "../../platform/backend/sse.ts"

export type Suggestion = { id: string; source?: "telegram" | "gmail"; title: string; contact_name: string; proposed_scheduled_at: string | null }
export type Snapshot = { suggestions: Suggestion[] }

// Every event is a complete snapshot. Replacing the list also removes resolved invitations on replay.
export async function readSuggestionStream(body: ReadableStream<Uint8Array>, apply: (snapshot: Snapshot) => void) {
  await readEvents<Snapshot>(body, "suggestions", snapshot => {
    if (!Array.isArray(snapshot.suggestions)) throw new Error("Invalid suggestion snapshot")
    apply(snapshot)
  })
}
