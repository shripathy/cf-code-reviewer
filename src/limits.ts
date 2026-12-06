// Pure helpers for the public-deploy limits; no Workers APIs, so they're unit-tested.

// "/agents/repo-agent/<owner--repo>[/...]" → "owner/repo"; null for any other path.
export function repoFromAgentPath(pathname: string): string | null {
  const m = /^\/agents\/repo-agent\/([^/]+)/.exec(pathname);
  if (!m) return null;
  let name: string;
  try {
    name = decodeURIComponent(m[1]);
  } catch {
    return null;
  }
  const i = name.indexOf("--"); // GitHub owners can't contain "--", so the first one is the separator
  return i > 0 ? `${name.slice(0, i)}/${name.slice(i + 2)}`.toLowerCase() : null;
}

// ALLOWED_REPOS is a comma-separated list like "honojs/hono, demo/refunds". Exact, case-insensitive match.
export function repoAllowed(allowlist: string | undefined, repo: string): boolean {
  return (allowlist ?? "").split(",").some((r) => r.trim() !== "" && r.trim().toLowerCase() === repo.toLowerCase());
}

// Workers AI's free daily allocation runs out with error 4006; say so instead of showing the raw error.
export function friendlyAiError(err: unknown): string {
  const text = String(err);
  return /4006|daily free allocation|neurons/i.test(text)
    ? "The daily Workers AI budget is used up. Try again after 00:00 UTC."
    : text.replace(/^\w*Error: /, "").slice(0, 300);
}

export const utcDay = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);
