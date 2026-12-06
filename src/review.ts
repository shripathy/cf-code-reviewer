// Pure review logic, no Workers APIs, so it runs under `node --test` and in the eval.

export type Rule = {
  id: string;
  kind: "regex" | "llm";
  text: string;
  pattern: string | null; // regex rules only
  path_glob: string | null; // null = all files
};

// One changed file as GitHub's "list pull request files" API returns it.
// `patch` is missing for binary files and very large diffs.
export type PRFile = { path: string; status: string; patch?: string };

export type Finding = {
  rule_id: string;
  path: string;
  line: number | null;
  quote: string;
  message: string;
  source: "regex" | "llm";
};

// Seeded once per repo. R2's (?i:...) group makes only the keyword part case-insensitive,
// so R3 can stay case-sensitive and not fire on the ordinary word "todo".
export const DEFAULT_RULES: Rule[] = [
  { id: "R1", kind: "regex", text: "No console.log in src/", pattern: String.raw`\bconsole\.log\(`, path_glob: "src/**" },
  {
    id: "R2",
    kind: "regex",
    text: "No hardcoded secrets",
    pattern: String.raw`AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?i:api[_-]?key|secret|token|password)["']?\s*[:=]\s*["'][^"'\s]{12,}["']`,
    path_glob: null,
  },
  { id: "R3", kind: "regex", text: "TODOs must reference a ticket, e.g. TODO(ABC-123)", pattern: String.raw`\bTODO\b(?!\s*\([A-Z]+-\d+\))`, path_glob: null },
  { id: "R4", kind: "llm", text: "Errors are not swallowed: no empty catch, no catch that only logs and carries on after a failure that matters", pattern: null, path_glob: null },
  { id: "R5", kind: "llm", text: "New behaviour comes with tests", pattern: null, path_glob: null },
  { id: "R6", kind: "llm", text: "HTTP handlers stay thin: no DB queries or business logic inline", pattern: null, path_glob: null },
];

const MAX_QUOTE = 200;

// Added lines of one file's unified-diff patch, with their line numbers in the new file.
// Removed lines don't exist in the new file, so they can never be cited.
export function addedLines(patch: string | undefined): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = [];
  let next = 0; // new-file line number of the next context/added line; 0 = not inside a hunk yet
  for (const raw of (patch ?? "").split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      next = Number(hunk[1]);
      continue;
    }
    if (!next) continue;
    // GitHub's per-file patch has no ---/+++ file headers, so the first character alone decides.
    if (raw[0] === "+") out.push({ line: next++, text: raw.slice(1) });
    else if (raw[0] === " ") next++;
    // "-" lines and "\ No newline at end of file" don't move the new-file counter.
  }
  return out;
}

// Minimal glob: ** crosses directories, * and ? stay within one path segment.
export function globMatch(glob: string, path: string): boolean {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") {
        i++;
        re += "(?:.*/)?"; // "**/" also matches zero directories
      } else re += ".*";
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`).test(path);
}

// Deterministic pass: every regex rule against every added line. No LLM, no cost.
// An invalid stored pattern throws here on purpose: patterns are validated when saved,
// so a bad one is a bug to surface, not something to skip quietly.
export function runRegexRules(files: PRFile[], rules: Rule[]): Finding[] {
  const compiled = rules
    .filter((r) => r.kind === "regex" && r.pattern)
    .map((r) => ({ rule: r, re: new RegExp(r.pattern!) }));
  const findings: Finding[] = [];
  for (const file of files) {
    const lines = addedLines(file.patch);
    for (const { rule, re } of compiled) {
      if (rule.path_glob && !globMatch(rule.path_glob, file.path)) continue;
      for (const { line, text } of lines) {
        if (re.test(text)) {
          findings.push({ rule_id: rule.id, path: file.path, line, quote: text.trim().slice(0, MAX_QUOTE), message: rule.text, source: "regex" });
        }
      }
    }
  }
  return findings;
}
