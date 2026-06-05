/**
 * Minimal health-check HTTP server for container orchestrators.
 * GET /health → 200 OK or 503 degraded
 */

import { createServer, ServerResponse, Server } from "http";
import { AuthStore } from "./auth-store.js";

export interface HealthDeps {
  authStore: AuthStore;
  getActiveTargets: () => number;
  getLastPollAt: () => number | undefined;
}

const startedAt = new Date().toISOString();

export function startHealthServer(port: number, deps: HealthDeps): Server {
  const server = createServer(async (_req, res) => {
    if (_req.method === "GET" && _req.url === "/health") {
      await handleHealth(res, deps);
    } else {
      res.writeHead(404);
      res.end();
    }
  });

  server.listen(port, () => {
    console.log(`health: :${port}/health`);
  });
  return server;
}

async function handleHealth(res: ServerResponse, deps: HealthDeps): Promise<void> {
  const ageMs = await deps.authStore.tokenAgeMs();
  const lastPoll = deps.getLastPollAt();
  const body = {
    status: ageMs == null ? "degraded" : "ok",
    authTokenAge: ageMs != null ? `${Math.round(ageMs / 60_000)}m` : undefined,
    activeTargets: deps.getActiveTargets(),
    lastPollAt: lastPoll ? new Date(lastPoll).toISOString() : undefined,
    upSince: startedAt,
  };
  res.writeHead(body.status === "ok" ? 200 : 503, {
    "Content-Type": "application/json",
  });
  res.end(JSON.stringify(body));
}
