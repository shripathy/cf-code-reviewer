# Prompts

Prompts used to build this project with Claude Code (Claude Opus 5.5), in order and word for word.
Each one has a note on what came out of it.

## 1. Plan

> I'm building a take-home for cloudflare (EM role, dev productivity team). needs LLM + workflow + chat + memory. The idea is agent that reviews github PRs against team coding rules and remembers exceptions we approve. one agent per repo with durable objects, llama 3.3 on workers AI. use the latest agents sdk, check the cloudflare docs (developers.cloudflare.com/agents), your knowledge is probably outdated. no react, no extra deps. plan first, no code yet. I also need to submit the prompt history. So, explain accordingly!

Outcome: PLAN.md. The docs check changed the design: the base `Agent` class instead of `AIChatAgent`
(which needs the `ai` package and React), `AgentWorkflow` for reviews, and diff chunking because
Llama 3.3 has a 24k-token context window. Exceptions are approved with a button rather than an LLM tool call.

## 2. Expected outcome

> What do you think the outcome looks like?

Outcome: a description of the UI, the demo script, and where it will be weak (Llama's quality on vague
rules, latency on large PRs).

## 3. Regex rules + eval

> Cool. That's pretty much what am looking for.
>
> Two things -
> console.log, secrets, todos dont need an LLM, regex them. LLM only for the judgment ones and how do i know its accurate? add a small eval, like 10 PRs with known issues and a score

Outcome: rules split into regex (R1–R3) and LLM (R4–R6). An eval of fixture PRs scored with
precision, recall and F1, using the same `runReview()` code path as real reviews.

## 4. Grounding + rate limits

> Cool now how do we stop it inventing findings? make it cite the line and drop anything that isn't actually in the diff alsooo I am planning to deploy this in workers.dev so need to have some type of rate limit and mention that in readme

Outcome: the diff is sent with line numbers, findings must quote the line, and code drops any quote
not on an added line. The eval scores raw and filtered output. Limits in four layers: repo allowlist,
per-IP burst limit (Rate Limiting binding), daily caps per repo in the agent's SQLite, and size caps.

## 5. Step 1

> ok go with step 1. git init first and commit after each step so the history is clean. stop after step 1 and tell me how to run it

Outcome: scaffold. Worker + `RepoAgent` that echoes over a WebSocket + a plain HTML page.

## 6. Step 2

> ok go with step 2, commit and stop after. ill run wrangler login now

Outcome: chat with Llama 3.3. The agent's SQLite holds the rules (seeded R1–R6, tagged regex or llm)
and the chat history. Replies stream over the WebSocket. A small SSE parser handles both stream formats
the docs list for the model, with `node --test` tests. Only complete replies are stored, so a failed one
isn't fed back to the model. The live model call needed a workers.dev subdomain on the account first.

## 7. Subdomain registered

> cf-60e.workers.dev - This is the subdomain!

Outcome: live check against Workers AI passed with no code changes. Llama 3.3 streamed its reply
(first piece after ~0.8s, ~1.6s total), answered from the rules in its prompt, and used the chat history
for a follow-up question.

## 8. Step 3

> Yes, step 3

Outcome: `src/review.ts` holds the deterministic half of a review. It maps diff lines to new-file line
numbers (only added lines can be cited), has a small glob matcher, and runs the regex rules R1–R3.
Tests were written first and include traps: removed or untouched `console.log`, `TODO(ABC-123)`, the
ordinary word "todo", short or env-based tokens. R2 uses an inline `(?i:...)` group so only the keyword is
case-insensitive. I checked that inside workerd, not just Node. The rule list moved here so the agent
and the tests share one copy.

## 9. Step 4

> Yes, step 4

Outcome: the LLM half of a review and the eval, built together so the first prompt was scored before any tuning.
`review.ts` sends the diff with new-file line numbers printed, asks for JSON findings that quote the line, and
drops any finding whose quote isn't on an added line (fixing line numbers that are off by up to 5). Approved
exceptions are applied in code. `/eval` (only with `EVAL=1`) runs 12 fixture PRs through the same `runReview()`
and scores raw and filtered output.

What the measurements changed:
- **JSON mode was dropped.** With `response_format` set, Llama 3.3 returned `{"findings":[]}` for every case,
  including ones it gets right without it. The prompt asks for JSON instead, parsed strictly; a reply that
  won't parse fails the chunk rather than being guessed at.
- **Case 09 shows why exceptions are also checked in code:** in every run the model reported the finding the
  prompt told it was approved, and the code check suppressed it.

| Prompt | Change | Precision | Recall | F1 (3 runs) |
|---|---|---|---|---|
| v1 | baseline | 0.83 | 0.83 | 0.83, 0.83, 0.83 |
| v2 | R4 text says code without try/catch is fine (fixed a false R4 on a *removed* catch); whole-file rules are decided from the changed-files list (R5 went from 0/3 to 3/3) | 1.00 | 1.00 | 1.00, 1.00, 1.00 |

Grounding dropped nothing in these runs (raw = filtered). An early probe did produce R6 findings on
unchanged context lines, which it would drop; the unit tests cover each drop rule. 1.00 on 12 cases I wrote
and then tuned against means the cases are now too easy, not that the reviewer is perfect.

## 10. Step 5 + real PRs

> Let's do step 5. Also fetch me some PRs from some public repos to do the evaluation.

Outcome, step 5: pasting a PR link in the UI starts a `ReviewWorkflow`. It fetches the PR from GitHub, reuses an
earlier review if the commit is the same, runs one durable step per model chunk, and saves through RPC to the
agent, which pushes progress and the result to the browser. `runReview()` got an optional per-chunk runner so the
workflow and the eval still share one code path. Checked live: review of honojs/hono#5676 in 1.6s, the same PR
again reused in 0.1s, wrong-repo and non-PR links rejected, a missing PR failing in 0.4s (it first took 32s
because the workflow retried a 404; now not retried).

Outcome, real PRs: `eval/fetch-pr.ts` snapshots PRs with the Worker's own `fetchPR()`. 10 small merged PRs from
honojs/hono (MIT), backstage/backstage and cloudflare/workers-sdk (Apache-2.0), each with source URL, commit and
license. I labelled them from the diffs before running the model, using the rule definitions only; the
reasoning, including gray areas, is in each file's `labels`. All 10 came out clean: well-maintained repos rarely
merge these problems, so this set measures false positives, not recall.

| Set | Prompt | Raw precision | Filtered precision | False positives kept | Notes |
|---|---|---|---|---|---|
| real (10 PRs, 3 runs) | v2 | 0.00 (3 FP) | 1.00 (0 FP) | 0 | All 3 raw FPs: R4 on an *unchanged* `catch {` in workers-sdk#17386, dropped by grounding every run |
| synthetic (12) | v2 | 1.00 | 1.00 | 0 | unchanged after the workflow refactor |

This is the first eval where grounding changed the score: on real code the model cited a context line, which
the filter is built to reject. Recall on real code is still unmeasured; it needs PRs where a reviewer
actually caught one of these problems.

## 11. Show what was checked + a demo PR

> Cool some changes.. 0 findings should say what was checked: N files, which rules ran, what was skipped. and i've never seen a finding in the UI, make a demo PR with violations so we can test that

Outcome: each review now stores how many files it checked and which rules ran (regex rules always; model rules
only if some file was sent to the model). The UI and the chat prompt state it, so "No findings" reads as
"No findings. Checked 2 changed file(s): R1, R2, R3 by regex; R4, R5, R6 by the model." Older local databases
get the new columns on start instead of having to be wiped.

For the demo I built a small repo whose PR adds a refunds endpoint breaking each rule once, plus a clean change
with a test. Asked whether to publish it on GitHub; the answer was no, so it's a fixture instead
(`eval/demo/refunds-1.json`, same patch format GitHub returns). With `EVAL=1` (dev only), reviewing
`https://github.com/demo/refunds/pull/1` from the `demo/refunds` agent serves that fixture instead of calling
GitHub. It's also `/eval?set=demo`.

| Set | Prompt | Precision | Recall | Notes |
|---|---|---|---|---|
| demo (3 runs) | v2 | 1.00 | 0.80 | misses R5 on the new `loyalty.ts` every run; likely because the PR changes *a* test file |

The first run scored 0.50 / 0.67. Both "false positives" were real violations my labels missed (a second inline
query in the handler, and the new handler itself having no test), so I added them to the labels and said so in
the fixture. That's a correction after seeing output, which is how eval bias creeps in, so it's recorded.

## 12. Step 6

> Okay let's do step 6!

Outcome: the memory. Each active finding has an "Approve exception" button that asks for a reason (required) and a
path pattern (defaults to the finding's file). The server checks the pattern actually matches that file, so a
typo can't save an exception that covers nothing. Exceptions live in the agent's SQLite and are only written by
this button, never by the model. They're used in three places:
- the review prompt lists them;
- the code check after the model marks matching findings `suppressed_by` (eval case 09 shows this is the one
  that matters: the model reports approved findings anyway);
- the chat prompt lists them, so "what exceptions do we have?" works.

An approval applies to the review it came from straight away, and a reused review (same commit) re-applies
exceptions approved since. Checked in the browser on the demo PR: a pattern that doesn't match is rejected with
the error shown in the form; approving R4 for `src/routes/**` suppresses it at once; reviewing again keeps it
suppressed; chat explains both.

One synthetic eval run in this step missed an R4 (F1 0.91); the next 3 runs were all 1.00. Temperature 0 on
Workers AI isn't fully deterministic, so single runs can mislead; that's what `?runs=3` is for.

## 13. Step 7: limits

> tested let's jump to 7 and 8 and finish it!

Outcome: the limits that matter for a public URL, in the order a request meets them:
- **Allowlist** (`ALLOWED_REPOS`): `/agents/*` for any other repo gets 403 before an agent is created, so nobody
  can make us store or review arbitrary repos. The page offers the allowed repos as suggestions.
- **Per-IP rate limits** (Workers Rate Limiting binding): 20 connects, 3 reviews and 10 chats per minute. The agent
  saves the caller's IP on the connection, because messages arrive over the WebSocket, not as requests.
- **Daily caps per repo** (`REVIEWS_PER_DAY` 20, `CHATS_PER_DAY` 200), counted in the agent's SQLite. These
  protect the Workers AI free budget against many IPs. If the budget runs out anyway (error 4006), the user sees
  "try again after 00:00 UTC" instead of a stack trace.
- Existing limits kept: 50 files per PR, 6 model calls per review, one running review per repo.

Checked locally with caps set to 1: the second chat and review get the cap message; a repo not on the list gets
403; 25 quick requests get 20 through, then 429. The rate limiter counts are approximate and per location, so
it's a brake, not an exact quota; the daily caps are the exact one.

## 14. Step 8: README and deploy

(Same prompt as 13.)

Outcome: `README.md` covers how to try it (the built-in demo PR), run it, the design decisions, eval results for
all three sets with their caveats, the limits with a cost estimate, deploying (with a read-only `GITHUB_TOKEN`
the owner adds themselves), and what's not done.

## 15. Deploy

> step 7 looks good you can deploy. also mention the allowlist in the README so reviewers know why their repo is refused.

Outcome: the README now has a "Why is my repo refused?" section listing the allowed repos, the reason for the
allowlist (storage, AI cost, token scope) and how to run your own copy. Deployed to
https://cf-ai-pr-reviewer.cf-60e.workers.dev. Smoke test on the live URL: the page and `/api/repos` load, a repo
off the list gets 403, `/eval` is 404, and the demo PR review finishes in about 10 s with 3 regex and 4 LLM
findings, the same results as locally. No `GITHUB_TOKEN` is set; the owner adds a read-only one themselves.
