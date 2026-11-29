import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { BadRequestException, NotFoundException } from "@nestjs/common";
import { DatabaseService } from "../src/database/database.service";
import { PeopleService } from "../src/people/people.service";
import { MeetingsService } from "../src/meetings/meetings.service";

test("meetings isolate owners, retain goal IDs, filter UTC dates and detach deleted people", async () => {
  const db = new DatabaseService();
  const people = new PeopleService(db);
  const meetings = new MeetingsService(db,people);
  const user = randomUUID();
  const other = randomUUID();
  try {
    await db.appUser.createMany({ data: [user, other].map((id) => ({ id, name: "Test" })) });
    const person = await people.create(user,{ name: "Контрагент", notes: "Уточнить сроки" });
    const otherPerson = await people.create(other,{ name: "Другой контрагент" });
    const meeting = await meetings.create(user,{
      title: "Контракт",
      person_ids: [person.id],
      goals: ["Согласовать сроки", "Согласовать стоимость"],
      scheduled_at: "2026-11-24T01:00:00+03:00",
    });
    assert.equal(meeting.type,"negotiation");
    assert.equal(meeting.status,"draft");
    assert.equal(meeting.retain_transcript,true);
    assert.equal((await meetings.list(user,"2026-11-23")).length,1);
    assert.equal((await meetings.list(user,"2026-11-24")).length,0);
    assert.equal((await meetings.list(other)).length,0);
    await assert.rejects(meetings.get(other,meeting.id),NotFoundException);
    await assert.rejects(people.get(other,person.id),NotFoundException);
    await assert.rejects(meetings.update(other,meeting.id,{ title: "Изменено" }),NotFoundException);
    await assert.rejects(meetings.create(user,{ title: "X", person_ids: [otherPerson.id], goals: ["Y"] }),NotFoundException);

    const updated = await meetings.updateGoal(user,meeting.id,meeting.goals[0].id,{ status: "achieved" });
    assert.equal(updated.goals[0].status,"achieved");
    const reordered = await meetings.update(user,meeting.id,{ goals: ["Согласовать стоимость", "Согласовать сроки"] });
    assert.equal(reordered.goals[1].id,meeting.goals[0].id);
    assert.equal(reordered.goals[1].status,"achieved");
    await Promise.all([
      meetings.update(user,meeting.id,{ instructions: "Проверить детали" }),
      meetings.updateGoal(user,meeting.id,meeting.goals[1].id,{ status: "in_progress" }),
    ]);
    const concurrent = await meetings.get(user,meeting.id);
    assert.equal(concurrent.instructions,"Проверить детали");
    assert.equal(concurrent.goals.find((goal) => goal.id === meeting.goals[1].id)?.status,"in_progress");
    await db.query(`UPDATE app_users SET preferences = '{"language":"en","hint_frequency":"on_demand","hint_types":["question"],"retain_transcript":false}'::jsonb WHERE id=$1::uuid`,[user]);
    const inherited = await meetings.create(user,{ title: "Preferences",goals:["Target"] });
    assert.equal(inherited.language,"en");
    assert.equal(inherited.hint_frequency,"on_demand");
    assert.deepEqual(inherited.hint_types,["question"]);
    assert.equal(inherited.retain_transcript,false);
    const explicit = await meetings.create(user,{ title: "Explicit",goals:["Target"],language:"ru",retain_transcript:true });
    assert.equal(explicit.language,"ru");
    assert.equal(explicit.retain_transcript,true);
    await people.remove(user,person.id);
    assert.deepEqual((await meetings.get(user,meeting.id)).person_ids,[]);
    assert.equal((await meetings.get(user,meeting.id)).goals.length,2);
    await assert.rejects(meetings.remove(other,meeting.id),NotFoundException);
    assert.deepEqual(await meetings.remove(user,meeting.id),{ deleted: true });
  } finally {
    await db.appUser.deleteMany({ where: { id: { in: [user, other] } } });
    await db.onModuleDestroy();
  }
});

test("meeting input rejects impossible dates, unbounded goals, invalid preferences and spoofed fields", async () => {
  const db = new DatabaseService();
  const people = new PeopleService(db);
  const meetings = new MeetingsService(db,people);
  const user = randomUUID();
  try {
    await db.appUser.create({ data: { id: user, name: "Test" } });
    for (const invalid of [
      { goals: [] },
      { goals: ["1","2","3","4"] },
      { goals: ["Повтор", "Повтор"] },
      { scheduled_at: "2026-02-30T12:00:00Z" },
      { scheduled_at: "0000-01-01T12:00:00Z" },
      { scheduled_at: "2026-11-24T12:00:00" },
      { hint_frequency: "always" },
      { hint_types: ["question","question"] },
      { retain_transcript: "false" },
      { language: "de" },
      { user_id: randomUUID() },
      { status: "ready" },
    ]) {
      await assert.rejects(meetings.create(user,{ title: "Контракт",goals:["Уточнить сроки"],...invalid }),BadRequestException);
    }
    assert.equal((await meetings.list(user)).length,0);
    await assert.rejects(meetings.list(user,"0000-01-01"),BadRequestException);
  } finally {
    await db.appUser.deleteMany({ where: { id: user } });
    await db.onModuleDestroy();
  }
});
