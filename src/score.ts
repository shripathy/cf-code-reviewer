// Eval scoring. Pure, so it's unit-tested with node --test like review.ts.
import type { Exception, Finding, PRFile } from "./review.ts";

export type Expected = { rule_id: string; path: string; line: number | null }; // line null = file-level (R5)
export type EvalCase = { name: string; note: string; files: PRFile[]; exceptions: Exception[]; expected: Expected[] };
export type Match = { tp: Expected[]; fn: Expected[]; fp: Finding[]; dup: Finding[] };

const LINE_TOLERANCE = 3; // the model's line numbers drift a little; ±3 still points at the same few lines

const same = (e: Expected, f: Finding) =>
  e.rule_id === f.rule_id && e.path === f.path && (e.line === null || (f.line !== null && Math.abs(e.line - f.line) <= LINE_TOLERANCE));

// One-to-one matching of active (unsuppressed) findings to expected ones. A second finding for an issue
// that's already matched (e.g. R6 cited on two lines of the same handler) is a `dup`: noise, but not a
// false claim, so it's reported separately and kept out of precision.
export function matchCase(expected: Expected[], findings: (Finding & { suppressed_by?: number | null })[]): Match {
  const used = new Set<number>();
  const m: Match = { tp: [], fn: [], fp: [], dup: [] };
  for (const f of findings.filter((f) => !f.suppressed_by)) {
    const i = expected.findIndex((e, i) => !used.has(i) && same(e, f));
    if (i >= 0) {
      used.add(i);
      m.tp.push(expected[i]);
    } else if (expected.some((e) => same(e, f))) m.dup.push(f);
    else m.fp.push(f);
  }
  m.fn = expected.filter((_, i) => !used.has(i));
  return m;
}

export type Scores = { tp: number; fp: number; fn: number; dup: number; precision: number; recall: number; f1: number };

// No findings at all = precision 1 (nothing false was claimed); no expected = recall 1.
export function scores(matches: Match[], ruleId?: string): Scores {
  const keep = <T extends { rule_id: string }>(xs: T[]) => (ruleId ? xs.filter((x) => x.rule_id === ruleId) : xs);
  const tp = matches.reduce((n, m) => n + keep(m.tp).length, 0);
  const fp = matches.reduce((n, m) => n + keep(m.fp).length, 0);
  const fn = matches.reduce((n, m) => n + keep(m.fn).length, 0);
  const dup = matches.reduce((n, m) => n + keep(m.dup).length, 0);
  const precision = tp + fp ? tp / (tp + fp) : 1;
  const recall = tp + fn ? tp / (tp + fn) : 1;
  const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
  return { tp, fp, fn, dup, precision, recall, f1 };
}
