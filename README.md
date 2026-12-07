# cf-ai-pr-reviewer

An agent that reviews GitHub pull requests against a team's coding rules and remembers the exceptions the team
approves. There is one agent per repo, a Durable Object built on the Cloudflare Agents SDK, with Llama 3.3 on
Workers AI for the rules that need judgement.

Live: https://cf-ai-pr-reviewer.cf-60e.workers.dev

## Try it

1. Open the page and connect to `demo/refunds`.
2. Paste `https://github.com/demo/refunds/pull/1` and press Review. This is a built-in demo PR with one
   violation of each rule. It is served from `eval/demo/refunds-1.json`, so it works without GitHub.
3. Findings show up live. Each one is tagged `regex` or `llm`.
4. On any finding, use **Approve exception**: give a reason and a path pattern. The finding is suppressed straight
   away, and so is every later finding for that rule and path.
5. Ask the chat things like "why did R6 fire?" or "what exceptions do we have?".

### Why is my repo refused?

The public deployment only serves repos on an allowlist (`ALLOWED_REPOS` in `wrangler.jsonc`):

- `demo/refunds` (the built-in demo)
- `honojs/hono`
- `backstage/backstage`
- `cloudflare/workers-sdk`

Any other repo gets "This deployment only serves its allowed repos." Each repo gets its own agent with its own
storage, and every review costs Workers AI neurons. The allowlist caps both. It also stops a configured
`GITHUB_TOKEN` from being used to read other repos. To review your own repo, run it locally or deploy your own
copy with your repo added to `ALLOWED_REPOS` (see [Limits](#limits)).

## Run locally

```bash
npm install
```

```bash
npx wrangler dev
```

Then open http://localhost:8787. Workers AI calls go to Cloudflare even in dev, so `wrangler login` is needed.
Workers AI usage counts against your account.

```bash
npm test
```

The tests use only `node --test`, with no test packages. They cover the diff parsing, the regex rules (including
false-positive traps), grounding, exception matching, eval scoring, and checks on every eval fixture.

**Eval:** put `EVAL=1` in `.dev.vars`, run `npx wrangler dev`, then run:

```bash
curl "localhost:8787/eval?set=synthetic&runs=3"
```

`set` is `synthetic`, `real` or `demo`. `case=NN` runs one case and `format=json` returns JSON.

## How it works

```
Browser (public/index.html, plain JS over a WebSocket)
   │  /agents/repo-agent/<owner--repo>
   ▼
Worker: allowlist, rate limit → routeAgentRequest
   ▼
RepoAgent (Durable Object, one per repo)
   SQLite: rules, exceptions, reviews, findings, messages, usage
   chat, approve, review → runWorkflow
   ▼
ReviewWorkflow (AgentWorkflow)
   fetch PR (GitHub REST) → reuse review if same commit → load rules + exceptions
   → one step per diff chunk (Llama 3.3) → save; progress is pushed to the browser live
```

| File | What it does |
|---|---|
| `src/index.ts` | Worker: allowlist, connect rate limit, routing, `/eval`, `/api/repos` |
| `src/agent.ts` | `RepoAgent`: schema, chat, starting reviews, approving exceptions, daily caps |
| `src/workflow.ts` | `ReviewWorkflow`: the review as checkpointed, retried steps |
| `src/review.ts` | Pure review logic: diff parsing, regex rules, chunking, prompt, parsing, grounding, exceptions |
| `src/github.ts` | PR URL parsing and fetching |
| `src/limits.ts` | Allowlist and error helpers |
| `src/eval.ts`, `src/score.ts` | Eval route and scoring |
| `eval/` | Synthetic cases, real PR snapshots, the demo PR, and the scripts that made them |

The only runtime dependency is `agents`. There's no React, no bundler and no AI SDK.

## Design decisions

- **Regex where possible, the LLM only for judgement.** R1 (`console.log` in `src/`), R2 (hardcoded secrets) and
  R3 (TODO without a ticket) are regexes on *added* lines. They're free, instant and deterministic, and the model
  never sees them. The LLM handles R4 (swallowed errors), R5 (new behaviour without tests) and R6 (logic inside
  HTTP handlers).
- **Grounding: a finding must cite code in the diff.** The model gets the diff with line numbers printed on it, and
  each finding must quote its line. Code drops any finding whose quote isn't on an added line in that file. It also
  fixes line numbers that are off by up to 5 and removes duplicates. Dropped findings are counted in the UI. On real
  PRs, this check removed every false positive the model produced (see the eval below).
- **Exceptions are approved by a button, never by the model.** An approval is a human decision, so it's a UI action
  stored in SQLite. Exceptions are applied twice: listed in the prompt (less noise), then enforced by a code check
  after the model replies (the guarantee). The eval shows why the second step matters: the model reports approved
  findings anyway. Suppressed findings are dimmed, not hidden, so the suppression can be checked.
- **The review runs as a Workflow, not inside the agent.** A review is several slow calls that can fail. Each
  `step.do` is checkpointed and retried, so one failed chunk doesn't redo the others, and the agent stays free for
  chat. A PR that doesn't exist fails at once (`NonRetryableError`) instead of being retried.
- **The same commit isn't reviewed twice.** If the PR's head commit was already reviewed, that review is reused,
  with exceptions approved since then applied to it.
- **The review logic doesn't depend on GitHub.** `runReview(files, rules, exceptions, ai)` is called by the
  workflow and by the eval, so the eval measures the same code that runs in production.
- **Not using JSON mode.** With Workers AI `response_format`, Llama 3.3 returned an empty list for every eval case.
  The prompt asks for JSON instead, and the parser is strict.
- **Temperature 0**, which is as repeatable as Workers AI allows. It isn't fully deterministic, which is why the eval
  has `runs=3`.

## Eval

Precision and recall for the LLM rules, using prompt v2 with `@cf/meta/llama-3.3-70b-instruct-fp8-fast`
(December 2026). A finding counts as a match if the rule and file match and the line is within ±3.

| Set | What it is | Runs | Precision | Recall | Notes |
|---|---|---|---|---|---|
| synthetic | 12 hand-written cases, including traps, suppression, prompt injection, a removed line, line accuracy | 3 | 1.00 | 1.00 | One later run scored F1 0.91 (missed an R4); see the note on temperature 0 |
| real | 10 merged public PRs (hono, backstage, workers-sdk), MIT or Apache-2.0, all labelled clean | 3 | 1.00 after grounding (0.00 raw) | n/a | The model flagged an *unchanged* `catch {` 3 times; grounding dropped it every time |
| demo | The demo PR, 5 expected LLM findings | 3 | 1.00 | 0.80 | Always misses R5 on the new `loyalty.ts`, probably because the PR does change *a* test file |

Prompt history: v1 scored 0.83 on the synthetic set. v2 told the model that code without a try/catch is fine,
and to decide R5 from the list of changed files, which brought it to 1.00. Details are in `PROMPTS.md`.

**Caveats:** the synthetic cases were written by the same person who wrote the prompt, so they're directional, not
proof. The real set has no violations, so it only measures false positives. Two demo labels were added after
seeing the first run, and the fixture says so. The next step is adding real PRs where the team disagreed with the
agent.

## Limits

The URL is public and every review and chat message costs Workers AI neurons. These limits cap the spend no
matter who uses the URL.

| Layer | Limit | Where |
|---|---|---|
| Repo allowlist | `ALLOWED_REPOS`; any other repo gets 403 before an agent is created | Worker |
| Per IP, per minute | 20 connects, 3 review starts, 10 chat messages | Rate Limiting binding. Chat and reviews come over the WebSocket, so the agent checks them using the IP saved when the connection opened |
| Per repo, per day | 20 reviews, 200 chat messages (`REVIEWS_PER_DAY`, `CHATS_PER_DAY`) | Counter in the agent's SQLite, resets at 00:00 UTC |
| Per request | PR: 50 files, 6 model calls (the rest is listed as not reviewed), lockfiles and `dist/` skipped. Chat: 2,000 characters, 800 reply tokens. One running review per repo | agent and `review.ts` |
| Eval | `/eval` is off unless `EVAL=1`, which isn't set in production | Worker |

- The rate limiter counts per Cloudflare location and is approximate, so it slows down bursts but isn't an exact
  quota. The daily caps are exact, because one agent per repo means one counter.
- **Cost:** a 3-chunk review (about 36k tokens in, 3k out) is about 1.6k neurons. The free 10k neurons a day is
  about 6 reviews. A synthetic eval run costs a few hundred neurons. Worst case per day is
  4 repos × 20 reviews × 1.6k, about 130k neurons. Lower the caps in `wrangler.jsonc` if that's too much.
- When Workers AI runs out of daily budget, the user sees "try again after 00:00 UTC" instead of an error dump.

## Deploy

```bash
npx wrangler deploy
```

Recommended: give the Worker a GitHub token, so it isn't limited to GitHub's 60 unauthenticated requests per hour
(shared across Cloudflare's egress IPs). Use a fine-grained token with **public repositories, read-only** access:

```bash
npx wrangler secret put GITHUB_TOKEN
```

The allowlist also stops the token from being used on other repos.

## Not done (yet)

- **Auth.** Anyone with the URL can use it, within the limits above. Next step: Cloudflare Access in front of
  the Worker, then identify users rather than IPs. IPs can be rotated, and many people share one behind NAT.
- **Editing rules and removing exceptions.** Rules are the 6 defaults. An approved exception can't be removed or
  set to expire from the UI.
- **Posting back to GitHub.** No webhook, GitHub App or PR comments. Reviews start from a pasted URL.
- **Recall on real code.** The real set only measures false positives. The demo shows one consistent R5 miss.
- **Big PRs.** Only the first 50 files and 6 chunks are reviewed. A Workflow step's output is capped at 1 MiB,
  which a huge PR could reach.
- **The eval runs all cases in parallel.** That's fine for 12 cases, but it needs a concurrency limit before the
  sets grow.
- **R2 is a basic regex**, not a secret scanner. GitHub secret scanning is the real control.

## How this was built

With Claude Code. Every prompt, word for word, with what came of it, is in [`PROMPTS.md`](PROMPTS.md). The
original design, including the reasons for what was left out, is in [`PLAN.md`](PLAN.md).
