import assert from "node:assert/strict";
import { test } from "node:test";
import { enabledHintTypes, isRepeatedHint, parseMeetingHint, withoutAutomaticHint } from "../src/assistant/meeting-hints";

test("meeting hint policy enforces the selected type, goal, and verified source map", () => {
  const now = new Date("2026-11-25T12:00:00Z");
  const options = {
    types: enabledHintTypes(["fact_check"]), goals: [{ id: "goal1" }], sources: [],
    mode: "manual" as const, language: "ru", now,
  };
  const hint = parseMeetingHint(JSON.stringify({
    hint: { type: "fact_check", text: "Неподтверждённый факт", goal_id: "goal1", source_ids: ["made_up"] },
  }), options);
  assert.equal(hint?.evidence, "unconfirmed");
  assert.equal(hint?.goal_id, "goal1");
  assert.deepEqual(hint?.sources, []);
  assert.match(hint?.text ?? "", /Уточните источник/);
  assert.throws(() => parseMeetingHint('{"hint":{"type":"question","text":"Вопрос","goal_id":null,"source_ids":[]}}', options));
  assert.equal(parseMeetingHint('{"hint":null}', options), null);
});

test("automatic modes enforce their intervals and repeated hints ignore simple punctuation and casing", () => {
  const at = new Date(0).toISOString();
  assert.equal(withoutAutomaticHint("on_demand", null, 60_000), "on_demand");
  assert.equal(withoutAutomaticHint("normal", at, 14_999), "cooldown");
  assert.equal(withoutAutomaticHint("normal", at, 15_000), undefined);
  assert.equal(withoutAutomaticHint("rare", at, 30_000), "cooldown");
  assert.equal(withoutAutomaticHint("rare", at, 45_000), undefined);
  assert.equal(isRepeatedHint("Уточните сумму!", ["уточните  сумму."]), true);
});

test("pressure advice stays conditional for an unknown speaker without qualifying ordinary bargaining", () => {
  const options = { types: enabledHintTypes(["tactic"]), goals: [], sources: [], mode: "automatic" as const,
    language: "ru", now: new Date(), speakerUnknown: true };
  const hint = (target?: string, text = "Попросите время на проверку.") => JSON.stringify({
    hint: { type: "tactic", pressure_target: target, text, goal_id: null, source_ids: [] },
  });
  for (const target of [undefined, "unclear", "wearer"]) {
    assert.match(parseMeetingHint(hint(target), options)!.text, /^Если это обращено к вам/);
  }
  assert.equal(parseMeetingHint(hint("none"), options)!.text, "Попросите время на проверку.");
  assert.ok(parseMeetingHint(hint("wearer", "Я".repeat(300)), options)!.text.length <= 300);
});
