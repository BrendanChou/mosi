// The mosi Worker. Static files in pages-dist/ are served without running this; only /api/*
// runs it (run_worker_first in wrangler.jsonc). It routes to the same handlers the Pages
// Functions used, so functions/ stays the single source for the API.
import { onRequestGet as ai } from "../functions/api/ai.ts";
import { onRequestGet as data } from "../functions/api/data.ts";
import { onRequestGet as fed } from "../functions/api/fed.ts";
import { onRequestGet as recession } from "../functions/api/recession.ts";
import type { KalshiEnv } from "../functions/lib/kalshi.ts";

type Env = KalshiEnv & { ASSETS: { fetch(request: Request): Promise<Response> } };
type Handler = (context: { request: Request; env?: KalshiEnv }) => Promise<Response>;

const routes: Record<string, Handler> = {
  "/api/ai": ai,
  "/api/data": data,
  "/api/fed": fed,
  "/api/recession": recession,
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname.replace(/\/$/, "");
    const handler = routes[path];
    if (!handler) return env.ASSETS.fetch(request);
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
    }
    return handler({ request, env });
  },
};
