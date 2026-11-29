import { BadRequestException } from "@nestjs/common";
import { stringField } from "./validation";

const RFC3339 = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i;

export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function parseDateTime(value: unknown): number | null {
  if (typeof value !== "string" || !RFC3339.test(value) || !isCalendarDate(value.slice(0, 10))) return null;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) ? milliseconds : null;
}

export function timeZoneField(input: unknown): string {
  const value = stringField(input, "time_zone", 100);
  if (/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/.test(value)) {
    try { return new Intl.DateTimeFormat("en", { timeZone: value }).resolvedOptions().timeZone; }
    catch (error) { if (!(error instanceof RangeError)) throw error; }
  }
  throw new BadRequestException("Invalid time_zone. Provide an IANA name.");
}
