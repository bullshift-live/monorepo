export type KnowledgeKind = "document" | "rule" | "decision" | "gbrain"
export type DecisionSourceKind = "call" | "telegram"
export type ReminderCondition = "price" | "scope" | "start" | "request"

export type KnowledgeItem = {
  id: string
  kind: KnowledgeKind
  title: string
  enabled: boolean
  status: string
  person_id?: string | null
  condition?: ReminderCondition | null
  source_id?: string | null
  source_kind?: DecisionSourceKind | null
  source_ref?: string | null
  source_title?: string | null
  date?: string | null
  passage_count?: number
  source_url?: string
  origin?: string | null
  connection_id?: string | null
  page_ref?: string | null
  created_at?: string
}

export type KnowledgeDetail = KnowledgeItem & { passages: { text: string; location: string }[] }
