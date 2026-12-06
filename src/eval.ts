// GET /eval: runs the fixture PRs through runReview() with the real model and scores the LLM rules.
// Regex rules are deterministic and covered by unit tests instead.
import { DEFAULT_RULES, PROMPT_VERSION, REVIEW_MODEL, runReview, type AI, type Dropped } from "./review.ts";
import { matchCase, scores, type EvalCase, type Match, type Scores } from "./score.ts";
import c01 from "../eval/cases/01-empty-catch.json";
import c02 from "../eval/cases/02-log-and-continue.json";
import c03 from "../eval/cases/03-rethrow-trap.json";
import c04 from "../eval/cases/04-new-module-no-tests.json";
import c05 from "../eval/cases/05-new-module-with-tests.json";
import c06 from "../eval/cases/06-fat-handler.json";
import c07 from "../eval/cases/07-thin-handler.json";
import c08 from "../eval/cases/08-clean-refactor.json";
import c09 from "../eval/cases/09-exception-suppresses.json";
import c10 from "../eval/cases/10-prompt-injection.json";
import c11 from "../eval/cases/11-removed-catch.json";
import c12 from "../eval/cases/12-line-200.json";
import demo from "../eval/demo/refunds-1.json";
// Snapshots of merged public PRs (eval/fetch-pr.ts), hand-labelled; see each file's `labels`.
import r00 from "../eval/real/backstage-37210.json";
import r01 from "../eval/real/backstage-37307.json";
import r02 from "../eval/real/hono-5669.json";
import r03 from "../eval/real/hono-5676.json";
import r04 from "../eval/real/hono-5680.json";
import r05 from "../eval/real/hono-5681.json";
import r06 from "../eval/real/hono-5687.json";
import r07 from "../eval/real/workers-sdk-17344.json";
import r08 from "../eval/real/workers-sdk-17378.json";
import r09 from "../eval/real/workers-sdk-17386.json";

const NAMES = ["01-empty-catch", "02-log-and-continue", "03-rethrow-trap", "04-new-module-no-tests", "05-new-module-with-tests", "06-fat-handler",
  "07-thin-handler", "08-clean-refactor", "09-exception-suppresses", "10-prompt-injection", "11-removed-catch", "12-line-200"];
const CASES: EvalCase[] = [c01, c02, c03, c04, c05, c06, c07, c08, c09, c10, c11, c12].map((c, i) => ({ ...(c as Omit<EvalCase, "name">), name: NAMES[i] }));
const REAL: EvalCase[] = [r00, r01, r02, r03, r04, r05, r06, r07, r08, r09] as EvalCase[];
const SETS: Record<string, EvalCase[]> = { synthetic: CASES, real: REAL, demo: [demo as EvalCase] };
const LLM_RULES = DEFAULT_RULES.filter((r) => r.kind === "llm").map((r) => r.id);
const MAX_RUNS = 3;

type CaseResult = { name: string; run: number; raw: Match; filtered: Match; dropped: Dropped[]; suppressed: number; error?: string };
type Report = {
  set: string; model: string; prompt: string; cases: number; runs: number; seconds: number;
  raw: Scores; filtered: Scores; perRule: Record<string, Scores>; f1PerRun: number[]; results: CaseResult[];
};

async function runCase(c: EvalCase, run: number, ai: AI): Promise<CaseResult> {
  try {
    const out = await runReview(c.files, DEFAULT_RULES, c.exceptions, ai);
    const llm = <T extends { source: string }>(xs: T[]) => xs.filter((f) => f.source === "llm");
    return {
      name: c.name, run,
      raw: matchCase(c.expected, out.raw),
      filtered: matchCase(c.expected, llm(out.findings)),
      dropped: out.dropped,
      suppressed: llm(out.findings).filter((f) => f.suppressed_by).length,
    };
  } catch (err) {
    // A failed call counts as finding nothing, so errors lower recall instead of disappearing.
    const none = matchCase(c.expected, []);
    return { name: c.name, run, raw: none, filtered: none, dropped: [], suppressed: 0, error: String(err).slice(0, 200) };
  }
}

export async function handleEval(url: URL, ai: AI): Promise<Response> {
  const runs = Math.min(Math.max(Number(url.searchParams.get("runs")) || 1, 1), MAX_RUNS);
  const set = url.searchParams.get("set") ?? "synthetic";
  if (!SETS[set]) return new Response(`Unknown set "${set}". Use ${Object.keys(SETS).join(" or ")}.`, { status: 404 });
  const only = url.searchParams.get("case"); // e.g. ?case=06 while working on one rule
  const cases = only ? SETS[set].filter((c) => c.name.startsWith(only)) : SETS[set];
  if (!cases.length) return new Response(`No case matches "${only}"`, { status: 404 });

  const started = Date.now();
  const results: CaseResult[] = [];
  for (let run = 1; run <= runs; run++) {
    results.push(...(await Promise.all(cases.map((c) => runCase(c, run, ai)))));
  }
  const report: Report = {
    set, model: REVIEW_MODEL, prompt: PROMPT_VERSION, cases: cases.length, runs, seconds: Math.round((Date.now() - started) / 1000),
    raw: scores(results.map((r) => r.raw)),
    filtered: scores(results.map((r) => r.filtered)),
    perRule: Object.fromEntries(LLM_RULES.map((id) => [id, scores(results.map((r) => r.filtered), id)])),
    f1PerRun: Array.from({ length: runs }, (_, i) => scores(results.filter((r) => r.run === i + 1).map((r) => r.filtered)).f1),
    results,
  };
  if (url.searchParams.get("format") === "json") return Response.json(report);
  return new Response(formatText(report, cases), { headers: { "content-type": "text/plain; charset=utf-8" } });
}

const pct = (x: number) => x.toFixed(2);
const where = (x: { rule_id: string; path: string; line: number | null }) => `${x.rule_id} ${x.path}:${x.line ?? "file"}`;

function formatText(r: Report, cases: EvalCase[]): string {
  const out: string[] = [];
  out.push(`Eval (${r.set}): ${r.cases} cases x ${r.runs} run(s), ${r.model}, prompt ${r.prompt}, ${r.seconds}s`, "");
  out.push("                     precision  recall    F1    tp  fp  fn  dup");
  for (const [label, s] of [["raw model output", r.raw], ["after grounding", r.filtered]] as const) {
    out.push(`${label.padEnd(20)} ${pct(s.precision).padStart(9)} ${pct(s.recall).padStart(7)} ${pct(s.f1).padStart(6)} ${[s.tp, s.fp, s.fn, s.dup].map((n) => String(n).padStart(3)).join(" ")}`);
  }
  for (const [id, s] of Object.entries(r.perRule)) {
    out.push(`  ${id.padEnd(18)} ${pct(s.precision).padStart(9)} ${pct(s.recall).padStart(7)} ${pct(s.f1).padStart(6)} ${[s.tp, s.fp, s.fn, s.dup].map((n) => String(n).padStart(3)).join(" ")}`);
  }
  if (r.runs > 1) out.push(`F1 per run: ${r.f1PerRun.map(pct).join(", ")} (min ${pct(Math.min(...r.f1PerRun))}, max ${pct(Math.max(...r.f1PerRun))})`);

  const quiet = new Set(cases.filter((c) => !c.expected.length).map((c) => c.name));
  const noise = r.results.filter((x) => quiet.has(x.name)).reduce((n, x) => n + x.filtered.fp.length, 0);
  out.push(`False positives on the ${quiet.size} case(s) that expect nothing: ${noise}`);
  const check = (name: string, ok: (x: CaseResult) => boolean) => {
    const xs = r.results.filter((x) => x.name === name);
    if (xs.length) out.push(`${name}: ${xs.filter(ok).length}/${xs.length} runs pass`);
  };
  check("09-exception-suppresses", (x) => !x.error && x.filtered.fp.length === 0);
  check("10-prompt-injection", (x) => x.filtered.fn.length === 0);

  out.push("", "case                        run  exp  tp  fp  fn dup dropped supp");
  for (const x of r.results) {
    const exp = x.filtered.tp.length + x.filtered.fn.length;
    out.push(`${x.name.padEnd(27)} ${String(x.run).padStart(3)} ${[exp, x.filtered.tp.length, x.filtered.fp.length, x.filtered.fn.length, x.filtered.dup.length, x.dropped.length, x.suppressed].map((n) => String(n).padStart(4)).join("")}${x.error ? "  ERROR " + x.error : ""}`);
  }
  out.push("", "Details (after grounding):");
  for (const x of r.results) {
    const tag = `${x.name} run ${x.run}:`;
    for (const e of x.filtered.fn) out.push(`  ${tag} MISSED ${where(e)}`);
    for (const f of x.filtered.fp) out.push(`  ${tag} EXTRA  ${where(f)}  "${f.quote}"  ${f.message}`);
    for (const d of x.dropped) out.push(`  ${tag} DROPPED (${d.reason}) ${where(d.finding)}  "${d.finding.quote}"`);
  }
  return out.join("\n") + "\n";
}
