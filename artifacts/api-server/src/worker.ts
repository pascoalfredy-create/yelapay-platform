import { handleAsNodeRequest } from "cloudflare:node";
import pg from "pg";
import { createDatabase, withDatabase } from "@workspace/db";
import app from "./app";

/**
 * YelaPay+ on Cloudflare Workers: the same Express app as the Node server.
 *
 * - `/api/*` reaches this worker (see wrangler.jsonc `run_worker_first`); every
 *   other path is a static file (app, dashboard, service worker, fonts).
 * - Each request gets its own connection pool through Hyperdrive, which keeps the
 *   real connections to Neon open and handles TLS. Connections cannot be shared
 *   between requests on Workers.
 */
interface Env {
  HYPERDRIVE: { connectionString: string };
  ASSETS: { fetch(request: Request): Promise<Response> };
}
interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

/** Virtual port of the Node HTTP server inside the worker (internal routing only). */
const PORT = 8080;
let listening = false;

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/") && url.pathname !== "/api") {
      return env.ASSETS.fetch(request);
    }
    if (!listening) {
      app.listen(PORT);
      listening = true;
    }
    const pool = new pg.Pool({ connectionString: env.HYPERDRIVE.connectionString, max: 3 });
    try {
      return await withDatabase(createDatabase(pool), () => handleAsNodeRequest(PORT, request));
    } finally {
      ctx.waitUntil(pool.end());
    }
  },
};
