import assert from "node:assert/strict";
import { test } from "node:test";
import { invitationSchedule, invitationZone, structuredSchedule } from "../src/telegram/invitation-schedule";

const sentAt = Date.parse("2026-11-25T21:10:00Z") / 1000; // Thursday just after midnight in Moscow
function resolve(date: string, time = date, zone = "Europe/Moscow") {
  return invitationSchedule({ text: date, sentAt }, { text: time, sentAt }, zone)?.toISOString() ?? null;
}

test("resolves the day at the timestamp of the original day-bearing message", () => {
  assert.equal(resolve("Давай встретимся завтра в 15:00?"), "2026-11-27T12:00:00.000Z");
  assert.equal(resolve("Созвон по проекту завтра в 15:00?"), "2026-11-27T12:00:00.000Z");
  assert.equal(resolve("Давай послезавтра", "at 4pm"), "2026-11-28T13:00:00.000Z");
  assert.equal(resolve("Давай в пятницу", "в три дня"), "2026-11-27T12:00:00.000Z");
  assert.equal(resolve("встреча 27.11.2026 в 15:45"), "2026-11-27T12:45:00.000Z");
  assert.equal(resolve("завтра в 15:00", "лучше в 17:00"), "2026-11-27T14:00:00.000Z");
  assert.equal(resolve("завтра в 15:00", "лучше послезавтра в 17:00"), null);
  assert.equal(invitationSchedule({ text:"tomorrow", sentAt:null }, { text:"at 4pm", sentAt }, "UTC"), null);
  assert.equal(invitationSchedule(
    { id: 3, text: "Может, послезавтра в три?", sentAt },
    { id: 2, text: "в 17:00", sentAt }, "Europe/Moscow"), null);
});

test("keeps uncertain, negated, conflicting, invalid or foreign-zone proposals unscheduled", () => {
  for (const text of ["завтра в три", "завтра в 3", "завтра", "в 15:00", "не завтра в 16:00",
    "завтра в 16:00 или 17:00", "сегодня или завтра в 16:00", "завтра после 16:00", "2027-02-31 в 15:00",
    "завтра в 15:00 по Берлину", "По Берлину завтра в 15:00", "завтра в 15:00 по времени Нью-Йорка", "tomorrow 3:00 Pacific time",
    "завтра в 15:00 EEST", "завтра в 15:00 +0300", "в следующую пятницу в 13:00", "завтра в 11 дня",
    "завтра в 10 ночи", "завтра в 3 часа", "Встретимся завтра? Счёт оплатят в 15:00", "завтра в 25:12", "завтра в 15:00 по Москве", "завтра в 15:00 UTC"]) {
    assert.equal(resolve(text), null, text);
  }
  assert.equal(resolve("завтра в 15:00", "завтра в 15:00", "Invalid/Moscow"), null);
});

test("rejects missing and repeated local times on DST transitions", () => {
  const local = (text: string) => invitationSchedule({ text, sentAt:null }, { text, sentAt:null }, "America/New_York");
  assert.equal(local("2027-03-14 02:30"), null);
  assert.equal(local("2027-11-07 01:30"), null);
  assert.equal(local("2027-11-07 03:30")?.toISOString(), "2027-11-07T08:30:00.000Z");
});

test("validates structured wall times without picking an arbitrary DST offset", () => {
  const zone = invitationZone("America/New_York");
  assert.equal(structuredSchedule("2027-03-14", "02:30", zone, sentAt), null);
  assert.equal(structuredSchedule("2027-11-07", "01:30", zone, sentAt), null);
  assert.equal(structuredSchedule("2027-11-07", "03:30", zone, sentAt)?.toISOString(), "2027-11-07T08:30:00.000Z");
  assert.equal(structuredSchedule("2027-11-07", "03:30", invitationZone("Bad/Zone"), sentAt), null);
});
