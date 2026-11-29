import type { AccountContextValue } from "../account/context"

import { readerLines, readerPageRows } from "../../platform/even-hub/layout.ts"

export const previewPageRows = readerPageRows - 1

export const notificationPath = "/api/glasses/telegram-notifications"
export type Service = "telegram" | "gmail"
export const serviceName = { telegram: "Telegram", gmail: "Gmail" } as const
export function servicePath(service: Service) {
  return service === "gmail" ? "/api/glasses/gmail-notifications" : notificationPath
}
export type Notification = {
  id: string; revision: string; name: string; text: string
  service?: Service; externalId?: string; subject?: string; recipient?: string
  person_id?: string | null; sent_at?: string; alert?: boolean; alertEligible?: boolean
  quick_replies: { key: string; text: string }[]
}
type Payload = { quick_reply: string; revision: string } | { draft_id: string; text: string }
type Option = { action?: "loading" | "reload"; text: string; payload: Payload | null }
type State = {
  items: Notification[]
  lines: string[]
  mail?: { original: string[]; summary?: string[]; loading: boolean; failed?: "unavailable" | "service" | "retry"; summarizing?: boolean; showingSummary?: boolean }
  page: number
  stage: "mail-menu" | "carousel" | "reading" | "deferred" | "card" | "choose" | "pending" | "error"
  options: Option[]
  selected: number
}
export const replyNavigation = ["Back to unread", "Back to meeting"] as const

export function inboxActions(state: State) {
  if (state.stage === "mail-menu") return ["Read original", "Reply", "Skip message", "Back to unread",
    ...(state.mail?.summary ? ["Read summary"] : [])]
  if (state.stage === "choose") return [...state.options.map(option =>
    option.action ?? (option.payload ? JSON.stringify(option.payload) : "Skip message")), ...replyNavigation]
  return []
}

export function inboxRowId(state: State, action: string) {
  return JSON.stringify([state.items[0]?.id, state.items[0]?.revision, state.stage, action])
}

// Gmail snippets can contain escaped punctuation even though they are plain text.
function snippetText(text: string) {
  const entities: Record<string, string> = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", nbsp: " " }
  return text.replace(/&(amp|quot|apos|lt|gt|nbsp|#\d+|#x[\da-f]+);/gi, (entity, key: string) => {
    if (!key.startsWith("#")) return entities[key.toLowerCase()]
    const hex = key[1].toLowerCase() === "x"
    const code = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10)
    return code >= 32 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : entity
  })
}

const initial = (): State => ({ items: [], lines: [], page: 0, stage: "card", options: [], selected: 0 })

// Home and recording use separate inbox windows but dispatch through the same account.
const deliveriesByAccount = new WeakMap<AccountContextValue["api"], Map<string, Promise<boolean>>>()

export class Replies {
  private generation = 0
  private state = initial()
  private failed = new Map<string, { option: Option; deferred: boolean }>()
  private deliveries: Map<string, Promise<boolean>>
  private waiting = new Set<string>()
  private membership?: Set<string>
  private inFlight = new Set<string>()
  private completed = new Set<string>()
  private listeners = new Set<() => void>()
  private timer?: ReturnType<typeof setTimeout>
  private lifetime = new AbortController()
  private readonly api: AccountContextValue["api"]
  private readonly since: number
  private readonly language: string
  constructor(api: AccountContextValue["api"], startedAt?: string, language = "en") {
    this.language = language
    this.api = api
    this.deliveries = deliveriesByAccount.get(api) ?? new Map<string,Promise<boolean>>()
    deliveriesByAccount.set(api,this.deliveries)
    this.since = startedAt ? Date.parse(startedAt) : 0
  }
  snapshot = () => this.state
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  private update(patch: Partial<State>) {
    this.state = { ...this.state, ...patch }
    this.listeners.forEach(listener => listener())
  }
  receive = (item: Notification) => {
    if (item.sent_at && Date.parse(item.sent_at) < this.since) return
    if (this.inFlight.has(item.id) || this.completed.has(item.id)) return
    const index = this.state.items.findIndex(existing => existing.id === item.id)
    if (index >= 0) {
      const previous = this.state.items[index]
      if (previous.revision === item.revision && previous.person_id === item.person_id) return
      this.failed.delete(item.id)
      const items = this.state.items.map((existing,i) => i === index ? item : existing)
      if (index === 0) {
        ++this.generation
        clearTimeout(this.timer)
        this.update({...initial(), items, stage:this.state.stage === "deferred" ? "deferred" : "carousel"})
      } else this.update({items})
      return
    }
    const delivery = this.deliveries.get(item.id)
    if (delivery) {
      if (!this.waiting.has(item.id)) {
        this.waiting.add(item.id)
        const signal = this.lifetime.signal
        void delivery.then(sent => {
          if (signal.aborted) return
          this.waiting.delete(item.id)
          if (sent) this.completed.add(item.id)
          else if (!this.membership || this.membership.has(item.id)) this.receive(item)
        })
      }
      return
    }
    if (this.state.stage === "deferred" && this.state.items.every(existing => this.failed.has(existing.id))) {
      this.update({...initial(), items: [item, ...this.state.items]})
    } else {
      this.update({items:[...this.state.items,item]})
    }
  }
  unreadCount(pendingIds?: readonly string[]) {
    const ids = pendingIds ?? this.state.items.map(item => item.id)
    const confirming = this.state.stage === "pending" ? this.state.items[0]?.id : undefined
    return ids.filter(id => id !== confirming && !this.completed.has(id) && !this.deliveries.has(id)).length
  }
  synchronize(pendingIds: string[]) {
    const ids = new Set(pendingIds)
    this.membership = ids
    for (const id of this.inFlight) if (!ids.has(id)) this.completed.add(id)
    const remaining = this.state.items.filter(item => ids.has(item.id))
    if (remaining.length !== this.state.items.length) {
      for (const item of this.state.items) if (!ids.has(item.id)) this.failed.delete(item.id)
      if (remaining[0] !== this.state.items[0]) {
        clearTimeout(this.timer)
        ++this.generation
        this.showNext(remaining)
      } else {
        this.update({items:remaining})
      }
    }
  }
  private path(item: Notification) {
    return servicePath(item.service ?? "telegram") + "/" + encodeURIComponent(item.externalId ?? item.id)
  }
  private post<T>(item: Notification, action: "options" | "reply" | "dismiss" | "summary", body: object) {
    return this.api<T>(this.path(item) + "/" + action, {
      method: "POST", body: JSON.stringify(body), signal: ["options","summary"].includes(action) ? this.lifetime.signal : undefined,
    })
  }
  private async openMail(item: Notification) {
    const generation = ++this.generation
    this.update({stage:"reading", page:0, lines:[], mail:{original:[], loading:true}})
    try {
      const {body} = await this.api<{body:string}>(this.path(item), {signal:this.lifetime.signal})
      if (generation !== this.generation) return
      const original = readerLines(body || item.subject || item.text)
      const long = original.length > 2 * readerPageRows
      this.update({lines:original, stage:"mail-menu", mail:{original, loading:false, summarizing:long}})
      if (!long) return
      try {
        const {summary} = await this.post<{summary:string}>(item,"summary",{language:this.language})
        if (generation === this.generation && this.state.mail) this.update({mail:{...this.state.mail, summary: summary ? readerLines(summary) : undefined, summarizing:false}})
      } catch {
        if (generation === this.generation && this.state.mail) this.update({mail:{...this.state.mail, summarizing:false}})
      }
    } catch (error) {
      if (generation !== this.generation) return
      const status = (error as {status?: number} | null)?.status
      const unavailable = status === 401 || status === 403 || status === 404 || status === 410
      const lines = unavailable ? [] : readerLines(snippetText(item.text || ""))
      this.update({lines, mail:{original:[], loading:false, failed:unavailable ? "unavailable" : status === 503 ? "service" : "retry"}})
    }
  }
  leaveReader() {
    if (this.state.stage !== "reading") return
    ++this.generation
    this.update({...initial(), items:this.state.items, stage:"carousel"})
  }
  mailMenu(step?: number) {
    const mail = this.state.mail
    if (!mail || this.state.stage !== "mail-menu") return
    const actions = inboxActions(this.state)
    const count = actions.length
    if (step !== undefined) { this.update({selected:(this.state.selected + count + step) % count}); return }
    const action = actions[this.state.selected]
    if (action === "Skip message") {
      this.update({options:[{text:"", payload:null}], selected:0})
      void this.send()
      return
    }
    if (action === "Back to unread") {
      ++this.generation
      this.update({...initial(), items:this.state.items, stage:"carousel"})
      return
    }
    if (action === "Reply") { this.openOptions(this.state.items[0]); return }
    const summary = action === "Read summary"
    this.update({stage:"reading", lines:summary ? mail.summary! : mail.original, page:0, mail:{...mail,showingSummary:summary}})
  }
  selectInboxRow(id: string) {
    const index = inboxActions(this.state).findIndex(action => inboxRowId(this.state, action) === id)
    if (index < 0) return
    this.update({selected:index})
    if (this.state.stage === "mail-menu") this.mailMenu()
    else this.choose()
  }
  open(id?: string) {
    if (id !== undefined) {
      if (!["card", "carousel", "deferred"].includes(this.state.stage)) return
      const index = this.state.items.findIndex(item => item.id === id)
      if (index < 0) return
      if (index > 0) {
        ++this.generation
        const items = this.state.items
        this.update({...initial(), items: [...items.slice(index), ...items.slice(0, index)]})
      }
    }
    const item = this.state.items[0]
    if (!item || !["card","deferred","carousel"].includes(this.state.stage)) return
    const retry = this.failed.get(item.id)
    if (retry) {
      this.update({stage: "error", options: [retry.option], selected: 0})
      return
    }
    if (item.service === "gmail") { void this.openMail(item); return }
    const lines = readerLines(item.text)
    if (lines.length > 2) {
      this.update({stage:"reading", lines, page:0})
      return
    }
    this.openOptions(item)
  }
  turnPage(step: number) {
    if (this.state.stage !== "reading") return
    const rows = this.state.mail?.failed ? previewPageRows : readerPageRows
    const last = Math.ceil(this.state.lines.length / rows) - 1
    this.update({page: Math.max(0, Math.min(last, this.state.page + step))})
  }
  finishReading() {
    if (this.state.stage !== "reading" || this.state.mail?.loading) return
    if (this.state.mail?.failed === "unavailable") { this.leaveReader(); return }
    if (this.state.mail?.failed) { void this.openMail(this.state.items[0]); return }
    if (this.state.mail) {
      this.update({stage:"mail-menu", selected:1})
    } else this.openOptions(this.state.items[0])
  }
  private openOptions(item: Notification) {
    const generation = ++this.generation
    const skip: Option = {text: "", payload: null}
    const options = item.quick_replies.map(reply => ({text: reply.text, payload: {quick_reply: reply.key, revision: item.revision}}))
    const placeholder: Option = {action:"loading", text:"", payload:null}
    this.update({stage: "choose", options: options.length ? [...options, skip] : [placeholder, skip], selected: 0})
    void this.post<{id?:string; draft_id?:string; recipient?:string; text:string; options?:string[]}>(item, "options", {}).then(draft => {
      if (generation !== this.generation || this.state.items[0] !== item || this.state.stage !== "choose") return
      const extra = (draft.options ?? [draft.text]).filter(text => !options.some(o => o.text === text))
      const draftId = draft.draft_id ?? draft.id
      if (!draftId) throw Error("Missing draft identifier")
      const replacement = [...options, ...extra.map(text => ({text,payload:{draft_id:draftId,text}}))]
      if (!replacement.length) throw Error("Empty reply options")
      const selected = this.state.selected
      const previous = this.state.options
      this.update({items: draft.recipient ? [{...item,recipient:draft.recipient}, ...this.state.items.slice(1)] : this.state.items, options: [...replacement, skip], selected: previous[selected] === placeholder ? 0 :
        selected >= previous.length - 1 ? selected + replacement.length + 1 - previous.length : selected})
    }).catch(() => {
      if (generation !== this.generation || this.state.items[0] !== item || this.state.stage !== "choose" || options.length) return
      this.update({options:[{action:"reload",text:"",payload:null},skip]})
    })
  }
  switchMessage(step: number) {
    const {items} = this.state
    if (items.length < 2 || this.state.stage === "pending") return
    ++this.generation
    const index = step < 0 ? items.length - 1 : 1
    const rotated = [...items.slice(index), ...items.slice(0,index)]
    this.update({...initial(), items:rotated, stage:"carousel"})
  }
  move(step: number) {
    const count = this.state.options.length + replyNavigation.length
    this.update({selected: (this.state.selected + count + step) % count})
  }
  choose() {
    if (this.state.stage !== "choose") return
    const offset = this.state.selected - this.state.options.length
    const action = replyNavigation[offset]
    if (action === "Back to unread") {
      ++this.generation
      this.update({...initial(), items:this.state.items, stage:"carousel"})
      return
    }
    if (!this.state.options[this.state.selected]) {
      this.update({stage:"deferred", options:[], selected:0})
      return
    }
    if (this.state.options[this.state.selected].action === "loading") return
    if (this.state.options[this.state.selected].action === "reload") {
      this.openOptions(this.state.items[0])
      return
    }
    if (!this.state.options[this.state.selected].payload) {
      void this.send()
      return
    }
    this.update({stage:"pending"})
    this.timer = setTimeout(() => this.confirm(), 5000)
  }
  confirm() {
    if (this.state.stage !== "pending") return
    clearTimeout(this.timer)
    void this.send()
  }
  deferCard() {
    if (this.state.stage === "card" || this.state.stage === "carousel") this.update({stage: "deferred"})
  }
  deferError() {
    if (this.state.stage !== "error") return
    const [failed, ...remaining] = this.state.items
    this.failed.set(failed.id, {option: this.state.options[this.state.selected], deferred: true})
    this.update({...initial(), stage: "deferred", items: [...remaining, failed]})
  }
  undo() {
    if (this.state.stage !== "pending") return
    clearTimeout(this.timer)
    this.update({stage:"choose"})
  }
  retry() {
    if (this.state.stage === "error") void this.send()
  }
  private async send() {
    const item = this.state.items[0]
    const option = this.state.options[this.state.selected]
    const lifetime = this.lifetime
    if (this.deliveries.has(item.id)) return
    let settle!: (sent: boolean) => void
    const delivery = new Promise<boolean>(resolve => { settle = resolve })
    this.deliveries.set(item.id,delivery)
    let sent = false
    this.inFlight.add(item.id)
    this.failed.delete(item.id)
    this.showNext(this.state.items.slice(1))
    try {
      if (option.payload) {
        try {
          const result = await this.post<{status?:string}>(item, "reply", option.payload)
          if (result?.status === "ambiguous") throw Error("Delivery unconfirmed")
        }
        catch (error) {
          const wait = (error as {retryAfterSeconds?:number})?.retryAfterSeconds
          if (!wait || wait > 300 || lifetime.signal.aborted) throw error
          // The server explicitly rejected dispatch before contacting Telegram.
          await new Promise<void>((resolve) => {
            const finish = () => {
              lifetime.signal.removeEventListener("abort", finish)
              clearTimeout(timer)
              resolve()
            }
            const timer = setTimeout(finish,wait * 1000)
            lifetime.signal.addEventListener("abort",finish,{once:true})
          })
          if (lifetime.signal.aborted || this.completed.has(item.id)) return
          const result = await this.post<{status?:string}>(item,"reply",option.payload)
          if (result?.status === "ambiguous") throw Error("Delivery unconfirmed", {cause:error})
        }
      }
      else await this.post(item, "dismiss", {})
      sent = true
      if (!lifetime.signal.aborted) this.completed.add(item.id)
    } catch {
      if (lifetime.signal.aborted || this.completed.has(item.id)) return
      this.deliveries.delete(item.id)
      this.inFlight.delete(item.id)
      this.failed.set(item.id, {option, deferred: false})
      // A late failure must not replace another reply that the user is composing.
      if (!this.state.items.length || this.state.stage === "deferred") {
        this.showNext([item, ...this.state.items])
      } else {
        this.update({items: [...this.state.items, item]})
      }
    } finally {
      if (!sent) this.deliveries.delete(item.id)
      settle(sent)
      if (!lifetime.signal.aborted) this.inFlight.delete(item.id)
    }
  }
  private showNext(items: Notification[]) {
    const failure = items.length ? this.failed.get(items[0].id) : undefined
    if (failure && !failure.deferred) {
      this.update({...initial(), items, stage:"error", options:[failure.option]})
    } else {
      this.update({...initial(), items, stage:failure ? "deferred" : "card"})
    }
  }
  pause() {
    ++this.generation
    clearTimeout(this.timer)
    this.showNext(this.state.items.filter(item => this.failed.has(item.id)))
  }
  dispose() {
    ++this.generation
    clearTimeout(this.timer)
    this.waiting.clear()
    this.membership = undefined
    this.inFlight.clear()
    this.failed.clear()
    this.completed = new Set()
    this.lifetime.abort()
    this.lifetime = new AbortController()
    this.update(initial())
  }
}
