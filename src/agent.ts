import { Agent, type Connection, type WSMessage } from "agents";
import { textDeltas } from "./sse";

const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const HISTORY_FOR_MODEL = 20; // ~10k tokens worst case at MAX_CHAT_CHARS, inside the 24k window
const HISTORY_FOR_CLIENT = 50;
const MAX_CHAT_CHARS = 2000;
const MAX_REPLY_TOKENS = 800;

type Rule = { id: string; kind: "regex" | "llm"; text: string; pattern: string | null; path_glob: string | null };
type Message = { role: "user" | "assistant"; content: string };

// Seeded once per repo. Regex patterns are used from step 3 on; the LLM only ever sees the "llm" rules for reviews.
const DEFAULT_RULES: Rule[] = [
  { id: "R1", kind: "regex", text: "No console.log in src/", pattern: String.raw`\bconsole\.log\(`, path_glob: "src/**" },
  {
    id: "R2",
    kind: "regex",
    text: "No hardcoded secrets",
    pattern: String.raw`AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|(api[_-]?key|secret|token)\s*[:=]\s*["'][^"']{12,}["']`,
    path_glob: null,
  },
  { id: "R3", kind: "regex", text: "TODOs must reference a ticket, e.g. TODO(ABC-123)", pattern: String.raw`\bTODO\b(?!\s*\([A-Z]+-\d+\))`, path_glob: null },
  { id: "R4", kind: "llm", text: "Errors are not swallowed: no empty catch, no catch that only logs and carries on after a failure that matters", pattern: null, path_glob: null },
  { id: "R5", kind: "llm", text: "New behaviour comes with tests", pattern: null, path_glob: null },
  { id: "R6", kind: "llm", text: "HTTP handlers stay thin: no DB queries or business logic inline", pattern: null, path_glob: null },
];

// One instance per repo; this.name is "owner--repo" (GitHub owners can't contain "--", so the first one is the separator).
export class RepoAgent extends Agent<Env> {
  private busy = false; // in memory on purpose: a reply in flight doesn't survive eviction anyway

  onStart() {
    this.sql`CREATE TABLE IF NOT EXISTS rules (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, text TEXT NOT NULL, pattern TEXT, path_glob TEXT)`;
    this.sql`CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, role TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL)`;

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

  onConnect(connection: Connection) {
    const messages = this.sql<Message>`SELECT role, content FROM
      (SELECT id, role, content FROM messages ORDER BY id DESC LIMIT ${HISTORY_FOR_CLIENT}) ORDER BY id`;
    connection.send(JSON.stringify({ type: "init", repo: this.repo, rules: this.rules(), messages, busy: this.busy }));
  }

  async onMessage(connection: Connection, message: WSMessage) {
    let data: { type?: string; text?: unknown };
    try {
      data = JSON.parse(String(message));
    } catch {
      return this.sendError(connection, "Messages must be JSON.");
    }
    if (data.type === "chat") return this.chat(connection, String(data.text ?? ""));
    this.sendError(connection, `Unknown message type: ${data.type}`);
  }

  private async chat(connection: Connection, raw: string) {
    const text = raw.trim();
    if (!text) return this.sendError(connection, "Empty message.");
    if (text.length > MAX_CHAT_CHARS) return this.sendError(connection, `Messages are limited to ${MAX_CHAT_CHARS} characters.`);
    if (this.busy) return this.sendError(connection, "Still answering the previous message, try again in a moment.");

    this.busy = true;
    try {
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
      this.broadcast(JSON.stringify({ type: "error", text: `The model call failed: ${String(err).slice(0, 300)}` }));
    } finally {
      this.busy = false;
    }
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

You only know what is in this prompt and in the conversation. You can't open links or read the repository; if someone asks about code, ask them to paste it. If you don't know something about this repo, say so instead of guessing.
Keep answers short: a few sentences or a short list.`;
  }

  private sendError(connection: Connection, text: string) {
    connection.send(JSON.stringify({ type: "error", text }));
  }
}
