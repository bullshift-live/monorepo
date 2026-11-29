import "reflect-metadata";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseService } from "../src/database/database.service";
import type { OpenRouterService } from "../src/llm/openrouter.service";
import { PortraitAboutService } from "../src/people/portrait-about.service";

test("the description reuses the monthly portrait and exposes its worker status without extra synthesis", async () => {
  let rows: { retrying: boolean }[] = [];
  let queries = 0;
  let configured = true;
  const db = { query: async () => { queries++; return { rows }; } } as unknown as DatabaseService;
  const llm = { isConfigured: () => configured } as OpenRouterService;
  const service = new PortraitAboutService(db, llm);
  const get = (summary = "") => service.get("u", "p", { summary, facts: [] });
  const summary = "Наблюдения о поведении\nУточняет критерий готовности.";
  assert.deepEqual(await get(summary), { about: summary, about_status: "ready" });
  assert.equal(queries, 0);
  assert.equal((await get()).about_status, "insufficient");
  rows = [{ retrying: false }];
  assert.equal((await get()).about_status, "pending");
  configured = false;
  assert.equal((await get()).about_status, "unavailable");
  configured = true;
  rows = [{ retrying: true }];
  assert.equal((await get()).about_status, "unavailable");
});
