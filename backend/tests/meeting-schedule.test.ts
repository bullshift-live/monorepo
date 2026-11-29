import assert from "node:assert/strict";
import { test } from "node:test";
import { meetingInput } from "../src/meetings/meeting.validation";

test("a Telegram setup timestamp with fractional seconds preserves the instant at millisecond precision", () => {
  const meeting = { title: "Setup", goals: ["Prepare"] };
  const scheduled_at = "2026-11-26T00:10:00.987654+03:00";
  assert.equal(meetingInput({ ...meeting, scheduled_at }).scheduled_at, "2026-11-25T21:10:00.987Z");
  assert.throws(() => meetingInput({ ...meeting, scheduled_at: scheduled_at.slice(0, -6) }));
});
