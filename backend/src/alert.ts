import path from "node:path";
import { spawnSync } from "node:child_process";
import { dirs, readJson, writeJson } from "./paths.js";
import { getMonitoring } from "./monitoring.js";
import type { TaskApi } from "./jobs.js";

const FILE = path.join(dirs.results, "alert.json");
export const DEFAULT_THRESHOLD = 0.75;
export const REFRESH_WORKFLOW = "10-refresh-dataset.yml";

export interface AlertPoint {
  runId: string;
  createdAt: string;
  status: string;
  scored: number;
  passed: number;
  score: number | null;
  weakest?: { name: string; passRate: number };
}

export interface AlertStatus {
  threshold: number;
  metric: string;
  evalName?: string;
  points: AlertPoint[];
  latest?: AlertPoint;
  breached: boolean;
  skipped: number;
}

export function getThreshold(): number {
  return readJson<{ threshold?: number }>(FILE, {}).threshold ?? DEFAULT_THRESHOLD;
}

export function setThreshold(threshold: number): number {
  if (!(threshold > 0 && threshold <= 1)) throw new Error("threshold must be between 0 and 1");
  writeJson(FILE, { threshold });
  return threshold;
}

type MonitorRun = { runId: string; createdAt: string; status: string; perEvaluator: { name: string; passed: number; failed: number; passRate: number | null }[] };

// Score of a continuous-evaluation run = share of evaluator results that passed (errored results are not scored).
export async function alertStatus(threshold = getThreshold()): Promise<AlertStatus> {
  const m = await getMonitoring();
  const all = (m.runs ?? []) as MonitorRun[];
  const points: AlertPoint[] = all
    .filter((r) => r.status === "completed")
    .map((r) => {
      const passed = r.perEvaluator.reduce((a, e) => a + e.passed, 0);
      const scored = r.perEvaluator.reduce((a, e) => a + e.passed + e.failed, 0);
      const weakest = r.perEvaluator.filter((e) => e.passRate !== null).sort((a, b) => a.passRate! - b.passRate!)[0];
      return { runId: r.runId, createdAt: r.createdAt, status: r.status, scored, passed, score: scored ? passed / scored : null, weakest: weakest ? { name: weakest.name, passRate: weakest.passRate! } : undefined };
    })
    .filter((p) => p.scored > 0);
  const latest = points.at(-1);
  return {
    threshold,
    metric: "share of evaluator results that passed",
    evalName: m.state?.evalName,
    points,
    latest,
    breached: latest?.score != null && latest.score < threshold,
    skipped: all.filter((r) => r.status === "skipped").length,
  };
}

// Prints the check like a terminal command would; with dispatch, starts the refresh workflow when the threshold is breached.
export async function runAlertCheck(opts: { threshold?: number; dispatch?: boolean }, api: TaskApi): Promise<AlertStatus> {
  const th = opts.threshold ?? getThreshold();
  const s = await alertStatus(th);
  api.log(`$ alert-check --threshold ${th}${opts.dispatch ? " --dispatch" : ""}`);
  api.log(`Continuous evaluation: ${s.evalName ?? "(not enabled)"}`);
  api.log(`Score = ${s.metric}`);
  api.log(`Threshold: ${(th * 100).toFixed(0)}%`);
  api.log("");
  api.log("RUN CREATED (UTC)           SCORED  PASSED  SCORE   WEAKEST EVALUATOR            STATUS");
  for (const p of s.points.slice(-12)) {
    const sc = p.score ?? 0;
    const weak = p.weakest ? `${p.weakest.name} ${(p.weakest.passRate * 100).toFixed(0)}%` : "";
    api.log(`${p.createdAt.slice(0, 16).replace("T", " ").padEnd(26)}  ${String(p.scored).padStart(6)}  ${String(p.passed).padStart(6)}  ${`${(sc * 100).toFixed(0)}%`.padStart(5)}   ${weak.padEnd(27)}  ${sc < th ? "BELOW THRESHOLD" : "ok"}`);
  }
  if (s.skipped) api.log(`(${s.skipped} scheduled run(s) were skipped by the service and are not scored)`);
  api.log("");
  if (!s.latest) api.log("No completed scored run yet.");
  else if (s.breached) {
    api.log(`ALERT: latest score ${(s.latest.score! * 100).toFixed(0)}% is below the ${(th * 100).toFixed(0)}% threshold.`);
    api.log(`Next: gh workflow run ${REFRESH_WORKFLOW}   (refresh the dataset with production traces, then re-run the loop)`);
    if (opts.dispatch) {
      const r = spawnSync("gh", ["workflow", "run", REFRESH_WORKFLOW], { encoding: "utf8", shell: process.platform === "win32" });
      api.log(r.status === 0 ? `Dispatched ${REFRESH_WORKFLOW}.` : `Could not dispatch ${REFRESH_WORKFLOW}: ${(r.stderr || r.stdout || "gh not available").trim()}`);
    }
  } else api.log(`OK: latest score ${(s.latest.score! * 100).toFixed(0)}% is at or above the ${(th * 100).toFixed(0)}% threshold. No alert.`);
  return s;
}
