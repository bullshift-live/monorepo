import assert from "node:assert/strict";
import { test } from "node:test";
import { consensus } from "../src/assistant/voice-consensus";
import { cleanTranscript, cleanTranscriptDelta } from "../src/transcription/clean-transcript";

test("five independent agreeing voices needed, split votes abstain", () => {
  const a = { model: "m", embedding: [1,0] }, b = { model: "m", embedding: [0,1] };
  assert.equal(consensus(Array(4).fill(a), 5), undefined);
  assert.deepEqual(consensus([...Array(5).fill(a), b], 5), a);
  assert.equal(consensus([...Array(5).fill(a), ...Array(5).fill(b)], 5), undefined);
});
test("only known sound annotations disappear, spoken words and bracketed details survive", () => {
  assert.equal(cleanTranscript("Завтра [музыка] в одиннадцать [шум]."), "Завтра в одиннадцать.");
  assert.equal(cleanTranscript("[MUSIC] [аплодисменты]."), "");
  assert.equal(cleanTranscript("Включи музыку [версия 2]."), "Включи музыку [версия 2].");
});

test("streaming with a bracket split across chunks preserves ordinary text", () => {
  const first = cleanTranscriptDelta("Да [му");
  assert.equal(first.text, "Да ");
  const next = cleanTranscriptDelta(first.pending + "зыка]встретимся [вер");
  assert.equal(next.text, " встретимся ");
  assert.equal(cleanTranscriptDelta(next.pending + "сия 2]").text, "[версия 2]");
});

test("Scribe sound cues disappear alone, inside speech and across streaming chunks", () => {
  for (const cue of ["outro jingle", "static", "keyboard typing"]) {
    const marker = "[" + cue + "]";
    assert.equal(cleanTranscript(marker), "");
    assert.equal(cleanTranscript("Давай " + marker + " завтра."), "Давай завтра.");
    const first = cleanTranscriptDelta(marker.slice(0, 3));
    assert.equal(first.text, "");
    assert.equal(cleanTranscriptDelta(first.pending + marker.slice(3)).text.trim(), "");
  }
  assert.equal(cleanTranscript("[static method]"), "");
  assert.equal(cleanTranscript(" [unknown sound] ... [outro jingle] "), "");
  assert.equal(cleanTranscript("Открой [static method]."), "Открой [static method].");
});
