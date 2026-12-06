import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { addedLines, type Finding } from "./review.ts";
import { matchCase, scores, type EvalCase } from "./score.ts";

const f = (rule_id: string, line: number | null, extra: Partial<Finding> = {}): Finding =>
  ({ rule_id, path: "a.ts", line, quote: "", message: "", source: "llm", ...extra });

test("matchCase: tolerance, duplicates, misses, suppressed findings", () => {
  const expected = [{ rule_id: "R4", path: "a.ts", line: 10 }, { rule_id: "R6", path: "a.ts", line: 30 }];
  const m = matchCase(expected, [f("R4", 12), f("R4", 9), f("R4", 50), { ...f("R6", 30), suppressed_by: 1 }]);
  assert.equal(m.tp.length, 1); // R4@12 is within ±3
  assert.equal(m.dup.length, 1); // R4@9: same issue again
  assert.equal(m.fp.length, 1); // R4@50
  assert.deepEqual(m.fn.map((e) => e.rule_id), ["R6"]); // suppressed findings don't count
});

test("matchCase: file-level expected matches any line", () => {
  assert.equal(matchCase([{ rule_id: "R5", path: "a.ts", line: null }], [f("R5", 4)]).tp.length, 1);
});

test("scores: overall and per rule", () => {
  const m = matchCase([{ rule_id: "R4", path: "a.ts", line: 10 }, { rule_id: "R5", path: "a.ts", line: null }], [f("R4", 10), f("R6", 1)]);
  assert.deepEqual(
    [scores([m]).precision, scores([m]).recall, scores([m], "R4").f1, scores([m], "R5").recall],
    [0.5, 0.5, 1, 0],
  );
  assert.equal(scores([matchCase([], [])]).f1, 1); // nothing expected, nothing found
});

// Guards the fixtures themselves: a wrong expected line would make the eval blame the model.
for (const [dir, count] of [["cases", 12], ["real", 10], ["demo", 1]] as const) {
  test(`every eval/${dir} case cites real added lines and added files`, () => {
    const url = new URL(`../eval/${dir}/`, import.meta.url);
    const names = readdirSync(url).filter((n) => n.endsWith(".json"));
    assert.equal(names.length, count);
    for (const name of names) {
      const c: EvalCase & { source?: string; license?: string } = JSON.parse(readFileSync(new URL(name, url), "utf8"));
      if (dir === "real") assert.ok(c.source && c.license, `${name}: real cases need source and license`);
      for (const e of c.expected) {
        const file = c.files.find((x) => x.path === e.path);
        assert.ok(file, `${name}: ${e.path} not in files`);
        if (e.line === null) assert.equal(file.status, "added", `${name}: file-level finding on a non-added file`);
        else assert.ok(addedLines(file.patch).some((l) => l.line === e.line), `${name}: line ${e.line} isn't added`);
      }
    }
  });
}
