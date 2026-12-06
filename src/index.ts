import { routeAgentRequest } from "agents";
import { handleEval } from "./eval";
import { repoAllowed, repoFromAgentPath } from "./limits";

export { RepoAgent } from "./agent";
export { ReviewWorkflow } from "./workflow";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    // Off in production: one run calls the model once per case.
    if (url.pathname === "/eval" && env.EVAL === "1") return handleEval(url, env.AI);
    // The page suggests these; it's public configuration, not a secret.
    if (url.pathname === "/api/repos") return Response.json(env.ALLOWED_REPOS.split(",").map((r) => r.trim()));
    if (url.pathname.startsWith("/agents/")) {
      // Checked before routing, so a repo that isn't allowed never gets an agent instance (or its storage).
      const repo = repoFromAgentPath(url.pathname);
      if (!repo || !repoAllowed(env.ALLOWED_REPOS, repo)) return new Response("This deployment only serves its allowed repos.", { status: 403 });
      const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
      if (!(await env.CONNECT_LIMIT.limit({ key: ip })).success) return new Response("Too many connections; try again in a minute.", { status: 429 });
    }
    return (await routeAgentRequest(request, env)) ?? new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
