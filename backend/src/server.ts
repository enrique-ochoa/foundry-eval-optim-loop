import express, { type NextFunction, type Request, type Response } from "express";
import fs from "node:fs";
import path from "node:path";
import { BASELINE_DIR, DEMO_MODE, ensureDirs, FRONTEND_DIST } from "./paths.js";
import { demoMiddleware } from "./demo.js";
import { getAgentInfo, getCtx } from "./env.js";
import { awaitJob, BusyError, cancelJob, getJob, heavyEvents, jobEvents, listJobs, loadPersistedJobs, startTask, summary } from "./jobs.js";
import { pauseForHeavyJob, resumeAfterHeavyJob } from "./monitoring.js";
import { azdJob, capture, deployAppInsights } from "./azd.js";
import { invokeAgent, listAgentVersions, listDeployments } from "./foundry.js";
import { resolveAppInsights, kql } from "./appinsights.js";
import { DEFAULT_WORKLOAD, CATEGORIES, PERSONAS, getWorkload, listWorkloads, runWorkload, type WorkloadConfig } from "./workload.js";
import { listTurns, overview, traceDetail } from "./traces.js";
import { registerLoopRoutes } from "./routes-loop.js";
import { registerStepRoutes } from "./routes-steps.js";

ensureDirs();
loadPersistedJobs();

if (!DEMO_MODE) {
  // Keep scheduled continuous evaluation out of the way while a heavy job runs; resume afterwards (and after a restart).
  heavyEvents.on("start", () => void pauseForHeavyJob());
  heavyEvents.on("end", () => void resumeAfterHeavyJob());
  void resumeAfterHeavyJob();
}

const app = express();
app.use(express.json({ limit: "5mb" }));

const api = express.Router();
api.use(demoMiddleware);

api.get("/health", (_req, res) => res.json({ ok: true }));

let toolsCache: { at: number; value: any } | undefined;
function toolStatus() {
  if (toolsCache && Date.now() - toolsCache.at < 60_000) return toolsCache.value;
  const azd = capture("azd", ["version"]).out.split(/\r?\n/)[0] ?? "";
  const ext = capture("azd", ["extension", "list", "--installed"]).out;
  const agents = /azure\.ai\.agents\s+\S+(?:\s+\S+)*?\s+(\d+\.\d+\.\d+\S*)/.exec(ext)?.[1];
  const az = capture("az", ["account", "show", "--query", "{name:name,user:user.name}", "-o", "json"]);
  let account: any = null;
  try {
    account = JSON.parse(az.out);
  } catch {
    /* not logged in */
  }
  const value = { azd: azd.replace(/\s*\(commit.*$/, ""), agentsExtension: agents ?? "unknown", azAccount: account };
  toolsCache = { at: Date.now(), value };
  return value;
}

function baselineConfig() {
  const read = (f: string) => {
    try {
      return fs.readFileSync(path.join(BASELINE_DIR, f), "utf8");
    } catch {
      return "";
    }
  };
  return { metadata: read("metadata.yaml"), instructions: read("instructions.md"), tools: read("tools.json") };
}

api.get("/context", async (_req, res) => {
  const ctx = getCtx();
  const [versions, ai, deployments] = await Promise.all([
    listAgentVersions().catch((e) => ({ error: String(e.message) })),
    resolveAppInsights().catch(() => ({ connected: false })),
    listDeployments().catch(() => []),
  ]);
  res.json({ ctx, tools: toolStatus(), versions, appInsights: ai, deployments, baseline: baselineConfig() });
});

api.get("/agent/info", (_req, res) => res.json(getAgentInfo()));

api.post("/setup/appinsights", (_req, res) => {
  res.json(summary(deployAppInsights()));
});

api.post("/setup/deploy", (_req, res) => {
  res.json(summary(azdJob("setup.deploy", "Deploy the agent with azd deploy", ["deploy", "--no-prompt"])));
});

api.post("/agent/invoke", async (req, res) => {
  const message = String(req.body?.message ?? "").trim();
  if (!message) return res.status(400).json({ error: "message is required" });
  res.json(await invokeAgent(message));
});

// ---- jobs ----
api.get("/jobs", (_req, res) => res.json(listJobs().map(summary)));
api.get("/jobs/:id", (req, res) => {
  const job = getJob(req.params.id);
  if (!job) return res.status(404).json({ error: "not found" });
  res.json(job);
});
api.post("/jobs/:id/cancel", (req, res) => res.json({ cancelled: cancelJob(req.params.id) }));
api.get("/jobs/:id/stream", (req, res) => {
  const job = getJob(req.params.id);
  if (!job) return res.status(404).end();
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  const send = (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);
  for (const line of job.logs) send({ type: "log", line });
  send({ type: "status", status: job.status, job: summary(job) });
  if (job.status !== "running") return res.end();
  const handler = (e: any) => {
    send(e);
    if (e.type === "status" && e.status !== "running") {
      jobEvents.off(job.id, handler);
      res.end();
    }
  };
  jobEvents.on(job.id, handler);
  const ping = setInterval(() => res.write(": ping\n\n"), 15000);
  req.on("close", () => {
    clearInterval(ping);
    jobEvents.off(job.id, handler);
  });
});

// ---- workload (step 3) ----
api.get("/workload/defaults", (_req, res) => res.json({ defaults: DEFAULT_WORKLOAD, categories: CATEGORIES, personas: PERSONAS }));
api.post("/workload", (req, res) => {
  const cfg = { ...DEFAULT_WORKLOAD, ...(req.body ?? {}) } as WorkloadConfig;
  const job = startTask("workload", `Synthetic workload (${cfg.count} requests)`, (t) => runWorkload(cfg, t));
  res.json(summary(job));
});
api.get("/workloads", (_req, res) => res.json(listWorkloads()));
api.get("/workloads/:id", (req, res) => {
  const w = getWorkload(req.params.id);
  if (!w) return res.status(404).json({ error: "not found" });
  res.json(w);
});

// ---- traces (step 4) ----
api.get("/traces/overview", async (req, res) => res.json(await overview(Number(req.query.hours ?? 24))));
api.get("/traces/turns", async (req, res) =>
  res.json(await listTurns(Number(req.query.hours ?? 24), Number(req.query.limit ?? 200), req.query.failed === "true"))
);
api.get("/traces/turns/:operationId", async (req, res) => res.json(await traceDetail(req.params.operationId)));
api.post("/traces/query", async (req, res) => {
  const q = String(req.body?.query ?? "");
  if (!q.trim() || q.length > 8000) return res.status(400).json({ error: "query is required (max 8000 chars)" });
  res.json(await kql(q));
});

registerLoopRoutes(api);
registerStepRoutes(api);

app.use("/api", api);

if (fs.existsSync(FRONTEND_DIST)) {
  app.use(express.static(FRONTEND_DIST));
  app.get(/^\/(?!api).*/, (_req, res) => res.sendFile(path.join(FRONTEND_DIST, "index.html")));
}

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof BusyError) return res.status(409).json({ error: message });
  console.error("API error:", message);
  res.status(500).json({ error: message });
});

const port = Number(process.env.PORT ?? 8787);
app.listen(port, "127.0.0.1", () => console.log(`Eval loop backend listening on http://127.0.0.1:${port}`));

export { awaitJob };
