import { routeAgentRequest } from "agents";
import { handleEval } from "./eval";

export { RepoAgent } from "./agent";
export { ReviewWorkflow } from "./workflow";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    // Off in production: one run calls the model once per case.
    if (url.pathname === "/eval" && env.EVAL === "1") return handleEval(url, env.AI);
    return (await routeAgentRequest(request, env)) ?? new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
