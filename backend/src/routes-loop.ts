import type { Router } from "express";
import { startTask, summary } from "./jobs.js";
import { bulkUpdate, createVersion, DEFAULT_DATASET, harvest, loadCandidates, loadManifest, readDatasetRows, updateCandidate } from "./datasets.js";
import {
  BUILTIN_EVALUATORS,
  DEFAULT_BUILTINS,
  DEFAULT_RUBRIC_INSTRUCTION,
  OPTIMIZE_BUILTINS,
  declaredEvaluators,
  evalStateFor,
  collectRun,
  generateRubricJob,
  getRubric,
  getRun,
  listRuns,
  renormalizeAll,
  runEvaluation,
  saveRubricJob,
  type RunKind,
} from "./evals.js";
import { analyzeRun } from "./analysis.js";
import { listDeployments } from "./foundry.js";
import { registerOptimizeRoutes } from "./routes-optimize.js";

import { DEFAULT_JUDGE } from "./evals.js";
export { DEFAULT_JUDGE };

// Steps 5-12 of the loop (datasets, evaluators, evaluation, optimization, comparison, monitoring).
export function registerLoopRoutes(api: Router): void {
  // ---- steps 5 & 6: datasets from traces, curation, versioning ----
  api.post("/datasets/harvest", (req, res) => {
    const hours = Number(req.body?.hours ?? 24);
    const max = Number(req.body?.max ?? 500);
    const version = req.body?.agentVersion ? String(req.body.agentVersion) : undefined;
    const fresh = req.body?.fresh === true;
    const job = startTask("datasets.harvest", `Harvest dataset candidates from traces (last ${hours}h)`, (t) => harvest({ hours, max, version, fresh }, t.log));
    res.json(summary(job));
  });
  api.post("/evals/renormalize", (_req, res) => res.json({ runs: renormalizeAll() }));
  api.get("/datasets/candidates", (_req, res) => res.json(loadCandidates()));
  api.patch("/datasets/candidates/:id", (req, res) => {
    const c = updateCandidate(req.params.id, req.body ?? {});
    if (!c) return res.status(404).json({ error: "not found" });
    res.json(c);
  });
  api.post("/datasets/candidates/bulk", (req, res) => {
    const ids = req.body?.ids === "suggested" ? "suggested" : (req.body?.ids as string[]);
    res.json({ updated: bulkUpdate(ids, req.body?.status ?? "accepted") });
  });
  api.get("/datasets", (_req, res) => res.json(loadManifest()));
  api.post("/datasets", (req, res) => {
    const name = String(req.body?.name ?? DEFAULT_DATASET);
    res.json(createVersion(name, req.body?.note, Number(req.body?.hours) || undefined, { optimizeRows: Number(req.body?.optimizeRows) || undefined, holdoutRows: Number(req.body?.holdoutRows) || undefined }));
  });
  api.get("/datasets/:name/versions/:version/rows", (req, res) => {
    const v = loadManifest().datasets[req.params.name]?.versions.find((x) => x.version === Number(req.params.version));
    if (!v) return res.status(404).json({ error: "not found" });
    const file = req.query.split === "holdout" ? v.holdoutFile : req.query.split === "optimize" ? v.optimizeFile : v.file;
    res.json(readDatasetRows(file));
  });

  // ---- step 7: custom evaluators / rubrics generated with azd ----
  api.get("/evals/options", async (_req, res) => {
    const deployments = await listDeployments().catch(() => []);
    res.json({
      builtins: BUILTIN_EVALUATORS,
      defaultBuiltins: DEFAULT_BUILTINS,
      optimizeBuiltins: OPTIMIZE_BUILTINS,
      judgeModel: DEFAULT_JUDGE,
      deployments,
      declared: declaredEvaluators(),
      rubric: getRubric(),
      rubricInstruction: DEFAULT_RUBRIC_INSTRUCTION,
    });
  });
  api.post("/evals/rubric/generate", (req, res) => {
    const job = generateRubricJob({
      traceDays: Number(req.body?.traceDays ?? 1),
      generationModel: String(req.body?.generationModel ?? DEFAULT_JUDGE),
      instruction: String(req.body?.instruction ?? DEFAULT_RUBRIC_INSTRUCTION),
    });
    res.json(summary(job));
  });
  api.get("/evals/rubric", (_req, res) => res.json(getRubric()));
  api.put("/evals/rubric", (req, res) => res.json(summary(saveRubricJob(req.body))));

  // ---- step 8: evaluation run ----
  api.post("/evals/run", (req, res) => {
    const b = req.body ?? {};
    const label = String(b.label ?? "baseline");
    const job = startTask("evals.run", `Evaluate agent: ${label}`, (t) =>
      runEvaluation(
        {
          label,
          kind: (b.kind ?? "baseline") as RunKind,
          datasetName: String(b.datasetName ?? DEFAULT_DATASET),
          datasetVersion: Number(b.datasetVersion),
          split: b.split === "holdout" ? "holdout" : b.split === "optimize" ? "optimize" : "full",
          builtins: Array.isArray(b.builtins) && b.builtins.length ? b.builtins : DEFAULT_BUILTINS,
          includeRubric: b.includeRubric !== false,
          judgeModel: String(b.judgeModel ?? DEFAULT_JUDGE),
        },
        t
      )
    );
    res.json(summary(job));
  });
  api.get("/evals/runs", (_req, res) => res.json(listRuns()));
  api.post("/evals/runs/collect", (req, res) => {
    const b = req.body ?? {};
    const st = evalStateFor(String(b.evalName));
    if (!st || !/^evalrun_[a-f0-9]+$/.test(String(b.runId))) return res.status(400).json({ error: "known evalName and a valid runId are required" });
    const job = startTask("evals.collect", `Collect results for ${b.runId}`, (t) =>
      collectRun(
        {
          label: String(b.label ?? "run"),
          kind: (b.kind ?? "adhoc") as RunKind,
          datasetName: String(b.datasetName ?? DEFAULT_DATASET),
          datasetVersion: Number(b.datasetVersion),
          split: b.split === "holdout" ? "holdout" : b.split === "optimize" ? "optimize" : "full",
          builtins: [],
          includeRubric: true,
          judgeModel: String(b.judgeModel ?? DEFAULT_JUDGE),
        },
        { evalName: String(b.evalName), evalId: st.evalId, evaluators: st.evaluators, runId: String(b.runId), wait: true },
        t
      )
    );
    res.json(summary(job));
  });
  api.get("/evals/runs/:id", (req, res) => {
    const r = getRun(req.params.id);
    if (!r) return res.status(404).json({ error: "not found" });
    res.json(r);
  });

  // ---- step 9: quality / performance / failure analysis ----
  api.get("/evals/runs/:id/analysis", async (req, res) =>
    res.json(await analyzeRun(req.params.id, String(req.query.model ?? DEFAULT_JUDGE), req.query.force === "true"))
  );

  registerOptimizeRoutes(api);
}
