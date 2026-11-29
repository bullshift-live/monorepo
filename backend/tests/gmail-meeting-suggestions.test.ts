import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { DatabaseService } from "../src/database/database.service";
import { MeetingSuggestionsService } from "../src/meetings/meeting-suggestions.service";
import { GmailMeetingSuggestions, isCalendarMessage } from "../src/google/gmail-meeting-suggestions";

test("filters Calendar sender, nested calendar MIME and ICS attachments without filtering Meet links", () => {
  assert.equal(isCalendarMessage({ headers: [{ name: "From", value: "Google Calendar <calendar-notification@google.com>" }] }), true);
  assert.equal(isCalendarMessage({ parts: [{ parts: [{ mimeType: "text/calendar; method=CANCEL" }] }] }), true);
  assert.equal(isCalendarMessage({ parts: [{ filename: "invite.ICS" }] }), true);
  assert.equal(isCalendarMessage({ mimeType: "text/plain", body: { data: Buffer.from("Meet at 3 via https://meet.google.com/abc").toString("base64url") } }), false);
});

test("keeps Gmail suggestions account scoped and accepts an invitation once after cursor replay", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async () => {
  const db = new DatabaseService({ datasourceUrl: process.env.MCP_TEST_DATABASE_URL });
  const userId = randomUUID(), otherId = randomUUID(), mailboxId = randomUUID(), emailId = randomUUID();
  const now = new Date();
  const time = new Date(+now + 3_600_000);
  const scanned: string[] = [];
  const worker = new GmailMeetingSuggestions(db, {
    async request(_box: unknown, path: string) {
      return {
        labelIds: ["INBOX"],
        payload: {
          mimeType: path.endsWith("invite") ? "text/calendar" : "text/plain",
          headers: [{ name: "From", value: "Sender <sender@example.com>" }],
          body: { data: Buffer.from("Can we meet in an hour?").toString("base64url") },
        },
      };
    },
  } as never, {
    async classifyEmail(text: string) { scanned.push(text); return { action: "suggest", title: "Project call", scheduledAt: time }; },
  } as never);
  const suggestions = new MeetingSuggestionsService(db, {} as never, {} as never, {} as never);
  const list = async (owner: string) => (await suggestions.list(owner)).suggestions as { id: string; source: string }[];
  try {
    await db.appUser.createMany({ data: [{ id: userId, name: "Owner" }, { id: otherId, name: "Other" }] });
    await db.gmailMailbox.create({ data: { id: mailboxId, userId, googleSub: "gmail-owner", email: "owner@example.com", refreshToken: "fixture" } });
    await db.gmailMessage.createMany({ data: [
      { id: emailId, source: "ordinary" }, { id: randomUUID(), source: "invite" },
    ].map(row => ({ ...row, mailboxId, thread: row.source, labels: ["INBOX"], name: "Sender", recipient: "sender@example.com",
      subject: "Meeting", preview: "", sentAt: now, meetingScanDue: now })) });
    await worker.scan();
    assert.equal(scanned.length, 1);
    await db.gmailMessage.update({ where: { id: emailId }, data: { meetingScanDue: now } });
    await worker.scan();
    const [item, duplicate] = await list(userId);
    assert.equal(item.source, "gmail");
    assert.equal(duplicate, undefined);
    assert.deepEqual(await list(otherId), []);
    await assert.rejects(suggestions.accept(otherId, item.id));
    const accepted = await suggestions.accept(userId, item.id, undefined, time);
    assert.deepEqual(await suggestions.accept(userId, item.id, undefined, time), accepted);
    assert.deepEqual(await list(userId), []);
    assert.ok(await db.personIdentity.findFirst({ where: { userId, provider: "email", externalId: "sender@example.com" } }));
    await db.gmailMailbox.delete({ where: { id: mailboxId } });
    assert.equal(await db.meetingSuggestion.count({ where: { id: item.id } }), 0);
    assert.equal(await db.meeting.count({ where: { id: accepted.meeting_id } }), 1);
  } finally {
    await db.appUser.deleteMany({ where: { id: { in: [userId, otherId] } } });
    await db.$disconnect();
  }
});
