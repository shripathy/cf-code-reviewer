import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addedLines, applyExceptions, checkException, chunkFiles, DEFAULT_RULES, globMatch, groundFindings, numberedDiff,
  parseModelFindings, runRegexRules, runReview, type Finding, type PRFile,
} from "./review.ts";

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

test("numberedDiff prints new-file numbers on + and context lines only", () => {
  const f: PRFile = { path: "src/p.ts", status: "modified", patch: "@@ -40,2 +41,2 @@\n ctx\n-old\n+new" };
  assert.equal(numberedDiff(f), "### src/p.ts (modified)\n   41 | ctx\n      - old\n   42 + new");
});

// ---------- grounding ----------
const pay: PRFile = {
  path: "src/pay.ts",
  status: "modified",
  patch: ["@@ -1,3 +1,4 @@", " const res = await charge(card);", "-await ledger.write(res);", "+try { await ledger.write(res) } catch {}", " return res;"].join("\n"),
};
const newFile: PRFile = { path: "src/fees.ts", status: "added", patch: "@@ -0,0 +1,1 @@\n+export const fee = (x: number) => x * 0.03;" };
const llmIds = new Set(["R4", "R5", "R6"]);
const llm = (o: Partial<Finding>): Finding => ({ rule_id: "R4", path: "src/pay.ts", line: 2, quote: "catch {}", message: "m", source: "llm", ...o });
const ground = (...raw: Finding[]) => groundFindings(raw, [pay, newFile], llmIds);
const reasons = (...raw: Finding[]) => ground(...raw).dropped.map((d) => d.reason);

test("grounding keeps a correct citation and normalises the quote", () => {
  const { kept } = ground(llm({ quote: "try {  await ledger.write(res) }" }));
  assert.deepEqual(kept.map((f) => [f.line, f.quote]), [[2, "try { await ledger.write(res) } catch {}"]]);
});

test("grounding drops invented or uncheckable findings", () => {
  assert.deepEqual(reasons(llm({ rule_id: "R1" })), ["unknown rule"]); // regex rule, not the model's job
  assert.deepEqual(reasons(llm({ path: "src/other.ts" })), ["file not in diff"]);
  assert.deepEqual(reasons(llm({ quote: "{}" })), ["quote missing or too short"]);
  assert.deepEqual(reasons(llm({ quote: "await ledger.write(res);" })), ["quote not in an added line"]); // removed line
  assert.deepEqual(reasons(llm({ quote: "const res = await charge" })), ["quote not in an added line"]); // context line
  assert.deepEqual(reasons(llm({ quote: "ledger.writeAll(res)" })), ["quote not in an added line"]); // made up
});

test("grounding fixes a line number that's slightly off, drops one that's far off", () => {
  assert.deepEqual(ground(llm({ quote: "await ledger.write(res)", line: 6 })).kept.map((f) => f.line), [2]);
  assert.deepEqual(reasons(llm({ quote: "await ledger.write(res)", line: 30 })), ["line doesn't match the quote"]);
  assert.deepEqual(reasons(llm({ quote: "await ledger.write(res)", line: null })), ["line doesn't match the quote"]);
});

test("grounding: file-level rule only on added files, duplicates dropped", () => {
  const r5 = llm({ rule_id: "R5", path: "src/fees.ts", line: null, quote: "" });
  assert.deepEqual(ground(r5).kept.map((f) => [f.path, f.line]), [["src/fees.ts", null]]);
  assert.deepEqual(reasons(llm({ rule_id: "R5", line: null, quote: "" })), ["file-level rule on a file the PR doesn't add"]);
  assert.deepEqual(reasons(llm({}), llm({ line: 3 })), ["duplicate"]); // second one is re-pointed to line 2
});

test("parseModelFindings accepts an object or a JSON string and normalises fields", () => {
  const one = { rule_id: "R4", path: "a.ts", line: 0, quote: "x", message: "m" };
  assert.equal(parseModelFindings({ response: { findings: [one] } })[0].line, null); // 0 = file level
  assert.equal(parseModelFindings({ response: JSON.stringify({ findings: [{ ...one, line: 7 }] }) })[0].line, 7);
  assert.deepEqual(parseModelFindings({ response: { findings: [] } }), []);
  const completion = { choices: [{ message: { content: JSON.stringify({ findings: [{ ...one, line: 3 }] }) } }] }; // JSON mode shape
  assert.equal(parseModelFindings(completion)[0].line, 3);
  assert.equal(parseModelFindings({ response: `Here are the findings:\n${JSON.stringify({ findings: [one] })}` }).length, 1);
  assert.throws(() => parseModelFindings({ response: "not json" }));
  assert.throws(() => parseModelFindings({ response: '{"findings": [{"quote": "x("a")"}]}' })); // unescaped quote: fail, don't guess
  assert.throws(() => parseModelFindings({ response: { nope: 1 } }));
});

test("applyExceptions marks matching findings instead of hiding them", () => {
  const ex = [{ id: 3, rule_id: "R4", path_glob: "src/legacy/**", reason: "old code" }];
  const out = applyExceptions([llm({ path: "src/legacy/a.ts" }), llm({}), llm({ rule_id: "R6", path: "src/legacy/a.ts" })], ex);
  assert.deepEqual(out.map((f) => f.suppressed_by), [3, null, null]);
});

test("chunkFiles skips lockfiles and files with no patch, packs the rest", () => {
  const { chunks, skipped } = chunkFiles([pay, { path: "package-lock.json", status: "modified", patch: "@@ -1 +1 @@\n+x" }, { path: "logo.png", status: "added" }, newFile]);
  assert.deepEqual(chunks.map((c) => c.map((f) => f.path)), [["src/pay.ts", "src/fees.ts"]]);
  assert.deepEqual(skipped, ["package-lock.json", "logo.png"]);
});

test("runReview: regex + grounded model findings, raw kept for the eval", async () => {
  const ai = {
    run: async () => ({
      response: { findings: [llm({}), llm({ quote: "this code is not in the diff" })].map(({ source, ...f }) => f) },
    }),
  };
  const files = [{ ...pay, patch: pay.patch + "\n+console.log(res);" }];
  const r = await runReview(files, DEFAULT_RULES, [], ai);
  assert.deepEqual(r.findings.map((f) => `${f.rule_id}:${f.line}:${f.source}`), ["R1:4:regex", "R4:2:llm"]);
  assert.equal(r.raw.length, 2);
  assert.deepEqual(r.dropped.map((d) => d.reason), ["quote not in an added line"]);
  assert.deepEqual(r.rulesRun, ["R1", "R2", "R3", "R4", "R5", "R6"]);
  // Only a lockfile: regex rules still ran, the model had nothing to review.
  const lockOnly = await runReview([{ path: "package-lock.json", status: "modified", patch: "@@ -1 +1 @@\n+x" }], DEFAULT_RULES, [], ai);
  assert.deepEqual([lockOnly.rulesRun, lockOnly.skipped], [["R1", "R2", "R3"], ["package-lock.json"]]);
});

test("checkException: reason required, pattern defaults to the file and must cover it", () => {
  const f = { rule_id: "R4", path: "src/payments/refund.ts" };
  assert.deepEqual(checkException(f, "  retried nightly ", ""), { rule_id: "R4", path_glob: "src/payments/refund.ts", reason: "retried nightly" });
  assert.deepEqual(checkException(f, "ok", "src/payments/**"), { rule_id: "R4", path_glob: "src/payments/**", reason: "ok" });
  assert.ok("error" in checkException(f, "   ", ""));
  assert.ok("error" in checkException(f, "x".repeat(501), ""));
  assert.ok("error" in checkException(f, "ok", "src/billing/**")); // wouldn't cover this finding
  assert.ok("error" in checkException(f, "ok", "src/**\nR1"));
});

test("chunkFiles: at most 6 model calls, the rest reported as not reviewed", () => {
  const big = (i: number): PRFile => ({ path: `src/f${i}.ts`, status: "modified", patch: "@@ -1 +1,1 @@\n+" + "x".repeat(30_000) });
  const { chunks, skipped } = chunkFiles(Array.from({ length: 8 }, (_, i) => big(i)));
  assert.equal(chunks.length, 6);
  assert.deepEqual(skipped, ["src/f6.ts", "src/f7.ts"]);
});
