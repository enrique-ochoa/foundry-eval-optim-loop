import type { Router } from "express";
import { startTask, summary } from "./jobs.js";
import { DEFAULT_GENERATION_INSTRUCTION, generateDataset } from "./datasets.js";
import { DEFAULT_JUDGE } from "./evals.js";
import { deployCandidate, rollbackToBaseline } from "./optimize.js";
import { alertStatus, runAlertCheck, setThreshold } from "./alert.js";
import { stepOutputs, stepViews } from "./steps.js";

// The ten-step workflow: step definitions and recorded outputs, dataset generation, deploy/rollback, alert check.
export function registerStepRoutes(api: Router): void {
  api.get("/steps", (_req, res) => res.json(stepViews()));
  api.get("/steps/:id/output", (req, res) => res.json(stepOutputs(req.params.id)));

  api.post("/datasets/generate", (req, res) => {
    const b = req.body ?? {};
    const mode = b.mode === "B" ? "B" : "A";
    const job = startTask("datasets.generate", `Build the dataset (mode ${mode})`, (t) =>
      generateDataset(
        {
          mode,
          maxSamples: Math.min(Math.max(Number(b.maxSamples ?? 20), 15), 1000),
          generationModel: String(b.generationModel ?? "gpt-5.6-terra"),
          instruction: String(b.instruction ?? DEFAULT_GENERATION_INSTRUCTION),
        },
        t
      )
    );
    res.json(summary(job));
  });

  api.post("/optimize/:id/deploy", (req, res) => {
    const id = req.params.id;
    res.json(summary(startTask("optimize.deploy", "Deploy the optimized agent", (t) => deployCandidate(id, String(req.body?.candidateId), t))));
  });
  api.post("/optimize/:id/rollback", (req, res) => {
    const id = req.params.id;
    res.json(summary(startTask("optimize.rollback", "Roll back to the baseline agent", (t) => rollbackToBaseline(id, t))));
  });

  api.get("/alert/status", async (_req, res) => res.json(await alertStatus()));
  api.put("/alert/threshold", (req, res) => res.json({ threshold: setThreshold(Number(req.body?.threshold)) }));
  api.post("/alert/check", (req, res) => {
    const b = req.body ?? {};
    const job = startTask("alert.check", "Check the continuous-evaluation score against the threshold", (t) => runAlertCheck({ threshold: b.threshold ? Number(b.threshold) : undefined, dispatch: b.dispatch === true }, t));
    res.json(summary(job));
  });
}

export { DEFAULT_JUDGE };
