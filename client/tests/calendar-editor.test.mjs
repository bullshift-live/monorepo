import assert from "node:assert/strict"
import { test } from "node:test"
import { saveParticipants } from "../src/pages/MeetingFormPage/participants.ts"

const limitMessage = "At most 20 participants"
const disambiguate = name => "Choose contact for " + name
const guests = [
  { id: 0, name: "Sam", email: "first@example.org" },
  { id: 1, name: "Sam", email: "second@example.org" },
]

test("same-name invitees keep different contacts when a partial save is retried", async () => {
  const calls = [], cache = new Map()
  const create = async name => {
    calls.push(name)
    if (calls.length === 2) throw new Error("unavailable")
    return { id: "person-" + calls.length, name, notes: "" }
  }
  await assert.rejects(saveParticipants(guests, [], cache, create, disambiguate, limitMessage), /unavailable/)
  const ids = await saveParticipants(guests, [], cache, create, disambiguate, limitMessage)
  assert.deepEqual(ids, ["person-1", "person-3"])
  assert.equal(calls.length, 3)
})

test("all imported name collisions require a decision before the first contact write", async () => {
  const contacts = [{ id: "old", name: "Sam", notes: "" }]
  const rows = [{ id: 2, name: "Other" }, ...guests]
  let writes = 0
  const create = async name => ({ id: "new-" + ++writes, name, notes: "" })
  await assert.rejects(saveParticipants(rows, contacts, new Map(), create, disambiguate, limitMessage), /Choose contact for Sam/)
  assert.equal(writes, 0)
  const chosen = [{ ...guests[0], contactId: "old" }, { ...guests[1], contactId: "new" }]
  assert.deepEqual(await saveParticipants(chosen, contacts, new Map(), create, disambiguate, limitMessage), ["old", "new-1"])
})

test("manually entered names still reuse one exact contact and deduplicate new names", async () => {
  const rows = ["Sam", "Pat", " PAT "].map((name, id) => ({ name, id }))
  const contacts = [{ id: "existing", name: "SAM", notes: "" }]
  let writes = 0
  const ids = await saveParticipants(rows, contacts, new Map(), async name => ({ id: "new-" + ++writes, name, notes: "" }), disambiguate, limitMessage)
  assert.deepEqual(ids, ["existing", "new-1"])
  assert.equal(writes, 1)
})

test("an imported schedule previews local wall time and retains its exact instant until edited", async () => {
  const { calendarDraftMeeting, scheduledAt } = await import("../src/pages/MeetingFormPage/calendar-draft.ts")
  const start = new Date(2030, 10, 21, 0, 5, 32).toISOString()
  const event = { id: "event", title: "Terms", start, meetUrl: "https://meet.google.com/example", attendees: [], attendeesOmitted: false }
  const meeting = calendarDraftMeeting(event)
  assert.deepEqual([meeting.title, meeting.date, meeting.time, meeting.context, meeting.goals], ["Terms", "2030-11-21", "00:05", event.meetUrl, []])
  assert.equal(scheduledAt(meeting.date, meeting.time, meeting, event), start)
  assert.equal(scheduledAt(meeting.date, "02:25", meeting, event), new Date(2030, 10, 21, 2, 25).toISOString())
})

test("the meeting limit counts unique contacts before creating any imported people", async () => {
  const rows = Array.from({ length: 21 }, (_, id) => ({ id, name: "Guest " + id }))
  let writes = 0
  const create = async name => ({ id: String(++writes), name, notes: "" })
  await assert.rejects(saveParticipants(rows, [], new Map(), create, disambiguate, limitMessage), /20/)
  assert.equal(writes, 0)
  rows[20].name = rows[0].name
  const ids = await saveParticipants(rows, [], new Map(), create, disambiguate, limitMessage)
  assert.equal(ids.length, 20)
  assert.equal(writes, 20)
})
