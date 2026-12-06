import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePrUrl } from "./github.ts";

test("parsePrUrl accepts PR links and rejects everything else", () => {
  assert.deepEqual(parsePrUrl("https://github.com/honojs/hono/pull/4012"), { owner: "honojs", repo: "hono", number: 4012 });
  assert.deepEqual(parsePrUrl(" https://github.com/a/b.js/pull/7/files#diff-1 "), { owner: "a", repo: "b.js", number: 7 });
  assert.equal(parsePrUrl("https://github.com/a/b/issues/7"), null);
  assert.equal(parsePrUrl("http://github.com/a/b/pull/7"), null);
  assert.equal(parsePrUrl("https://github.com.evil.com/a/b/pull/7"), null);
  assert.equal(parsePrUrl("https://github.com/a/../b/pull/7"), null); // no path tricks into the API URL
  assert.equal(parsePrUrl("https://github.com/a/b/pull/7x"), null);
  assert.equal(parsePrUrl("https://github.com/a/../pull/7"), null);
});
