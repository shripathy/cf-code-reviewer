import { test } from "node:test";
import assert from "node:assert/strict";
import { friendlyAiError, repoAllowed, repoFromAgentPath, utcDay } from "./limits.ts";

test("repoFromAgentPath", () => {
  assert.equal(repoFromAgentPath("/agents/repo-agent/honojs--hono"), "honojs/hono");
  assert.equal(repoFromAgentPath("/agents/repo-agent/Demo--Refunds/sub"), "demo/refunds");
  assert.equal(repoFromAgentPath("/agents/repo-agent/a--b--c"), "a/b--c");
  assert.equal(repoFromAgentPath("/agents/repo-agent/nodash"), null);
  assert.equal(repoFromAgentPath("/agents/repo-agent/%E0%A4%A"), null); // bad escape
  assert.equal(repoFromAgentPath("/eval"), null);
});

test("repoAllowed: exact, case-insensitive, nothing allowed when unset", () => {
  const list = "honojs/hono, demo/refunds";
  assert.ok(repoAllowed(list, "HonoJS/Hono"));
  assert.ok(repoAllowed(list, "demo/refunds"));
  assert.ok(!repoAllowed(list, "honojs/hono-extra"));
  assert.ok(!repoAllowed(undefined, "honojs/hono"));
  assert.ok(!repoAllowed("", ""));
});

test("friendlyAiError and utcDay", () => {
  assert.match(friendlyAiError(new Error("AiError: 4006: you have used up your daily free allocation of 10,000 neurons")), /budget is used up/);
  assert.equal(friendlyAiError(new Error("boom")), "boom");
  assert.equal(utcDay(Date.UTC(2026, 11, 7, 23, 59)), "2026-12-07");
});
