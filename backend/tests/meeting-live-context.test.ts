import assert from "node:assert/strict";
import { test } from "node:test";
import { liveHistory } from "../src/assistant/meeting-live-context";

test("meeting dialogue keeps recent turns in order and limits earlier excerpts", () => {
  const turns = Array.from({ length: 16 }, (_, index) => ({
    transcript: `question-${index} ${"a".repeat(2000)}`,
    text: `answer-${index} ${"b".repeat(500)}`,
  }));
  const history = liveHistory(turns);
  assert.match(history[0].content, /выдержки из ранних реплик/);
  assert.match(history[0].content, /question-0/);
  assert.match(history.at(-2)!.content, /^question-15/);
  assert.match(history.at(-1)!.content, /^answer-15/);
  const recentChars = history.slice(1).reduce((sum, message) => sum + message.content.length, 0);
  assert.ok(recentChars <= 4500);
  assert.ok(history[0].content.length <= 1700);
});

test("previous utterances keep their speaker labels apart from the displayed advice", () => {
  const history = liveHistory([{ transcript: "Скидка нужна сегодня.", speaker: "other" },
    { transcript: "Сначала проверю смету.", speaker: "user" }]);
  assert.deepEqual(history.map(item => item.content), ["[Собеседник] Скидка нужна сегодня.", "[Владелец] Сначала проверю смету."]);
});

test("library-derived hints leave the speaker-attributed transcript available for the next turn", () => {
  const turns = [
    { transcript: "Договор действует.", speaker: "other", used_knowledge: true, text: "Отозванная выдержка." },
    { transcript: "Уточню срок.", speaker: "user", text: "Спросите о сроках." },
  ];
  assert.deepEqual(liveHistory(turns).map(message => message.content), [
    "[Собеседник] Договор действует.", "[Владелец] Уточню срок.", "Спросите о сроках.",
  ]);
});
