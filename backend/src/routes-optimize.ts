import type { Router } from "express";
import { startTask, summary } from "./jobs.js";
import { DEFAULT_BUILTINS, DEFAULT_JUDGE, OPTIMIZE_BUILTINS, listRuns } from "./evals.js";
import { evaluateCandidates, getOptimization, listOptimizations, promoteCandidate, resumeOptimization, startOptimization } from "./optimize.js";
import { DEFAULT_DATASET } from "./datasets.js";
import { compareRuns } from "./compare.js";
import { DEFAULT_MONITOR_EVALUATORS, disableMonitoring, enableMonitoring, getMonitoring, runMonitorNow, type MonitorOptions } from "./monitoring.js";

// Steps 10-12 and continuous monitoring: optimization, comparison, promotion.
export function registerOptimizeRoutes(api: Router): void {
  api.post("/optimize", (req, res) => {
    const b = req.body ?? {};
    const job = startTask("optimize", "Optimize the agent (azd ai agent optimize)", (t) =>
      startOptimization(
        {
          maxCandidates: Math.min(Math.max(1, Number(b.maxCandidates ?? 3)), 8),
          optimizeModel: String(b.optimizeModel ?? "gpt-5.6-terra"),
          evalModel: String(b.evalModel ?? DEFAULT_JUDGE),
          datasetName: String(b.datasetName ?? DEFAULT_DATASET),
          datasetVersion: Number(b.datasetVersion),
          builtins: Array.isArray(b.builtins) && b.builtins.length ? b.builtins : OPTIMIZE_BUILTINS,
          includeRubric: b.includeRubric !== false,
        },
        t
      )
    );
    res.json(summary(job));
  });
  api.get("/optimize", (_req, res) => res.json(listOptimizations()));
  api.get("/optimize/:id", (req, res) => {
    const r = getOptimization(req.params.id);
    if (!r) return res.status(404).json({ error: "not found" });
    res.json(r);
  });
  api.post("/optimize/:id/resume", (req, res) => {
    const id = req.params.id;
    res.json(summary(startTask("optimize.resume", `Resume tracking optimization ${id}`, (t) => resumeOptimization(id, t))));
  });
  api.post("/optimize/:id/evaluate", (req, res) => {
    const id = req.params.id;
    const b = req.body ?? {};
    res.json(
      summary(
        startTask("optimize.evaluate", "Deploy and evaluate optimized candidates", (t) =>
          evaluateCandidates(id, b.candidateIds, Number(b.datasetVersion), b.split === "full" ? "full" : "holdout", t)
        )
      )
    );
  });
  api.post("/optimize/:id/promote", (req, res) => {
    const id = req.params.id;
    const b = req.body ?? {};
    res.json(summary(startTask("optimize.promote", "Promote the winning candidate", (t) => promoteCandidate(id, String(b.candidateId), Number(b.datasetVersion), t))));
  });

  api.get("/compare", (req, res) => {
    const ids = String(req.query.runs ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (ids.length < 2) return res.status(400).json({ error: "runs=<baselineRunId>,<runId>[,<runId>...] is required" });
    res.json(compareRuns(ids));
  });
  api.get("/compare/suggest", (_req, res) => {
    const runs = listRuns();
    const baseline = [...runs].reverse().find((r) => r.kind === "baseline");
    res.json({ baseline: baseline?.runId ?? null, candidates: runs.filter((r) => r.kind === "candidate" || r.kind === "post-deploy" || r.kind === "regression").map((r) => r.runId) });
  });

  // ---- step 2: continuous evaluation ----
  api.get("/monitoring", async (_req, res) => res.json(await getMonitoring()));
  api.post("/monitoring/enable", (req, res) => {
    const b = req.body ?? {};
    const o: MonitorOptions = {
      evaluators: Array.isArray(b.evaluators) && b.evaluators.length ? b.evaluators : DEFAULT_MONITOR_EVALUATORS,
      judgeModel: String(b.judgeModel ?? "gpt-5.6-terra"),
      intervalHours: Math.max(1, Number(b.intervalHours ?? 1)),
      maxTraces: Math.min(Math.max(5, Number(b.maxTraces ?? 50)), 500),
      traceDays: ([1, 7, 30].includes(Number(b.traceDays)) ? Number(b.traceDays) : 1) as 1 | 7 | 30,
    };
    res.json(summary(startTask("monitoring.enable", "Enable continuous evaluation", (t) => enableMonitoring(o, t))));
  });
  api.post("/monitoring/run-now", (_req, res) => res.json(summary(startTask("monitoring.run", "Evaluate recent traces now", (t) => runMonitorNow(t)))));
  api.delete("/monitoring", async (_req, res) => res.json(await disableMonitoring()));
}
