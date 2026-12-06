import { NonRetryableError } from "cloudflare:workflows";
import { AgentWorkflow } from "agents/workflows";
import type { AgentWorkflowEvent, AgentWorkflowStep } from "agents/workflows";
import type { RepoAgent } from "./agent";
import { fetchPR, type PRRef } from "./github";
import { runReview, type PRFile } from "./review";
import demoPR from "../eval/demo/refunds-1.json";

const DEMO_PR = "demo/refunds#1";

export type ReviewParams = PRRef & { reviewId: number };
export type ReviewProgress = { reviewId: number; text: string };

// One durable step per slow, failure-prone call: a crash or retry resumes after the last finished step,
// so finished GitHub and model calls aren't paid for twice. The regex pass is pure and runs between steps.
export class ReviewWorkflow extends AgentWorkflow<RepoAgent, ReviewParams, ReviewProgress> {
  async run(event: AgentWorkflowEvent<ReviewParams>, step: AgentWorkflowStep) {
    const { reviewId, ...ref } = event.payload;
    const token = (this.env as { GITHUB_TOKEN?: string }).GITHUB_TOKEN;

    const pr = await step.do("fetch PR", async () => {
      // The built-in demo: a bundled PR with known violations, so findings can be seen without publishing a repo.
      // Makes no outside calls; costs the same model calls as any review and counts against the same caps.
      if (`${ref.owner}/${ref.repo}#${ref.number}`.toLowerCase() === DEMO_PR) {
        return { title: demoPR.note, headSha: "1efb7ce0demo", files: demoPR.files as PRFile[], truncated: false };
      }
      try {
        return await fetchPR(ref, token);
      } catch (err) {
        // A missing or private PR won't appear on retry; rate limits and 5xx might clear, so those retry.
        if (String(err).includes("not found")) throw new NonRetryableError(String((err as Error).message));
        throw err;
      }
    });
    const reused = await step.do("reuse review of the same commit", () =>
      this.agent.reuseEarlierReview(reviewId, ref.number, pr.title, pr.headSha),
    );
    if (reused) return;

    await this.reportProgress({ reviewId, text: `Fetched ${pr.files.length} files.` });
    const { rules, exceptions } = await step.do("load rules and exceptions", async () => {
      const c = await this.agent.reviewContext(); // RPC results are disposable stubs; a step must return plain data
      return { rules: c.rules, exceptions: c.exceptions };
    });
    const result = await runReview(pr.files, rules, exceptions, this.env.AI, async (i, n, review) => {
      await this.reportProgress({ reviewId, text: `Model reviewing part ${i + 1} of ${n}...` });
      // Few retries: at temperature 0 a reply that didn't parse often fails the same way again.
      return step.do(`review part ${i + 1} of ${n}`, { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "2 minutes" }, review);
    });

    await step.do("save", () =>
      this.agent.saveReview(reviewId, {
        findings: result.findings, dropped: result.dropped.length, skipped: result.skipped, truncated: pr.truncated,
        files: pr.files.length, rulesRun: result.rulesRun,
      }),
    );
  }
}
