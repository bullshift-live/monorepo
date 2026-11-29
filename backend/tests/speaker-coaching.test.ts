import assert from "node:assert/strict";
import { test } from "node:test";
import { notesForSpeakers } from "../src/assistant/meeting-live-context";

test("coaching attaches each note only to an identified person in this turn", () => {
  const anna = { person_id: "a", person_name: "Alex", notes: "Asked to split delivery into phases." };
  const boris = { person_id: "b", person_name: "Alex", notes: "Asked to involve counsel." };
  const notes = [anna, boris];
  assert.deepEqual(notesForSpeakers(notes, [{ speaker: "other", person_id: "b" }]), [boris]);
  assert.deepEqual(notesForSpeakers(notes, [{ speaker: "other", person_id: "a" }, { speaker: "unknown" }, { speaker: "other", person_id: "b" }]), notes);
  assert.deepEqual(notesForSpeakers(notes, [{ speaker: "user" }, { speaker: "other" }]), []);
  assert.deepEqual(notesForSpeakers(notes, undefined), []);
});
