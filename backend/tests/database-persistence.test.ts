import "reflect-metadata";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseService } from "../src/database/database.service";
import { AuthService } from "../src/auth/auth.service";
import { PeopleService } from "../src/people/people.service";
import { MeetingsService } from "../src/meetings/meetings.service";

test("account sessions, people, meeting goals and preferences survive database restart", async () => {
  const path = await mkdtemp(join(tmpdir(), "negotiations-db-"));
  const previous = process.env.APP_DB_PATH;
  process.env.APP_DB_PATH = path;
  let database = new DatabaseService();
  try {
    let auth = new AuthService(database);
    let people = new PeopleService(database);
    let meetings = new MeetingsService(database, people);
    await meetings.ready;
    const account = await auth.authenticateIdentity({ provider: "telegram", subject: "555", name: "Owner" });
    await auth.updatePreferences(account.user.id, { language: "en" });
    const person = await people.create(account.user.id, { name: "Контрагент" });
    const meeting = await meetings.create(account.user.id, { title: "Контракт", person_ids: [person.id], goals: ["Согласовать стоимость"] });
    await meetings.updateGoal(account.user.id, meeting.id, meeting.goals[0].id, { status: "in_progress" });
    await database.onModuleDestroy();

    database = new DatabaseService();
    auth = new AuthService(database);
    people = new PeopleService(database);
    meetings = new MeetingsService(database, people);
    await meetings.ready;
    const principal = await auth.resolve(`Bearer ${account.access_token}`);
    assert.equal(principal.userId, account.user.id);
    assert.equal((await auth.authenticateIdentity({ provider: "telegram", subject: "555", name: "Owner" })).user.id, account.user.id);
    assert.equal((await auth.me(principal.userId)).preferences.language, "en");
    const restored = await meetings.get(principal.userId, meeting.id);
    assert.deepEqual(restored.person_ids, [person.id]);
    assert.equal(restored.goals[0].id, meeting.goals[0].id);
    assert.equal(restored.goals[0].status, "in_progress");
  } finally {
    await database.onModuleDestroy();
    if (previous === undefined) delete process.env.APP_DB_PATH;
    else process.env.APP_DB_PATH = previous;
    await rm(path, { recursive: true, force: true });
  }
});
