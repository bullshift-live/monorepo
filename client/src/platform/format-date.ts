// One date style across the workspace: "17 Nov", "17 Nov 2025" for other years, "17 Nov, 14:00" with a time.
type DateInput = string | number | Date

function locale(language: string) {
  return language.split("-")[0] === "ru" ? "ru-RU" : "en-GB"
}

function toDate(value: DateInput) {
  // Date-only strings are calendar days, not UTC midnight.
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) return new Date(value + "T00:00:00")
  return new Date(value)
}

function dayOptions(date: Date, now: Date): Intl.DateTimeFormatOptions {
  return { day: "numeric", month: "short", ...(date.getFullYear() !== now.getFullYear() && { year: "numeric" }) }
}

export function formatDay(value: DateInput, language: string, now = new Date()) {
  const date = toDate(value)
  if (Number.isNaN(date.valueOf())) return String(value)
  return date.toLocaleDateString(locale(language), dayOptions(date, now))
}

export function formatDateTime(value: DateInput, language: string, now = new Date()) {
  const date = toDate(value)
  if (Number.isNaN(date.valueOf())) return String(value)
  const time = date.toLocaleTimeString(locale(language), { hour: "2-digit", minute: "2-digit", hour12: false })
  return `${formatDay(date, language, now)}, ${time}`
}

// Source labels may carry an ISO date or free text; only dates are reformatted.
export function formatSourceDate(value: string, language: string, now = new Date()) {
  return /^\d{4}-\d{2}-\d{2}(T|$)/.test(value) ? formatDay(value.slice(0, 10), language, now) : value
}
