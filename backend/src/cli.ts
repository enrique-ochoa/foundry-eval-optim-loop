// Headless entry point so CI (GitHub Actions) can run the same steps as the UI.
// Usage: npm run cli --prefix backend -- <command> [--flag value]
import { randomUUID } from "node:crypto";
import type { Job, TaskApi } from "./jobs.js";
import { DEFAULT_WORKLOAD, runWorkload, type WorkloadConfig } from "./workload.js";
import { bulkUpdate, createVersion, DEFAULT_DATASET, DEFAULT_GENERATION_INSTRUCTION, generateDataset, harvest } from "./datasets.js";
import { DEFAULT_BUILTINS, DEFAULT_JUDGE, getRun, listRuns, OPTIMIZE_BUILTINS, runEvaluation, type RunKind } from "./evals.js";
import { analyzeRun } from "./analysis.js";
import { compareRuns } from "./compare.js";
import { deployCandidate, evaluateCandidates, getOptimization, promoteCandidate, rollbackToBaseline, startOptimization } from "./optimize.js";
import { runAlertCheck } from "./alert.js";
import { overview } from "./traces.js";
import { ensureDirs } from "./paths.js";

function parseArgs(argv: string[]): { cmd: string; flags: Record<string, string | boolean> } {
  const [cmd = "help", ...rest] = argv;
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    if (!rest[i].startsWith("--")) continue;
    const key = rest[i].slice(2);
    const next = rest[i + 1];
    if (next === undefined || next.startsWith("--")) flags[key] = true;
    else {
      flags[key] = next;
      i++;
    }
  }
  return { cmd, flags };
}

const consoleApi = (): TaskApi => ({
  log: (line: string) => process.stderr.write(line.endsWith("\n") ? line : `${line}\n`),
  job: { id: randomUUID().slice(0, 8), kind: "cli", title: "cli", status: "running", startedAt: new Date().toISOString(), logs: [] } as Job,
});

const num = (v: string | boolean | undefined, d: number) => (typeof v === "string" && v.trim() !== "" ? Number(v) : d);
const str = (v: string | boolean | undefined, d: string) => (typeof v === "string" ? v : d);

const HELP = `Workflow commands (steps 1-10)
  build-dataset --mode A|B --max-samples 20      Step 2/10: Foundry data generation (A synthetic, B synthetic + traces)
  eval     --dataset-version 3 --split full --label baseline --kind baseline   Step 4/7: evaluate the deployed agent
  optimize --dataset-version 3 --max-candidates 3   Step 5: generate optimized versions of the agent
  deploy-candidate --job <id> --candidate <id>   Step 6: apply a candidate and deploy it
  rollback --job <id>                            Restore and redeploy the baseline after step 6
  compare  --baseline <run> --candidates <run,run> [--fail-on-gate]   Step 7: compare with the baseline
  alert-check --threshold 0.75 [--dispatch]      Step 9: compare the latest continuous-evaluation score with the threshold

Supporting commands
  traces   --hours 24                         Summarize recorded conversations
  workload --count 60 --concurrency 4 --seed 7  Send synthetic test traffic
  harvest  --hours 3 --version 12 --fresh     Legacy: turn traces into dataset candidates with KQL
  dataset  --accept-suggested --optimize-rows 40 --holdout-rows 30 --note "..."  Legacy: curate + freeze a version
  analyze  --run evalrun_...                  Failure clustering
  evaluate-candidates --job <id> --dataset-version 3   Deploy and test each candidate on the holdout
  promote  --job <id> --candidate <id> --dataset-version 3   Apply, deploy and re-test the winner`;

async function main(): Promise<void> {
  ensureDirs();
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  const api = consoleApi();
  switch (cmd) {
    case "traces": {
      console.log(JSON.stringify(await overview(num(flags.hours, 24)), null, 2));
      return;
    }
    case "workload": {
      const cfg: WorkloadConfig = { ...DEFAULT_WORKLOAD, count: num(flags.count, DEFAULT_WORKLOAD.count), concurrency: num(flags.concurrency, DEFAULT_WORKLOAD.concurrency), seed: num(flags.seed, DEFAULT_WORKLOAD.seed) };
      console.log(JSON.stringify(await runWorkload(cfg, api), null, 2));
      return;
    }
    case "harvest": {
      const version = typeof flags.version === "string" ? flags.version : undefined;
      console.log(JSON.stringify(await harvest({ hours: num(flags.hours, 24), max: num(flags.max, 1000), version, fresh: flags.fresh === true }, api.log)));
      return;
    }
    case "dataset": {
      if (flags["accept-suggested"]) bulkUpdate("suggested", "accepted");
      const v = createVersion(str(flags.name, DEFAULT_DATASET), typeof flags.note === "string" ? flags.note : undefined, undefined, {
        optimizeRows: num(flags["optimize-rows"], 0) || undefined,
        holdoutRows: num(flags["holdout-rows"], 0) || undefined,
      });
      console.log(JSON.stringify(v, null, 2));
      return;
    }
    case "eval": {
      const r = await runEvaluation(
        {
          label: str(flags.label, "cli run"),
          kind: str(flags.kind, "adhoc") as RunKind,
          datasetName: str(flags.name, DEFAULT_DATASET),
          datasetVersion: num(flags["dataset-version"], 1),
          split: str(flags.split, "full") as "full" | "holdout" | "optimize",
          builtins: DEFAULT_BUILTINS,
          includeRubric: flags["no-rubric"] !== true,
          judgeModel: str(flags.judge, DEFAULT_JUDGE),
        },
        api
      );
      console.log(JSON.stringify({ runId: r.runId, qualityIndex: r.qualityIndex, passRate: r.passRate, counts: r.counts }, null, 2));
      return;
    }
    case "analyze": {
      const a = await analyzeRun(str(flags.run, listRuns()[0]?.runId ?? ""), str(flags.model, "gpt-5.6-terra"), true);
      console.log(JSON.stringify({ method: a.method, clusters: a.clusters.map((c) => ({ title: c.title, rows: c.itemIds.length, fix: c.suggestedFix })) }, null, 2));
      return;
    }
    case "optimize": {
      const rec = await startOptimization(
        {
          maxCandidates: num(flags["max-candidates"], 3),
          optimizeModel: str(flags["optimize-model"], "gpt-5.6-terra"),
          evalModel: str(flags["eval-model"], DEFAULT_JUDGE),
          datasetName: str(flags.name, DEFAULT_DATASET),
          datasetVersion: num(flags["dataset-version"], 1),
          builtins: OPTIMIZE_BUILTINS,
          includeRubric: true,
        },
        api
      );
      console.log(JSON.stringify({ jobId: rec.jobId, operationId: rec.operationId, status: rec.status, candidates: rec.candidates.map((c) => ({ id: c.id, label: c.label, score: c.score })) }, null, 2));
      return;
    }
    case "evaluate-candidates": {
      const jobId = str(flags.job, "");
      console.log(JSON.stringify(await evaluateCandidates(jobId, undefined, num(flags["dataset-version"], 1), "holdout", api), null, 2));
      return;
    }
    case "compare": {
      const ids = [str(flags.baseline, ""), ...str(flags.candidates, "").split(",").filter(Boolean)];
      const c = compareRuns(ids);
      console.log(JSON.stringify(c, null, 2));
      if (flags["fail-on-gate"] && c.others.some((o) => !o.gate.passed) && !c.recommended) process.exit(1);
      return;
    }
    case "promote": {
      const rec = getOptimization(str(flags.job, ""));
      const id = str(flags.candidate, rec?.candidates.filter((c) => !c.isBaseline).sort((a, b) => (b.score ?? 0) - (a.score ?? 0))[0]?.id ?? "");
      console.log(JSON.stringify(await promoteCandidate(str(flags.job, ""), id, num(flags["dataset-version"], 1), api), null, 2));
      return;
    }
    case "build-dataset": {
      const v = await generateDataset(
        {
          mode: str(flags.mode, "A") === "B" ? "B" : "A",
          maxSamples: num(flags["max-samples"], 20),
          generationModel: str(flags["generation-model"], "gpt-5.6-terra"),
          instruction: str(flags.instruction, DEFAULT_GENERATION_INSTRUCTION),
        },
        api
      );
      console.log(JSON.stringify(v, null, 2));
      return;
    }
    case "deploy-candidate": {
      console.log(JSON.stringify(await deployCandidate(str(flags.job, ""), str(flags.candidate, ""), api), null, 2));
      return;
    }
    case "rollback": {
      console.log(JSON.stringify(await rollbackToBaseline(str(flags.job, ""), api), null, 2));
      return;
    }
    case "alert-check": {
      const s = await runAlertCheck({ threshold: typeof flags.threshold === "string" ? Number(flags.threshold) : undefined, dispatch: flags.dispatch === true }, api);
      if (flags["fail-on-alert"] && s.breached) process.exit(1);
      return;
    }
    case "show-run": {
      console.log(JSON.stringify(getRun(str(flags.run, "")), null, 2));
      return;
    }
    default:
      console.log(HELP);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
