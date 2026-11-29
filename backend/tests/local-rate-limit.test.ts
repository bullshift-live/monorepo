import assert from "node:assert/strict";
import { test } from "node:test";
import { RateLimitService } from "../src/common/rate-limit.service";

test("new keys reuse expired space at capacity without resetting active budgets", t => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const limits = new RateLimitService();
  for (let i=0;i<9999;i++) limits.check("long-"+i, 2, 600000);
  limits.check("short", 1, 100);
  assert.throws(() => limits.check("extra", 1, 100), /Too many requests/);
  now=100;
  limits.check("extra", 1, 100);
  limits.check("long-0",2,600000);
  assert.throws(() => limits.check("long-0",2,600000), /Too many requests/);
  now=600000;
  limits.check("long-0",1,100);
  assert.throws(() => limits.check("long-0",1,100), /Too many requests/);
});
