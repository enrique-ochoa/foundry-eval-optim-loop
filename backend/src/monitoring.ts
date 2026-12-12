import fs from "node:fs";
import path from "node:path";
import { dirs, readJson, writeJson } from "./paths.js";
import { execStep } from "./azd.js";
import { EVALS, foundryFetch } from "./foundry.js";
import { getCtx } from "./env.js";
import { readConfig } from "./evals.js";
import type { TaskApi } from "./jobs.js";

const STATE = path.join(dirs.results, "monitoring.json");
const RULE_ID = "support-agent-continuous";

export interface MonitorOptions {
  evaluators: string[];
  judgeModel: string;
  intervalHours: number;
  maxTraces: number;
  traceDays: 1 | 7 | 30;
}

interface MonitorState {
  evalName?: string;
  evalId?: string;
  options?: MonitorOptions;
  enabledAt?: string;
  ruleBody?: Record<string, unknown>;
  pausedByJob?: boolean;
}

export const DEFAULT_MONITOR_EVALUATORS = ["builtin.task_adherence", "builtin.relevance", "builtin.task_completion", "builtin.intent_resolution"];

const load = () => readJson<MonitorState>(STATE, {});

// Creates the trace-sourced eval with azd, then registers a scheduled evaluation rule for it.
export async function enableMonitoring(o: MonitorOptions, api: TaskApi): Promise<MonitorState> {
  const ctx = getCtx();
  const evalName = "support-agent-monitor";
  const state = load();

  if (!state.evalId || JSON.stringify(state.options?.evaluators) !== JSON.stringify(o.evaluators)) {
    fs.mkdirSync(path.join(dirs.results), { recursive: true });
    const name = state.evalId ? `${evalName}-${Date.now().toString(36)}` : evalName;
    const exists = (readConfig().evals ?? []).some((e: any) => e.name === name);
    if (!exists) {
      await execStep(api, "azd", [
        "ai", "eval", "init",
        "--target", ctx.agentName,
        "--source", "traces",
        "--trace-days", String(o.traceDays),
        "--max-traces", String(o.maxTraces),
        "--evaluation-level", "turn",
        "--evaluator", o.evaluators.join(","),
        "--judge-model", o.judgeModel,
        "--name", name,
        "--path", "./evals",
        "--no-prompt",
      ]);
    }
    const created = await execStep(api, "azd", ["ai", "eval", "create", name, "--path", "./evals", "--no-prompt"], { allowFail: true });
    let evalId = /(eval_[a-f0-9]{32})/.exec(created.out)?.[1];
    if (!evalId) {
      const listed = await execStep(api, "azd", ["ai", "eval", "list", "--name", name, "--no-prompt"], { allowFail: true });
      evalId = /(eval_[a-f0-9]{32})/.exec(listed.out)?.[1];
    }
    if (!evalId) throw new Error("Could not read the monitoring eval id from azd output.");
    state.evalName = name;
    state.evalId = evalId;
    state.options = o;
    writeJson(STATE, state);
  }

  api.log(`Registering scheduled evaluation rule ${RULE_ID} (every ${o.intervalHours}h, up to ${o.maxTraces} traces)...`);
  const ruleBody = {
    id: RULE_ID,
    displayName: `Continuous evaluation: ${ctx.agentName}`,
    description: "Scheduled evaluation of recent production traces (created by the eval loop demo).",
    enabled: true,
    eventType: "timerTrigger",
    action: {
      type: "traceEvaluation",
      evalId: state.evalId,
      source: { type: "azure_ai_traces", agent_name: ctx.agentName, max_traces: o.maxTraces },
    },
    schedule: { type: "Recurrence", interval: o.intervalHours, schedule: { type: "Hourly", minutes: [0] } },
  };
  await foundryFetch(`/evaluationrules/${RULE_ID}`, { method: "PUT", features: EVALS, body: ruleBody });
  state.ruleBody = ruleBody;
  state.pausedByJob = false;
  state.options = o;
  state.enabledAt = new Date().toISOString();
  writeJson(STATE, state);
  api.log("Continuous evaluation is enabled.");
  return state;
}

// Scheduled evaluations compete with heavy jobs for model capacity, so pause the rule while one runs.
export async function pauseForHeavyJob(): Promise<void> {
  const st = load();
  if (!st.ruleBody || st.pausedByJob) return;
  try {
    await foundryFetch(`/evaluationrules/${RULE_ID}`, { method: "PUT", features: EVALS, body: { ...st.ruleBody, enabled: false }, retries: 1 });
    st.pausedByJob = true;
    writeJson(STATE, st);
  } catch {
    /* best effort */
  }
}

export async function resumeAfterHeavyJob(): Promise<void> {
  const st = load();
  if (!st.ruleBody || !st.pausedByJob) return;
  try {
    await foundryFetch(`/evaluationrules/${RULE_ID}`, { method: "PUT", features: EVALS, body: { ...st.ruleBody, enabled: true }, retries: 1 });
    st.pausedByJob = false;
    writeJson(STATE, st);
  } catch {
    /* retried on the next heavy job end or restart */
  }
}

export async function disableMonitoring(): Promise<{ deleted: boolean }> {
  try {
    await foundryFetch(`/evaluationrules/${RULE_ID}`, { method: "DELETE", features: EVALS });
    const st = load();
    delete st.ruleBody;
    st.pausedByJob = false;
    writeJson(STATE, st);
    return { deleted: true };
  } catch {
    return { deleted: false };
  }
}

export interface MonitorRunPoint {
  runId: string;
  createdAt: string;
  status: string;
  total: number;
  passed: number;
  failed: number;
  errored: number;
  perEvaluator: { name: string; passed: number; failed: number; errored: number; passRate: number | null }[];
}

export async function getMonitoring() {
  const state = load();
  let rule: any = null;
  try {
    rule = await foundryFetch(`/evaluationrules/${RULE_ID}`, { features: EVALS, retries: 1 });
  } catch {
    rule = null;
  }
  let runs: MonitorRunPoint[] = [];
  if (state.evalId) {
    try {
      const r = await foundryFetch<{ data: any[] }>(`/openai/v1/evals/${state.evalId}/runs?limit=50&order=asc`, { retries: 1 });
      runs = (r.data ?? []).map((x) => {
        const per = (x.per_testing_criteria_results ?? []).map((p: any) => {
          const scored = (p.passed ?? 0) + (p.failed ?? 0);
          return { name: p.testing_criteria, passed: p.passed ?? 0, failed: p.failed ?? 0, errored: p.errored ?? 0, passRate: scored ? (p.passed ?? 0) / scored : null };
        });
        return {
          runId: x.id,
          createdAt: new Date((x.created_at ?? 0) * 1000).toISOString(),
          status: x.status,
          total: x.result_counts?.total ?? 0,
          passed: x.result_counts?.passed ?? 0,
          failed: x.result_counts?.failed ?? 0,
          errored: x.result_counts?.errored ?? 0,
          perEvaluator: per,
        };
      });
    } catch {
      runs = [];
    }
  }
  return { state, rule, runs };
}

// Evaluate recent traces immediately instead of waiting for the next scheduled run.
export async function runMonitorNow(api: TaskApi): Promise<void> {
  const state = load();
  if (!state.evalName) throw new Error("Enable continuous evaluation first.");
  await execStep(api, "azd", ["ai", "eval", "run", "start", "--eval", state.evalName, "--name", `monitor ${new Date().toISOString().slice(0, 16)}`, "--path", "./evals", "--no-prompt"]);
}
