// Text parsing is used only in explicit rules mode.
export type ScheduleSource = { id?: number; text: string; sentAt: number | null };

const DAY = 86_400_000;
const weekdays = [
  ["воскресенье", "sunday"], ["понедельник", "monday"], ["вторник", "tuesday"],
  ["среду", "wednesday"], ["четверг", "thursday"], ["пятницу", "friday"], ["субботу", "saturday"],
];
const hourWords = ["", "час", "два", "три", "четыре", "пять", "шесть", "семь", "восемь", "девять", "десять", "одиннадцать", "двенадцать"];
const datePattern = /(?<![\p{L}\d])(?:\d{4}-\d{2}-\d{2}|\d{1,2}\.\d{1,2}\.\d{4}|сегодня|завтра|послезавтра|today|day after tomorrow|tomorrow|воскресенье|понедельник|вторник|среду|четверг|пятницу|субботу|monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?![\p{L}\d])/giu;
const clockPattern = /(?<![\p{L}\d:+-])(?:(\d{1,2}):(\d{2})(?!:\d)|(?:\b(?:at)\s+|(?<!\p{L})в\s+)(\d{1,2}|час|два|три|четыре|пять|шесть|семь|восемь|девять|десять|одиннадцать|двенадцать)(?![.:]\d)|(\d{1,2})(?=\s*(?:am|pm)\b))(?:\s*(утра|дня|вечера|ночи|am|pm))?(?![\p{L}\d])/giu;
const uncertain = /(?<![\p{L}\d])(?:не|нет|позже|раньше|после|до|между|около|примерно|или|либо|кроме|мск|utc|gmt|msk|est|edt|cst|cdt|mst|mdt|eet|eest|aest|aedt|ist|jst|kst|cet|hst|ast|akst|pst|pdt|cest|bst|pt|et|or|not|between|about|around|before|after(?! tomorrow)|until|from|by|instead of|next|следующ\p{L}*|ближайш\p{L}*|по (?:московскому|вашему|моему|твоему|нашему) времени|по москве)(?![\p{L}\d])|\d{1,2}:\d{2}\s*(?:[-+–—]\s*\d|z\b)/iu;

// Named time zones can be cities, abbreviations, IANA IDs or localized names.
// Use the profile zone only when the cited clock has no explicit zone qualifier.
function hasZoneQualifier(text: string): boolean {
  return /(?<!\p{L})[Пп]о\s+\p{Lu}/u.test(text) || /(?<!\p{L})(?:по\s+(?:времени|часовому|москве)|по\s+\p{L}+\s+времени|\p{L}+\s+time|[a-z]+\/[a-z_]+)(?!\p{L})/iu.test(text) ||
    [...text.matchAll(clockPattern)].some(match => {
      const suffix = text.slice(match.index + match[0].length);
      return /^\s*(?:[,(\[]\s*)?(?:по\s|in\s|[+-]\s*\d|[A-Z]{2,6}(?!\p{L})|z\b)/u.test(suffix);
    });
}

function sameClause(text: string): boolean {
  const date = [...text.matchAll(datePattern)][0];
  const clock = [...text.matchAll(clockPattern)][0];
  if (!date || !clock) return false;
  const [first, last] = date.index < clock.index ? [date, clock] : [clock, date];
  const between = text.slice(first.index + first[0].length, last.index).trim();
  return between.split(/[\s,–—-]+/u).every(word =>
    /^(?:|в|во|на|at|on|давай|давайте|встретимся|созвонимся|встреча|созвон|meet|call|we|let’s|let's)$/iu.test(word));
}

function localParts(format: Intl.DateTimeFormat, instant: number) {
  const parts = format.formatToParts(instant);
  const part = (name: Intl.DateTimeFormatPartTypes) => Number(parts.find(p => p.type === name)?.value);
  return Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"));
}

function day(source: ScheduleSource, format: Intl.DateTimeFormat) {
  const matches = [...source.text.toLowerCase().matchAll(datePattern)];
  if (matches.length !== 1) return null;
  const value = matches[0][0];
  if (/^\d/.test(value)) {
    const [year, month, date] = (value.includes("-") ? value.split("-") : value.split(".").reverse()).map(Number);
    if (year < 1000) return null;
    const midnight = Date.UTC(year, month - 1, date);
    const actual = new Date(midnight);
    return actual.getUTCMonth() === month - 1 && actual.getUTCDate() === date ? midnight : null;
  }
  if (!source.sentAt) return null;
  const localDay = Math.floor(localParts(format, source.sentAt * 1000) / DAY) * DAY;
  const weekday = weekdays.findIndex(names => names.includes(value));
  if (weekday >= 0) {
    const distance = (weekday - new Date(localDay).getUTCDay() + 7) % 7;
    return distance ? localDay + distance * DAY : null;
  }
  const days = ["сегодня", "today"].includes(value) ? 0 : ["завтра", "tomorrow"].includes(value) ? 1 : 2;
  return localDay + days * DAY;
}

function time(text: string) {
  const matches = [...text.toLowerCase().matchAll(clockPattern)];
  if (matches.length !== 1) return null;
  const [, hoursWithMinutes, minutes, bare, englishHour, period] = matches[0];
  const word = hoursWithMinutes ?? bare ?? englishHour;
  let hour = /^\d+$/.test(word) ? Number(word) : hourWords.indexOf(word);
  const minute = Number(minutes ?? 0);
  if (period) {
    if (hour < 1 || hour > 12) return null;
    if (period === "дня" && hour > 5 && hour !== 12) return null;
    if (period === "вечера" && (hour < 5 || hour === 12)) return null;
    if (period === "утра" && (hour < 4 || hour === 12)) return null;
    if (period === "ночи" && hour > 5 && hour !== 12) return null;
    if (["утра", "ночи", "am"].includes(period)) hour %= 12;
    else hour = hour % 12 + 12;
  } else if (!hoursWithMinutes && hour <= 12) return null;
  if (hour < 0 || hour > 23 || minute > 59) return null;
  return (hour * 60 + minute) * 60_000;
}

export function invitationSchedule(dateMessage: ScheduleSource, timeMessage: ScheduleSource, zone: string | null): Date | null {
  if (!zone || uncertain.test(dateMessage.text) || uncertain.test(timeMessage.text) ||
      hasZoneQualifier(dateMessage.text) || hasZoneQualifier(timeMessage.text)) return null;
  try {
    const format = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit",
      day: "2-digit", hour: "2-digit", minute: "2-digit" });
    const date = day(dateMessage, format);
    const clock = time(timeMessage.text);
    if (date === null || clock === null) return null;
    // A newly cited day may itself contain a replacement or ambiguous clock.
    // An older clock citation cannot resolve that later proposal.
    if (dateMessage.id !== undefined && timeMessage.id !== undefined && dateMessage.id > timeMessage.id &&
        dateMessage.text.match(clockPattern)) return null;
    if (timeMessage.text.match(datePattern) && (day(timeMessage, format) !== date || !sameClause(timeMessage.text))) return null;
    const wall = date + clock;
    return resolveWallTime(wall, format, Math.max(dateMessage.sentAt ?? 0, timeMessage.sentAt ?? 0) * 1000);
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}


function resolveWallTime(wall: number, format: Intl.DateTimeFormat, earliest: number) {
  // Try the civil offsets on either side of a transition and round-trip each
  // candidate. A DST gap has no matching instant, an overlap has two.
  const offsets = new Set([wall - DAY, wall, wall + DAY].map(probe => localParts(format, probe) - probe));
  const candidates = [...offsets].map(offset => wall - offset).filter(epoch => localParts(format, epoch) === wall);
  if (candidates.length !== 1 || candidates[0] < earliest) return null;
  return new Date(candidates[0]);
}

export function invitationZone(zone?: string | null) {
  if (!zone) return null;
  try {
    return new Intl.DateTimeFormat("en-GB", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit",
      day: "2-digit", hour: "2-digit", minute: "2-digit" });
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}

export function localSentAt(format: Intl.DateTimeFormat | null, epoch?: number | null) {
  if (!format || typeof epoch !== "number" || !Number.isSafeInteger(epoch) || !Number.isFinite(new Date(epoch * 1000).getTime())) return null;
  return new Date(localParts(format, epoch * 1000)).toISOString().slice(0, 16);
}

export function structuredSchedule(date: string | null, time: string | null, format: Intl.DateTimeFormat | null, sentAt: number | null) {
  if (!date || !time || !format || sentAt === null || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) return null;
  const civil = date + "T" + time;
  const wall = Date.parse(civil + ":00Z");
  if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0, 16) !== civil) return null;
  return resolveWallTime(wall, format, sentAt * 1000 + 1);
}
