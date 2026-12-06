// Snapshot public PRs as eval cases: GITHUB_TOKEN=$(gh auth token) node eval/fetch-pr.ts <license> <pr-url>...
// Writes eval/real/<repo>-<n>.json with empty `expected`; labels are added by hand afterwards.
// Uses the Worker's own fetchPR(), so the fixture is exactly what a live review would see.
import { existsSync, writeFileSync } from "node:fs";
import { fetchPR, parsePrUrl } from "../src/github.ts";

const [license, ...urls] = process.argv.slice(2);
if (!license || !urls.length) throw new Error("usage: node eval/fetch-pr.ts <license> <pr-url>...");
for (const url of urls) {
  const ref = parsePrUrl(url);
  if (!ref) throw new Error(`not a PR link: ${url}`);
  const name = `${ref.repo}-${ref.number}`;
  const out = new URL(`real/${name}.json`, import.meta.url);
  if (existsSync(out)) { console.log(`${name}: exists, skipped (labels are hand-written; delete the file to re-fetch)`); continue; }
  const pr = await fetchPR(ref, process.env.GITHUB_TOKEN);
  const fixture = { name, note: pr.title, source: url, commit: pr.headSha, license, files: pr.files, exceptions: [], expected: [] };
  writeFileSync(out, JSON.stringify(fixture, null, 2) + "\n");
  console.log(`${name}: ${pr.files.length} files`);
}
