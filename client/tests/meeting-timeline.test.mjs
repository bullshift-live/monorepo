import test from "node:test"
import assert from "node:assert/strict"
import { meetingTimeline } from "../src/features/meeting-recording/meeting-timeline.ts"

test("preserves segment targets and applies the latest guest correction across packets and replay", () => {
  const guest = { speaker: "unknown", transcript: "Hello", guest_tag: 2 }
  const owner = { speaker: "user", transcript: "Hi" }
  const first = { event_id: 1, type: "transcript.final", request_id: "a", segments: [owner, guest] }
  const second = { event_id: 4, type: "transcript.final", request_id: "b", segments: [guest] }
  const response = { event_id: 3, type: "response", request_id: "a" }
  const label = { event_id: 5, type: "speaker.labeled", target_event_id: 1, segment_index: 1, guest_tag: 2, person_id: "p" }
  const correction = { ...label, event_id: 7, target_event_id: 4, segment_index: 0, person_id: "q" }
  const { results } = meetingTimeline([first, response, second, label, correction])
  assert.deepEqual(results.map(r => [r.event_id, r.transcriptEventId]), [[3, 1], [4, 4]])
  assert.deepEqual(results.map(r => r.segments.map(s => s.person_id)), [[undefined, "q"], ["q"]])
  assert.deepEqual(results[0].segments[0], owner)
})

test("a correction without a guest number applies only to its target; legacy turns remain visible", () => {
  const segment = { speaker: "unknown", transcript: "Hello" }
  const final = { event_id: 1, type: "transcript.final", request_id: "a", segments: [segment, segment] }
  const legacy = { event_id: 2, type: "response", transcript: "Old turn" }
  const label = { type: "speaker.labeled", event_id: 3, target_event_id: 1, segment_index: 1, person_id: "p" }
  const { results } = meetingTimeline([final, legacy, label])
  assert.deepEqual(results[0].segments.map(s => s.person_id), [undefined, "p"])
  assert.equal(results[1].transcript, "Old turn")
  assert.equal(results[1].transcriptEventId, undefined)
})

test("a late wearer match updates the original short turn without adding a card or replacing a manual label", () => {
  const final={event_id:1,type:"transcript.final",request_id:"r",segments:[{speaker:"unknown",transcript:"Алло"}]}
  const response={event_id:2,type:"response",request_id:"r"}
  const resolved={event_id:3,type:"speaker.resolved",target_event_id:1,segment_index:0,speaker:"user"}
  const updated=meetingTimeline([final,response,resolved]).results
  assert.equal(updated.length,1)
  assert.equal(updated[0].segments[0].speaker,"user")
  const manual={event_id:4,type:"speaker.labeled",target_event_id:1,segment_index:0,person_id:"person"}
  assert.equal(meetingTimeline([final,response,resolved,manual]).results[0].segments[0].speaker,"other")
})

test("the live feed joins consecutive words by an identified speaker while keeping distinct voices separate", async () => {
  const { groupLiveSegments } = await import("../src/features/meeting-recording/meeting-timeline.ts")
  const source = [
    {speaker:"user",transcript:"Слушай,"},{speaker:"user",transcript:"нет,"},{speaker:"user",transcript:"не получится."},
    {speaker:"other",guest_tag:7,transcript:"Хорошо."},{speaker:"other",guest_tag:7,transcript:"Давай так."},
    {speaker:"other",transcript:"Да."},{speaker:"other",transcript:"Нет."},
  ]
  assert.deepEqual(groupLiveSegments(source).map(s=>s.transcript),["Слушай, нет, не получится.","Хорошо. Давай так.","Да.","Нет."])
  assert.equal(source[0].transcript,"Слушай,")
})

test("number confirmed interlocutors across independent packets, including earlier tagged turns", async () => {
  const { interlocutorNumbers } = await import("../src/features/meeting-recording/meeting-timeline.ts")
  const packet = (id, tags) => ({event_id:id, request_id:String(id), segments:tags.map(guest_tag=>({speaker:"other",guest_tag}))})
  const rows=[packet(1,[5]),packet(2,[5]),packet(3,[9,9])]
  assert.deepEqual([...interlocutorNumbers([...rows,rows[2]])],[])
  assert.deepEqual([...interlocutorNumbers([...rows,packet(4,[9])])],[[5,1],[9,2]])
  assert.deepEqual([...interlocutorNumbers([packet(1,[5]),packet(2,[9]),packet(3,[9]),packet(4,[5])])],[[5,1],[9,2]])
})

test("late context updates only the unresolved turn and carries a stable guest number", () => {
  const final = { event_id:1,type:"transcript.final",request_id:"r",segments:[
    {speaker:"unknown",transcript:"Угу"},
    {speaker:"user",transcript:"Да"},
    {speaker:"unknown",speaker_reviewed:true,transcript:"Ага"},
  ] }
  const correction = index => ({event_id:2+index,type:"speaker.resolved",target_event_id:1,segment_index:index,
    speaker:"other",guest_tag:5,guest_confirmed:true})
  const [row] = meetingTimeline([final,correction(0),correction(1),correction(2)]).results
  assert.deepEqual(row.segments.map(s=>[s.speaker,s.guest_tag]),[["other",5],["user",undefined],["unknown",undefined]])
  assert.equal(row.segments[0].transcript,"Угу")
})

test("empty responses, blank segments and dismissed hint-only rows leave no empty feed cards", async () => {
  const {visibleFeedRows} = await import("../src/features/meeting-recording/meeting-timeline.ts")
  const events = [
    {event_id:1,type:"response",transcript:" ",segments:[{transcript:"  "}]},
    {event_id:2,type:"response",request_id:"hint_2",transcript:"previous utterance",text:" "},
    {event_id:3,type:"response",text:"Dismissed hint"},
    {event_id:4,type:"request.error"},
    {event_id:5,type:"response",text:"Dismissed hint",transcript:"Still visible"},
    {event_id:6,type:"response",segments:[{transcript:""},{transcript:"Hello"}]},
  ]
  const rows = visibleFeedRows(events,new Set([3,5]))
  assert.deepEqual(rows.map(row=>row.event_id),[4,5,6])
  assert.deepEqual(rows[2].segments,[{transcript:"Hello"}])
})
