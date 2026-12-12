import {
  api,
  type AgentInfo,
  type AlertStatus,
  type CompareResult,
  type DatasetRow,
  type DatasetVersion,
  type EvalOptions,
  type EvalRunSummary,
  type MonitoringSummary,
  type OptimizeCandidate,
  type OptimizationSummary,
  type Rubric,
  type StepOutput,
} from "../api";

export const STEPS = [
  { id: "deploy", num: "1", title: "Deploy the initial agent" },
  { id: "dataset", num: "2", title: "Build the dataset" },
  { id: "rubric", num: "3", title: "Generate the rubric" },
  { id: "baseline", num: "4", title: "Evaluate the baseline" },
  { id: "optimize", num: "5", title: "Generate optimized versions of the agent" },
  { id: "deploy-optimized", num: "6", title: "Deploy the optimized agent" },
  { id: "evaluate-optimized", num: "7", title: "Evaluate the optimized agent" },
  { id: "monitoring", num: "8", title: "Continuous evaluation" },
  { id: "alert", num: "9", title: "Quality alert" },
  { id: "refresh", num: "10", title: "Refresh the dataset and loop back" },
] as const;

export type StepId = (typeof STEPS)[number]["id"];

const DATASET = "support-agent-curated";

export interface OutcomeData {
  outputs: Record<string, StepOutput[]>;
  runs: EvalRunSummary[];
  baseline?: EvalRunSummary;
  modeA?: DatasetVersion;
  modeB?: DatasetVersion;
  modeARows: DatasetRow[];
  syntheticRows: DatasetRow[];
  traceRows: DatasetRow[];
  optimization?: OptimizationSummary;
  comparison?: CompareResult["others"][number];
  monitoring?: MonitoringSummary;
  alert?: AlertStatus;
  agent?: AgentInfo;
  rubric?: Rubric | null;
  evalOptions?: EvalOptions;
}

const optional = <T>(promise: Promise<T>): Promise<T | undefined> => promise.catch(() => undefined);

// The optimizer's best candidate: the highest-scoring one that is not the baseline.
export function bestCandidate(optimization: OptimizationSummary | undefined): OptimizeCandidate | undefined {
  return (optimization?.candidates ?? [])
    .filter((c) => !c.isBaseline && c.score != null)
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))[0];
}

export async function loadOutcomeData(): Promise<OutcomeData> {
  const [outputLists, runs, datasetState, optimizations, monitoring, alert, agent, rubric, evalOptions] = await Promise.all([
    Promise.all(STEPS.map((step) => api.output(step.id).catch(() => [] as StepOutput[]))),
    api.evalRuns(),
    api.datasets(),
    optional(api.optimizations()),
    optional(api.monitoring()),
    optional(api.alertStatus()),
    optional(api.agentInfo()),
    optional(api.rubric()),
    optional(api.evalOptions()),
  ]);

  const outputs: Record<string, StepOutput[]> = {};
  STEPS.forEach((step, i) => (outputs[step.id] = outputLists[i]));
  // Step 2 is the synthetic-only path (Mode A); the trace-based path (Mode B) belongs to step 10.
  outputs.dataset = outputs.dataset.filter((o) => /^Mode A/i.test(o.label));

  const versions = datasetState.datasets[DATASET]?.versions ?? [];
  const modeA = [...versions].reverse().find((v) => v.mode === "synthetic");
  const modeB = [...versions].reverse().find((v) => v.mode === "synthetic+traces");
  const baseline = runs.find((r) => r.kind === "baseline" && r.datasetVersion === 3) ?? runs.find((r) => r.kind === "baseline");
  const optimization = optimizations?.find((r) => r.candidates.some((c) => !c.isBaseline)) ?? optimizations?.[0];
  const bestRunId = bestCandidate(optimization)?.holdoutRunId;

  const [modeARows, mergedRows, comparison] = await Promise.all([
    modeA ? api.rows(DATASET, modeA.version) : Promise.resolve([] as DatasetRow[]),
    modeB ? api.rows(DATASET, modeB.version) : Promise.resolve([] as DatasetRow[]),
    baseline && bestRunId ? optional(api.compare([baseline.runId, bestRunId])) : Promise.resolve(undefined),
  ]);

  return {
    outputs,
    runs,
    baseline,
    modeA,
    modeB,
    modeARows,
    syntheticRows: mergedRows.filter((r) => r.category !== "traces"),
    traceRows: mergedRows.filter((r) => r.category === "traces"),
    optimization,
    comparison: comparison?.others[0],
    monitoring,
    alert,
    agent,
    rubric,
    evalOptions,
  };
}
