export interface StepCommand {
  label: string;
  cmd: string;
}

export interface Step {
  id: string;
  num: string;
  title: string;
  summary: string;
  dataset?: boolean;
  commands: StepCommand[];
  action: { file: string; dispatch: string; snippet: string };
}

export interface StepOutput {
  label: string;
  job: { id: string; title: string; status: string; startedAt: string; endedAt?: string };
  lines: string[];
}

export interface DatasetVersion {
  version: number;
  createdAt: string;
  count: number;
  holdoutCount: number;
  mode?: "legacy" | "synthetic" | "synthetic+traces";
  note?: string;
  generator?: string;
}

export interface DatasetRow {
  id: number;
  query: string;
  description?: string;
  ground_truth?: string;
  expected_tools?: string[];
  category?: string;
  candidate_response?: string;
  source_operation_id?: string;
}

export interface EvalRunSummary {
  runId: string;
  evalId: string;
  evalName: string;
  evaluators: string[];
  label: string;
  kind: string;
  agentVersion: string;
  datasetName: string;
  datasetVersion: number;
  split: string;
  createdAt: string;
  counts: { total: number; passed: number; failed: number; errored: number; blocked: number };
  passRate: number;
  qualityIndex: number;
  perEvaluator: { name: string; pass: number; fail: number; error: number; scored: number; passRate: number | null; score: number | null }[];
  avgLatencyMs: number;
  p95LatencyMs: number;
  portalUrl?: string;
}

export interface EvalRunDetail extends EvalRunSummary {
  items: {
    id: number | string;
    query: string;
    answer: string;
    tools: string[];
    category?: string;
    passedAll: boolean;
    errored: boolean;
    blocked: boolean;
    scores: Record<string, { score: number | null; passed: boolean | null; label?: string; reason?: string; status?: string }>;
  }[];
}

export interface CompareResult {
  others: {
    run: EvalRunSummary;
    alignedBaseline: EvalRunSummary;
    deltas: {
      sharedBaselineIndex: number;
      sharedCandidateIndex: number;
      perEvaluator: { name: string; custom: boolean; baseline: number | null; candidate: number | null }[];
    };
    improvements: { id: string | number }[];
    regressions: { id: string | number }[];
    gate: { passed: boolean; reasons: string[] };
    notes: string[];
  }[];
}

export interface OptimizeCandidate {
  id: string;
  label: string;
  isBaseline: boolean;
  score: number | null;
  scores: Record<string, number>;
  strategies: string[];
  avgLatencyMs?: number;
  costPerTask?: number;
  tokens?: { total: number; prompt: number; completion: number; cached: number; avgPerTask?: number };
  deployedVersion?: string;
  holdoutRunId?: string;
}

export interface OptimizationSummary {
  jobId: string;
  operationId?: string;
  startedAt: string;
  status: string;
  candidates: OptimizeCandidate[];
}

export interface MonitoringSummary {
  state?: {
    evalName?: string;
    evalId?: string;
    enabledAt?: string;
    options?: { evaluators: string[]; judgeModel: string; intervalHours: number; maxTraces: number; traceDays: number };
  };
  rule?: {
    enabled?: boolean;
    provisioningStatus?: string;
    action?: { source?: { agent_name?: string; lookback_hours?: number; ingestion_delay_seconds?: number; max_traces?: number } };
    schedule?: { interval?: number; timeZone?: string; schedule?: { type?: string } };
  } | null;
  runs?: { runId: string; createdAt: string; status: string }[];
}

export interface AlertPoint {
  runId: string;
  createdAt: string;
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

export interface AgentInfo {
  name: string;
  kind: "hosted" | "prompt" | "unknown";
  description?: string;
  runtime?: string;
  protocols: string[];
}

export interface Rubric {
  name: string;
  dimensions: { id: string; description: string; weight: number; always_applicable: boolean }[];
  pass_threshold: number;
}

export interface EvalOptions {
  builtins: { id: string; label: string; description: string }[];
}

export interface DemoInfo {
  demo: boolean;
  recordedAt?: string;
  agent?: string;
  agentVersion?: string;
}

async function get<T>(path: string): Promise<T> {
  const res = await fetch(`/api${path}`);
  if (!res.ok) throw new Error(`${path} -> ${res.status}`);
  return (await res.json()) as T;
}

export const api = {
  steps: () => get<Step[]>("/steps"),
  output: (id: string) => get<StepOutput[]>(`/steps/${id}/output`),
  datasets: () => get<{ datasets: Record<string, { versions: DatasetVersion[] }> }>("/datasets"),
  rows: (name: string, version: number) => get<DatasetRow[]>(`/datasets/${encodeURIComponent(name)}/versions/${version}/rows`),
  evalRuns: () => get<EvalRunSummary[]>("/evals/runs"),
  evalRun: (id: string) => get<EvalRunDetail>(`/evals/runs/${encodeURIComponent(id)}`),
  optimizations: () => get<OptimizationSummary[]>("/optimize"),
  monitoring: () => get<MonitoringSummary>("/monitoring"),
  alertStatus: () => get<AlertStatus>("/alert/status"),
  agentInfo: () => get<AgentInfo>("/agent/info"),
  rubric: () => get<Rubric | null>("/evals/rubric"),
  evalOptions: () => get<EvalOptions>("/evals/options"),
  compare: (runIds: string[]) => get<CompareResult>(`/compare?runs=${runIds.map(encodeURIComponent).join(",")}`),
  demo: () => get<DemoInfo>("/demo").catch(() => undefined),
};
