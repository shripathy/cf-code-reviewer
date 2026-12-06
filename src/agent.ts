import { Agent, type Connection, type ConnectionContext, type WSMessage } from "agents";
import { parsePrUrl } from "./github";
import { applyExceptions, checkException, DEFAULT_RULES, globMatch, type Exception, type Finding, type Rule } from "./review";
import { friendlyAiError, utcDay } from "./limits";
import { textDeltas } from "./sse";
import type { ReviewProgress } from "./workflow";

const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const HISTORY_FOR_MODEL = 20; // ~10k tokens worst case at MAX_CHAT_CHARS, inside the 24k window
const HISTORY_FOR_CLIENT = 50;
const MAX_CHAT_CHARS = 2000;
const MAX_REPLY_TOKENS = 800;
const STALE_REVIEW_MS = 15 * 60_000; // a "running" review older than this no longer blocks a new one
const FINDINGS_IN_CHAT = 30;

type Message = { role: "user" | "assistant"; content: string };
type StoredFinding = Finding & { suppressed_by: number | null };
type Review = {
  id: number; pr_number: number; title: string | null; head_sha: string | null; status: "running" | "done" | "failed";
  error: string | null; dropped: number; skipped: string; truncated: number; files: number; rules_run: string; reused_from: number | null; created_at: number;
};

// One instance per repo; this.name is "owner--repo" (GitHub owners can't contain "--", so the first one is the separator).
export class RepoAgent extends Agent<Env> {
  private busy = false; // in memory on purpose: a reply in flight doesn't survive eviction anyway

  onStart() {
    this.sql`CREATE TABLE IF NOT EXISTS rules (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, text TEXT NOT NULL, pattern TEXT, path_glob TEXT)`;
    this.sql`CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, role TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL)`;
    this.sql`CREATE TABLE IF NOT EXISTS reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT, pr_number INTEGER NOT NULL, title TEXT, head_sha TEXT,
      status TEXT NOT NULL, error TEXT, dropped INTEGER NOT NULL DEFAULT 0, skipped TEXT NOT NULL DEFAULT '[]',
      truncated INTEGER NOT NULL DEFAULT 0, reused_from INTEGER, workflow_id TEXT, created_at INTEGER NOT NULL,
      files INTEGER NOT NULL DEFAULT 0, rules_run TEXT NOT NULL DEFAULT '[]')`;
    // Added after the table first existed: databases created before then get the columns here.
    const cols = this.sql<{ name: string }>`PRAGMA table_info(reviews)`.map((c) => c.name);
    if (!cols.includes("files")) this.sql`ALTER TABLE reviews ADD COLUMN files INTEGER NOT NULL DEFAULT 0`;
    if (!cols.includes("rules_run")) this.sql`ALTER TABLE reviews ADD COLUMN rules_run TEXT NOT NULL DEFAULT '[]'`;
    this.sql`CREATE TABLE IF NOT EXISTS findings (
      id INTEGER PRIMARY KEY AUTOINCREMENT, review_id INTEGER NOT NULL, rule_id TEXT NOT NULL, path TEXT NOT NULL,
      line INTEGER, quote TEXT NOT NULL, message TEXT NOT NULL, source TEXT NOT NULL, suppressed_by INTEGER)`;
    // The memory: approved exceptions. Only written by the approve button, never by the model.
    this.sql`CREATE TABLE IF NOT EXISTS exceptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, rule_id TEXT NOT NULL, path_glob TEXT NOT NULL, reason TEXT NOT NULL,
      finding_id INTEGER, approved_at INTEGER NOT NULL)`;
    // Daily caps per repo. One agent per repo makes this an exact counter, unlike the per-location rate limiter.
    this.sql`CREATE TABLE IF NOT EXISTS usage (day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, kind))`;

    const [{ n }] = this.sql<{ n: number }>`SELECT COUNT(*) AS n FROM rules`;
    if (n === 0) {
      for (const r of DEFAULT_RULES) {
        this.sql`INSERT INTO rules (id, kind, text, pattern, path_glob) VALUES (${r.id}, ${r.kind}, ${r.text}, ${r.pattern}, ${r.path_glob})`;
      }
    }
  }

  get repo() {
    return this.name.replace("--", "/");
  }

  onConnect(connection: Connection, ctx: ConnectionContext) {
    // Messages arrive over the socket, not through the Worker's fetch, so the IP for rate limits is kept here.
    connection.setState({ ip: ctx.request.headers.get("cf-connecting-ip") ?? "unknown" });
    const messages = this.sql<Message>`SELECT role, content FROM
      (SELECT id, role, content FROM messages ORDER BY id DESC LIMIT ${HISTORY_FOR_CLIENT}) ORDER BY id`;
    const [latest] = this.sql<{ id: number }>`SELECT id FROM reviews ORDER BY id DESC LIMIT 1`;
    connection.send(JSON.stringify({
      type: "init", repo: this.repo, rules: this.rules(), exceptions: this.exceptions(), messages, busy: this.busy,
      review: latest ? this.reviewPayload(latest.id) : null,
    }));
  }

  async onMessage(connection: Connection, message: WSMessage) {
    let data: { type?: string; text?: unknown; url?: unknown; findingId?: unknown; reason?: unknown; pathGlob?: unknown };
    try {
      data = JSON.parse(String(message));
    } catch {
      return this.sendError(connection, "Messages must be JSON.");
    }
    if (data.type === "chat") return this.chat(connection, String(data.text ?? ""));
    if (data.type === "review") return this.startReview(connection, String(data.url ?? ""));
    if (data.type === "approve") return this.approve(connection, data.findingId, data.reason, data.pathGlob);
    this.sendError(connection, `Unknown message type: ${data.type}`);
  }

  private async chat(connection: Connection, raw: string) {
    const text = raw.trim();
    if (!text) return this.sendError(connection, "Empty message.");
    if (text.length > MAX_CHAT_CHARS) return this.sendError(connection, `Messages are limited to ${MAX_CHAT_CHARS} characters.`);
    if (this.busy) return this.sendError(connection, "Still answering the previous message, try again in a moment.");

    this.busy = true;
    try {
      if (!(await this.withinLimits(connection, "chat"))) return;
      this.sql`INSERT INTO messages (role, content, created_at) VALUES ('user', ${text}, ${Date.now()})`;
      this.broadcast(JSON.stringify({ type: "message", role: "user", content: text }));

      const history = this.sql<Message>`SELECT role, content FROM
        (SELECT id, role, content FROM messages ORDER BY id DESC LIMIT ${HISTORY_FOR_MODEL}) ORDER BY id`;
      const stream = (await this.env.AI.run(MODEL, {
        messages: [{ role: "system", content: this.systemPrompt() }, ...history],
        max_tokens: MAX_REPLY_TOKENS,
        stream: true,
      })) as ReadableStream<Uint8Array>;

      let reply = "";
      for await (const delta of textDeltas(stream)) {
        reply += delta;
        this.broadcast(JSON.stringify({ type: "delta", text: delta }));
      }
      // Only complete replies are stored; a failed one isn't fed back to the model as context.
      this.sql`INSERT INTO messages (role, content, created_at) VALUES ('assistant', ${reply}, ${Date.now()})`;
      this.broadcast(JSON.stringify({ type: "done" }));
    } catch (err) {
      console.error("chat failed", err);
      this.broadcast(JSON.stringify({ type: "error", text: `The model call failed: ${friendlyAiError(err)}` }));
    } finally {
      this.busy = false;
    }
  }

  // ---------- reviews ----------

  private async startReview(connection: Connection, url: string) {
    const ref = parsePrUrl(url);
    if (!ref) return this.sendError(connection, "Paste a pull request link like https://github.com/owner/repo/pull/123.", "review");
    const prRepo = `${ref.owner}/${ref.repo}`.toLowerCase();
    if (prRepo !== this.repo) return this.sendError(connection, `This agent reviews ${this.repo}; that PR is in ${prRepo}.`, "review");
    const [running] = this.sql<{ id: number }>`SELECT id FROM reviews WHERE status = 'running' AND created_at > ${Date.now() - STALE_REVIEW_MS}`;
    if (running) return this.sendError(connection, `Review #${running.id} is still running.`, "review");
    if (!(await this.withinLimits(connection, "review"))) return;

    const [{ id }] = this.sql<{ id: number }>`INSERT INTO reviews (pr_number, status, created_at)
      VALUES (${ref.number}, 'running', ${Date.now()}) RETURNING id`;
    try {
      const workflowId = await this.runWorkflow("REVIEW_WORKFLOW", { reviewId: id, ...ref });
      this.sql`UPDATE reviews SET workflow_id = ${workflowId} WHERE id = ${id}`;
    } catch (err) {
      this.sql`UPDATE reviews SET status = 'failed', error = ${`Couldn't start the review: ${String(err).slice(0, 300)}`} WHERE id = ${id}`;
    }
    this.broadcastReview(id);
  }

  // Called by the workflow (RPC). Read once when the review starts, so a change mid-review doesn't mix sets.
  reviewContext(): { rules: Rule[]; exceptions: Exception[] } {
    return { rules: this.rules(), exceptions: this.exceptions() };
  }

  // Called by the workflow (RPC). Same PR at the same commit → copy the earlier result instead of paying again.
  reuseEarlierReview(reviewId: number, prNumber: number, title: string, headSha: string): boolean {
    this.sql`UPDATE reviews SET title = ${title}, head_sha = ${headSha} WHERE id = ${reviewId}`;
    const [prev] = this.sql<Review>`SELECT * FROM reviews
      WHERE pr_number = ${prNumber} AND head_sha = ${headSha} AND status = 'done' AND id != ${reviewId} ORDER BY id DESC LIMIT 1`;
    if (!prev) return false;
    const stored = this.sql<Finding>`SELECT rule_id, path, line, quote, message, source FROM findings WHERE review_id = ${prev.id}`;
    // Re-apply exceptions: some may have been approved since the earlier review.
    const findings = applyExceptions(stored, this.exceptions());
    this.saveReview(reviewId, {
      findings, dropped: prev.dropped, skipped: JSON.parse(prev.skipped), truncated: !!prev.truncated, files: prev.files, rulesRun: JSON.parse(prev.rules_run),
    }, prev.id);
    return true;
  }

  // Called by the workflow (RPC) as its last step. Deletes first, so a retried step doesn't duplicate findings.
  saveReview(
    reviewId: number,
    r: { findings: StoredFinding[]; dropped: number; skipped: string[]; truncated: boolean; files: number; rulesRun: string[] },
    reusedFrom: number | null = null,
  ) {
    this.sql`DELETE FROM findings WHERE review_id = ${reviewId}`;
    for (const f of r.findings) {
      this.sql`INSERT INTO findings (review_id, rule_id, path, line, quote, message, source, suppressed_by)
        VALUES (${reviewId}, ${f.rule_id}, ${f.path}, ${f.line}, ${f.quote}, ${f.message}, ${f.source}, ${f.suppressed_by})`;
    }
    this.sql`UPDATE reviews SET status = 'done', dropped = ${r.dropped}, skipped = ${JSON.stringify(r.skipped)},
      truncated = ${r.truncated ? 1 : 0}, reused_from = ${reusedFrom}, files = ${r.files}, rules_run = ${JSON.stringify(r.rulesRun)}
      WHERE id = ${reviewId}`;
    this.broadcastReview(reviewId);
  }

  async onWorkflowProgress(_name: string, _workflowId: string, progress: unknown) {
    const p = progress as ReviewProgress;
    this.broadcast(JSON.stringify({ type: "progress", reviewId: p.reviewId, text: p.text }));
  }

  async onWorkflowError(_name: string, workflowId: string, error: string) {
    const message = friendlyAiError(error);
    const [row] = this.sql<{ id: number }>`UPDATE reviews SET status = 'failed', error = ${message}
      WHERE workflow_id = ${workflowId} AND status = 'running' RETURNING id`;
    if (row) this.broadcastReview(row.id);
  }

  // ---------- limits ----------

  // Per-IP burst (Rate Limiting binding), then the repo's daily cap. Sends the reason and returns false if over.
  private async withinLimits(connection: Connection, kind: "review" | "chat"): Promise<boolean> {
    const ip = (connection.state as { ip?: string } | null)?.ip ?? "unknown";
    const limiter = kind === "review" ? this.env.REVIEW_LIMIT : this.env.CHAT_LIMIT;
    const noun = kind === "review" ? "reviews" : "chat messages";
    if (!(await limiter.limit({ key: ip })).success) {
      this.sendError(connection, `Too many ${noun} from your address. Try again in a minute.`, kind);
      return false;
    }
    const cap = Number(kind === "review" ? this.env.REVIEWS_PER_DAY : this.env.CHATS_PER_DAY);
    const day = utcDay();
    this.sql`DELETE FROM usage WHERE day != ${day}`;
    const [row] = this.sql<{ n: number }>`SELECT n FROM usage WHERE day = ${day} AND kind = ${kind}`;
    if ((row?.n ?? 0) >= cap) {
      this.sendError(connection, `This repo has used its ${cap} ${noun} for today. The count resets at 00:00 UTC.`, kind);
      return false;
    }
    this.sql`INSERT INTO usage (day, kind, n) VALUES (${day}, ${kind}, 1) ON CONFLICT (day, kind) DO UPDATE SET n = n + 1`;
    return true;
  }

  // ---------- exceptions (memory) ----------

  private approve(connection: Connection, findingId: unknown, reason: unknown, pathGlob: unknown) {
    if (!Number.isInteger(findingId)) return this.sendError(connection, "Approve needs a finding id.", "approve");
    const [f] = this.sql<{ review_id: number; rule_id: string; path: string; suppressed_by: number | null }>`
      SELECT review_id, rule_id, path, suppressed_by FROM findings WHERE id = ${findingId as number}`;
    if (!f) return this.sendError(connection, "That finding no longer exists.", "approve");
    if (f.suppressed_by) return this.sendError(connection, `That finding is already covered by exception #${f.suppressed_by}.`, "approve");
    const ex = checkException(f, reason, pathGlob);
    if ("error" in ex) return this.sendError(connection, ex.error, "approve");

    const [{ id }] = this.sql<{ id: number }>`INSERT INTO exceptions (rule_id, path_glob, reason, finding_id, approved_at)
      VALUES (${ex.rule_id}, ${ex.path_glob}, ${ex.reason}, ${findingId as number}, ${Date.now()}) RETURNING id`;
    // Apply it to the review it came from now, so the effect is visible without re-running the review.
    const open = this.sql<{ id: number; path: string }>`SELECT id, path FROM findings
      WHERE review_id = ${f.review_id} AND rule_id = ${ex.rule_id} AND suppressed_by IS NULL`;
    for (const x of open.filter((x) => globMatch(ex.path_glob, x.path))) {
      this.sql`UPDATE findings SET suppressed_by = ${id} WHERE id = ${x.id}`;
    }
    this.broadcast(JSON.stringify({ type: "exceptions", exceptions: this.exceptions() }));
    this.broadcastReview(f.review_id);
  }

  private exceptions() {
    return this.sql<Exception & { approved_at: number }>`SELECT id, rule_id, path_glob, reason, approved_at FROM exceptions ORDER BY id`;
  }

  private reviewPayload(id: number) {
    const [review] = this.sql<Review>`SELECT * FROM reviews WHERE id = ${id}`;
    const findings = this.sql<StoredFinding & { id: number }>`SELECT id, rule_id, path, line, quote, message, source, suppressed_by
      FROM findings WHERE review_id = ${id} ORDER BY suppressed_by IS NOT NULL, path, line`;
    return { ...review, skipped: JSON.parse(review.skipped), rules_run: JSON.parse(review.rules_run), findings };
  }

  private broadcastReview(id: number) {
    this.broadcast(JSON.stringify({ type: "review", review: this.reviewPayload(id) }));
  }

  private rules() {
    return this.sql<Rule>`SELECT id, kind, text, pattern, path_glob FROM rules ORDER BY id`;
  }

  private systemPrompt() {
    const rules = this.rules()
      .map((r) => `- ${r.id} (${r.kind === "regex" ? "checked by a regex" : "judgement, checked by you during reviews"}): ${r.text}`)
      .join("\n");
    return `You are the code review assistant for the GitHub repository ${this.repo}. You help the team understand and apply their coding rules.

The team's rules:
${rules}

Approved exceptions (findings that match one are suppressed, not reported):
${this.exceptions().map((e) => `- #${e.id}: ${e.rule_id} in ${e.path_glob}: ${e.reason}`).join("\n") || "(none)"}

${this.latestReviewSummary()}

You only know what is in this prompt and in the conversation. You can't open links or read the repository; if someone asks about code, ask them to paste it. If you don't know something about this repo, say so instead of guessing.
Keep answers short: a few sentences or a short list.`;
  }

  private latestReviewSummary() {
    const [r] = this.sql<Review>`SELECT * FROM reviews WHERE status = 'done' ORDER BY id DESC LIMIT 1`;
    if (!r) return "No pull request has been reviewed yet.";
    const findings = this.sql<StoredFinding>`SELECT rule_id, path, line, message, source, suppressed_by FROM findings
      WHERE review_id = ${r.id} ORDER BY path, line LIMIT ${FINDINGS_IN_CHAT}`;
    const lines = findings.map((f) =>
      `- ${f.rule_id} ${f.path}:${f.line ?? "whole file"} (${f.source === "regex" ? "regex" : "model"}): ${f.message}${f.suppressed_by ? ` [suppressed by exception #${f.suppressed_by}]` : ""}`);
    const skipped: string[] = JSON.parse(r.skipped);
    return `Latest review: PR #${r.pr_number} "${r.title}" at commit ${r.head_sha?.slice(0, 7)}.
It checked ${r.files} changed file(s) against rules ${JSON.parse(r.rules_run).join(", ") || "(none)"}${skipped.length ? `; not reviewed by the model: ${skipped.join(", ")}` : ""}.
${findings.length ? "Findings:" : "No findings."}
${lines.join("\n")}`;
  }

  // `about` lets the page show an error next to what caused it (e.g. the approve form) instead of in the chat.
  private sendError(connection: Connection, text: string, about?: string) {
    connection.send(JSON.stringify({ type: "error", about, text }));
  }
}
