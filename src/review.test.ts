import { test } from "node:test";
import assert from "node:assert/strict";
import { addedLines, DEFAULT_RULES, globMatch, runRegexRules, type PRFile } from "./review.ts";

test("addedLines maps + lines to new-file line numbers across hunks", () => {
  const patch = [
    "@@ -10,4 +10,5 @@ function f() {",
    " context at 10",
    "-removed (no new line number)",
    "+added at 11",
    "+added at 12",
    " context at 13",
    "@@ -40,2 +41,3 @@",
    " context at 41",
    "+added at 42",
    "\\ No newline at end of file",
  ].join("\n");
  assert.deepEqual(addedLines(patch), [
    { line: 11, text: "added at 11" },
    { line: 12, text: "added at 12" },
    { line: 42, text: "added at 42" },
  ]);
});

test("addedLines: a removed line starting with -- or ++ isn't confused with a header", () => {
  const patch = "@@ -1,2 +1,2 @@\n--- old sql comment\n+++counter;\n";
  assert.deepEqual(addedLines(patch), [{ line: 1, text: "++counter;" }]);
});

test("addedLines: no patch (binary or too large) gives nothing", () => {
  assert.deepEqual(addedLines(undefined), []);
  assert.deepEqual(addedLines(""), []);
});

test("globMatch", () => {
  assert.ok(globMatch("src/**", "src/a.ts"));
  assert.ok(globMatch("src/**", "src/deep/b.ts"));
  assert.ok(!globMatch("src/**", "lib/src/a.ts"));
  assert.ok(!globMatch("src/**", "srcx/a.ts"));
  assert.ok(globMatch("scripts/*", "scripts/seed.ts"));
  assert.ok(!globMatch("scripts/*", "scripts/sub/seed.ts"));
  assert.ok(globMatch("**/*.test.ts", "a.test.ts"));
  assert.ok(globMatch("**/*.test.ts", "x/y/a.test.ts"));
  assert.ok(!globMatch("*.ts", "a.tsx"));
  assert.ok(globMatch("a.b?c", "a.b1c") && !globMatch("a.b?c", "axb1c")); // "." is literal
});

const file = (path: string, ...lines: string[]): PRFile => ({
  path,
  status: "modified",
  patch: `@@ -1,${lines.length} +1,${lines.length} @@\n` + lines.join("\n"),
});
const ids = (files: PRFile[]) => runRegexRules(files, DEFAULT_RULES).map((f) => `${f.rule_id}@${f.path}:${f.line}`);

test("R1 console.log: added lines in src/ only", () => {
  assert.deepEqual(ids([file("src/a.ts", " ok();", "+  console.log(x);")]), ["R1@src/a.ts:2"]);
  assert.deepEqual(ids([file("scripts/seed.ts", "+console.log(x);")]), []); // outside src/
  assert.deepEqual(ids([file("src/a.ts", "-console.log(x);")]), []); // removing one is good
  assert.deepEqual(ids([file("src/a.ts", " console.log(x);")]), []); // untouched context line
  assert.deepEqual(ids([file("src/a.ts", "+console.error(x);")]), []);
});

test("R2 secrets", () => {
  const hits = (line: string) => ids([file("cfg.ts", "+" + line)]);
  assert.deepEqual(hits(`const API_KEY = "sk_live_abcdefghijklmnop";`), ["R2@cfg.ts:1"]);
  assert.deepEqual(hits(`apiKey: 'abcdefghijklmnop1234'`), ["R2@cfg.ts:1"]);
  assert.deepEqual(hits(`"api_key": "abcdefghijklmnop1234",`), ["R2@cfg.ts:1"]); // JSON
  assert.deepEqual(hits(`const id = "AKIAABCDEFGHIJKLMNOP";`), ["R2@cfg.ts:1"]);
  assert.deepEqual(hits(`-----BEGIN RSA PRIVATE KEY-----`), ["R2@cfg.ts:1"]);
  assert.deepEqual(hits(`const token = "short";`), []); // too short to be a real secret
  assert.deepEqual(hits(`const token = process.env.TOKEN;`), []);
  assert.deepEqual(hits(`// the secret is to keep it simple`), []);
});

test("R3 TODO without a ticket", () => {
  const hits = (line: string) => ids([file("a.ts", "+" + line)]);
  assert.deepEqual(hits("// TODO fix this"), ["R3@a.ts:1"]);
  assert.deepEqual(hits("// TODO(PAY-42) fix this"), []);
  assert.deepEqual(hits("// TODO (PAY-42) fix this"), []);
  assert.deepEqual(hits("const todo = list.todo;"), []); // lowercase word, not a marker
});

test("findings carry the quoted line and skip files without a patch", () => {
  const [f] = runRegexRules([file("src/a.ts", "+   console.log(1);  ")], DEFAULT_RULES);
  assert.equal(f.quote, "console.log(1);");
  assert.equal(f.source, "regex");
  assert.deepEqual(runRegexRules([{ path: "src/img.png", status: "added" }], DEFAULT_RULES), []);
});

test("llm rules are ignored by the regex pass", () => {
  assert.ok(runRegexRules([file("src/a.ts", "+try { x() } catch {}")], DEFAULT_RULES).every((f) => f.source === "regex"));
});
