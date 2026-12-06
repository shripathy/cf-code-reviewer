// GitHub REST, no Workers APIs: used by the review workflow and by eval/fetch-pr.ts.
import type { PRFile } from "./review.ts";

export type PRRef = { owner: string; repo: string; number: number };
export type PR = { title: string; headSha: string; files: PRFile[]; truncated: boolean };

// Only https://github.com/<owner>/<repo>/pull/<n>, optionally followed by /files, ?query or #anchor.
export function parsePrUrl(url: string): PRRef | null {
  const m = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d{1,7})(?:[/?#].*)?$/.exec(url.trim());
  if (!m || m[2] === "." || m[2] === "..") return null; // ".." would walk up the API path
  return { owner: m[1], repo: m[2], number: Number(m[3]) };
}

// Size cap for the public deploy: only the first 50 files are fetched and reviewed; the review says so.
export const MAX_FILES = 50;

async function gh(path: string, token?: string) {
  const res = await fetch(`https://api.github.com${path}`, {
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": "cf-ai-pr-reviewer",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
  if (res.status === 404) throw new Error("PR not found (or the repo is private)");
  if (res.status === 403 || res.status === 429) throw new Error(`GitHub rate limit hit (${res.status}); set GITHUB_TOKEN to raise it`);
  if (!res.ok) throw new Error(`GitHub API ${res.status} for ${path}`);
  return res.json() as Promise<any>;
}

export async function fetchPR({ owner, repo, number }: PRRef, token?: string): Promise<PR> {
  const base = `/repos/${owner}/${repo}/pulls/${number}`;
  const [pr, files] = await Promise.all([gh(base, token), gh(`${base}/files?per_page=${MAX_FILES}`, token)]);
  return {
    title: String(pr.title),
    headSha: String(pr.head.sha),
    // GitHub omits `patch` for binaries and very large diffs; chunkFiles() reports those as not reviewed.
    files: files.map((f: any) => ({ path: f.filename, status: f.status, ...(f.patch ? { patch: f.patch } : {}) })),
    truncated: pr.changed_files > files.length,
  };
}
