import fs from "node:fs";
import path from "node:path";
import { AGENT_DIR, AGENT_SRC_DIR, BASELINE_DIR, dirs, readJson, writeJson } from "./paths.js";
import { execQuiet, execStep } from "./azd.js";
import { ensureEval, runEvaluation, type RunOptions } from "./evals.js";
import { listAgentVersions } from "./foundry.js";
import type { TaskApi } from "./jobs.js";
import { getCtx } from "./env.js";

export interface OptimizeOptions {
  maxCandidates: number;
  optimizeModel: string;
  evalModel: string;
  datasetName: string;
  datasetVersion: number;
  builtins: string[];
  includeRubric: boolean;
}

export interface FileDiff {
  path: string;
  before: string;
  after: string;
}

// Tokens the candidate agent consumed while the optimizer evaluated it on the optimize rows.
export interface CandidateTokens {
  total: number;
  prompt: number;
  completion: number;
  cached: number;
  avgPerTask?: number;
}

export interface Candidate {
  id: string;
  label: string;
  isBaseline: boolean;
  // The optimizer's objective score (0..1) on the optimization split.
  score: number | null;
  scores: Record<string, number>;
  avgLatencyMs?: number;
  costPerTask?: number;
  tokens?: CandidateTokens;
  strategies: string[];
  changes: {
    instructions?: { before: string; after: string };
    model?: { before: string; after: string };
    tools?: { name: string; before: string; after: string }[];
  };
  deployedVersion?: string;
  holdoutRunId?: string;
}

export interface OptimizeRecord {
  jobId: string;
  operationId?: string;
  startedAt: string;
  endedAt?: string;
  status: string;
  options: OptimizeOptions;
  evalName: string;
  raw?: unknown;
  candidates: Candidate[];
  promotion?: { candidateId: string; version: string; runId: string; files: FileDiff[]; at: string };
}

const dirFor = (jobId: string) => path.join(dirs.optimize, jobId);
const recordFile = (jobId: string) => path.join(dirFor(jobId), "record.json");
const save = (rec: OptimizeRecord) => writeJson(recordFile(rec.jobId), rec);

function tokensFrom(ev: any): CandidateTokens | undefined {
  const costs: any[] = ev?.candidate_cost?.model_costs ?? [];
  if (!costs.length) return undefined;
  const sum = (key: string) => costs.reduce((n, c) => n + Number(c.token_usage?.[key] ?? 0), 0);
  return {
    total: sum("total_tokens"),
    prompt: sum("prompt_tokens"),
    completion: sum("completion_tokens"),
    cached: sum("cached_tokens"),
    avgPerTask: typeof ev.avg_tokens === "number" ? ev.avg_tokens : undefined,
  };
}

// Records saved before token usage was captured get it from the cached per-candidate status files.
function withTokens(rec: OptimizeRecord): OptimizeRecord {
  for (const c of rec.candidates) {
    if (c.tokens) continue;
    const cached = readJson<any>(path.join(dirFor(rec.jobId), "candidates", `${c.id}.json`), null);
    c.tokens = tokensFrom(cached?.evaluation);
  }
  return rec;
}

export function listOptimizations(): OptimizeRecord[] {
  if (!fs.existsSync(dirs.optimize)) return [];
  return fs
    .readdirSync(dirs.optimize)
    .map((d) => readJson<OptimizeRecord | null>(path.join(dirs.optimize, d, "record.json"), null))
    .filter((r): r is OptimizeRecord => !!r)
    .map(withTokens)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

export function getOptimization(jobId: string): OptimizeRecord | null {
  if (!/^[a-z0-9-]+$/i.test(jobId)) return null;
  const rec = readJson<OptimizeRecord | null>(recordFile(jobId), null);
  return rec ? withTokens(rec) : null;
}

function snapshot(src: string, dest: string): void {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(src, dest, { recursive: true });
}

const TERMINAL = /^(completed|succeeded|failed|cancelled|canceled|error|skipped)$/i;

export async function startOptimization(o: OptimizeOptions, api: TaskApi): Promise<OptimizeRecord> {
  const ctx = getCtx();
  const runOpts: RunOptions = {
    label: "optimization",
    kind: "adhoc",
    datasetName: o.datasetName,
    datasetVersion: o.datasetVersion,
    split: "optimize",
    builtins: o.builtins,
    includeRubric: o.includeRubric,
    judgeModel: o.evalModel,
    optimizerSafe: true,
  };
  const { evalName } = await ensureEval(runOpts, api);
  fs.mkdirSync(dirFor(api.job.id), { recursive: true });
  snapshot(BASELINE_DIR, path.join(dirFor(api.job.id), "baseline"));

  const rec: OptimizeRecord = { jobId: api.job.id, startedAt: new Date().toISOString(), status: "submitting", options: o, evalName, candidates: [] };
  save(rec);

  const submit = await execStep(api, "azd", [
    "ai", "agent", "optimize",
    "--agent", ctx.agentName,
    "--eval", evalName,
    "--eval-config", "./evals/azure.eval.yaml",
    "--optimize-model", o.optimizeModel,
    "--eval-model", o.evalModel,
    "--max-candidates", String(o.maxCandidates),
    "--no-wait",
    "--no-prompt",
  ]);
  rec.operationId = /\b(opt_[a-f0-9]{16,})\b/i.exec(submit.out)?.[1];
  if (!rec.operationId) throw new Error("Could not find the optimization operation id in azd output.");
  api.log(`Optimization operation: ${rec.operationId}`);
  rec.status = "running";
  save(rec);
  return pollOptimization(rec, api);
}

// Polls the service until the optimization reaches a terminal state, collecting candidate details as they complete.
export async function pollOptimization(rec: OptimizeRecord, api: TaskApi): Promise<OptimizeRecord> {
  let lastLine = "";
  for (let i = 0; i < 720; i++) {
    const st = await execQuiet("azd", ["ai", "agent", "optimize", "status", rec.operationId!, "--output", "json", "--no-prompt"]);
    const json = tryJson(st.out);
    if (json) {
      rec.raw = json;
      rec.status = String(json.status ?? rec.status);
      const done = Number(json.result?.candidate_summary?.completed_candidate_count ?? 0);
      if (done > 0 && rec.candidates.filter((c) => !c.isBaseline).length < done) rec.candidates = await fetchCandidates(rec, done);
      const step = (json.activity_progress?.activities ?? []).find((a: any) => a.status === "in_progress")?.title;
      const line = `status=${rec.status}${step ? ` | ${step}` : ""} | ${Math.round((json.run_duration_ms ?? 0) / 1000)}s | candidates done: ${done}`;
      if (line !== lastLine) api.log(line);
      lastLine = line;
    }
    save(rec);
    if (TERMINAL.test(rec.status)) break;
    await new Promise((r) => setTimeout(r, 20000));
  }
  rec.endedAt = new Date().toISOString();
  if (TERMINAL.test(rec.status) && !/fail|error|cancel/i.test(rec.status)) {
    const done = Number((rec.raw as any)?.result?.candidate_summary?.completed_candidate_count ?? 0);
    if (done) rec.candidates = await fetchCandidates(rec, done);
  }
  save(rec);
  if (/fail|error|cancel/i.test(rec.status)) throw new Error(`Optimization ended with status "${rec.status}".`);
  const best = rec.candidates.filter((c) => !c.isBaseline).sort((a, b) => (b.score ?? 0) - (a.score ?? 0))[0];
  const base = rec.candidates.find((c) => c.isBaseline);
  if (best && base) api.log(`Best candidate: ${best.label} score ${best.score?.toFixed(3)} vs baseline ${base.score?.toFixed(3)}`);
  return rec;
}

export function tryJson(text: string): any | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

function readBaseline(dir: string) {
  const read = (f: string) => {
    try {
      return fs.readFileSync(path.join(dir, f), "utf8");
    } catch {
      return "";
    }
  };
  let tools: { name: string; description: string }[] = [];
  try {
    const t = JSON.parse(read("tools.json"));
    tools = (Array.isArray(t) ? t : t.tools ?? []).map((x: any) => ({ name: x.function?.name, description: x.function?.description ?? "" }));
  } catch {
    /* no tools file */
  }
  return { instructions: read("instructions.md").trim(), model: /model:\s*(\S+)/.exec(read("metadata.yaml"))?.[1] ?? "", tools };
}

// Candidate ids are `cand_<operationId>_<NNNN>`; 0000 is the baseline.
async function fetchCandidates(rec: OptimizeRecord, completed: number): Promise<Candidate[]> {
  const cacheDir = path.join(dirFor(rec.jobId), "candidates");
  fs.mkdirSync(cacheDir, { recursive: true });
  const base = readBaseline(path.join(dirFor(rec.jobId), "baseline"));
  const out: Candidate[] = [];
  for (let i = 0; i <= completed; i++) {
    const id = `cand_${rec.operationId}_${String(i).padStart(4, "0")}`;
    const cache = path.join(cacheDir, `${id}.json`);
    let j = readJson<any>(cache, null);
    if (!j) {
      const r = await execQuiet("azd", ["ai", "agent", "optimize", "status", rec.operationId!, "--candidate", id, "--output", "json", "--no-prompt"]);
      j = tryJson(r.out);
      if (j?.status === "completed") writeJson(cache, j);
    }
    if (!j) continue;
    const ev = j.evaluation ?? {};
    const mutations: any[] = j.output?.mutations ?? [];
    const changes: Candidate["changes"] = {};
    for (const m of mutations) {
      if (m.type === "instructions" && typeof m.value === "string") changes.instructions = { before: base.instructions, after: m.value.trim() };
      else if (m.type === "model" && typeof m.value === "string") changes.model = { before: base.model, after: m.value };
      else if (m.type === "tools" && Array.isArray(m.value)) {
        changes.tools = m.value
          .map((t: any) => ({ name: t.function?.name, after: t.function?.description ?? "", before: base.tools.find((b) => b.name === t.function?.name)?.description ?? "" }))
          .filter((t: any) => t.name && t.after !== t.before);
      }
    }
    const prev = rec.candidates.find((c) => c.id === id);
    out.push({
      id,
      label: i === 0 ? "Baseline" : `Candidate ${i}`,
      isBaseline: i === 0,
      score: typeof ev.score === "number" ? ev.score : null,
      scores: ev.evaluator_scores ?? {},
      avgLatencyMs: ev.avg_latency_ms,
      costPerTask: ev.candidate_cost?.estimated_cost_per_task,
      tokens: tokensFrom(ev),
      strategies: mutations.map((m) => m.type),
      changes,
      deployedVersion: prev?.deployedVersion,
      holdoutRunId: prev?.holdoutRunId,
    });
  }
  return out;
}

export async function resumeOptimization(jobId: string, api: TaskApi): Promise<OptimizeRecord> {
  const rec = getOptimization(jobId);
  if (!rec?.operationId) throw new Error("Optimization record has no operation id.");
  api.log(`Re-attaching to optimization ${rec.operationId}`);
  return pollOptimization(rec, api);
}

// `azd deploy` has already succeeded when this runs. A new version normally appears within seconds;
// if the content was identical no new version is created, so fall back to the current latest version.
async function waitForNewVersion(previous: number, api: TaskApi): Promise<string> {
  let latest = (await listAgentVersions())[0];
  for (let i = 0; i < 12; i++) {
    if (latest && Number(latest.version) > previous && latest.status === "active") return latest.version;
    if (latest && Number(latest.version) > previous) api.log(`Waiting for agent v${latest.version} to become active (${latest.status})...`);
    await new Promise((r) => setTimeout(r, 10000));
    latest = (await listAgentVersions())[0];
  }
  if (!latest) throw new Error("Could not read the deployed agent version.");
  api.log(`No newer agent version was created (identical content); using v${latest.version}.`);
  return latest.version;
}

function restore(src: string, dest: string): void {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(src, dest, { recursive: true });
}

// `optimize apply` writes a candidate directory under .agent_configs/ AND sets OPTIMIZATION_CANDIDATE_ID in
// azure.yaml, so the agent's deployable state is both of those.
const CONFIGS_DIR = path.join(AGENT_SRC_DIR, ".agent_configs");
const AZURE_YAML = path.join(AGENT_DIR, "azure.yaml");

function snapshotState(dest: string): void {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  fs.cpSync(CONFIGS_DIR, path.join(dest, "configs"), { recursive: true });
  fs.copyFileSync(AZURE_YAML, path.join(dest, "azure.yaml"));
}

function restoreState(src: string): void {
  restore(path.join(src, "configs"), CONFIGS_DIR);
  fs.copyFileSync(path.join(src, "azure.yaml"), AZURE_YAML);
}

// Hosted code agents can't be deployed through the optimize API, so apply the candidate to the source and azd deploy it.
async function applyAndDeploy(cand: Candidate, api: TaskApi): Promise<string> {
  const ctx = getCtx();
  await execStep(api, "azd", ["ai", "agent", "optimize", "apply", "--candidate", cand.id, "--agent", ctx.agentName, "--no-prompt"]);
  const before = Number((await listAgentVersions())[0]?.version ?? 0);
  await execStep(api, "azd", ["deploy", ctx.agentName, "--no-prompt"]);
  return waitForNewVersion(before, api);
}

// Step 12 (evaluation half): deploy each candidate as an agent version and run the same eval on the holdout split.
export async function evaluateCandidates(jobId: string, candidateIds: string[] | undefined, datasetVersion: number, split: "holdout" | "full", api: TaskApi) {
  const rec = getOptimization(jobId);
  if (!rec) throw new Error("Optimization record not found.");
  const targets = rec.candidates.filter((c) => !c.isBaseline && (!candidateIds?.length || candidateIds.includes(c.id)));
  if (!targets.length) throw new Error("No candidates to evaluate. Wait for the optimization to finish.");
  const keep = path.join(dirFor(jobId), "pre-evaluate");
  snapshotState(keep);
  const runs: string[] = [];
  try {
    for (const cand of targets) {
      api.log(`--- ${cand.label}: applying to the local source and deploying as a new agent version`);
      restoreState(keep);
      cand.deployedVersion = await applyAndDeploy(cand, api);
      save(rec);
      api.log(`--- ${cand.label}: evaluating agent v${cand.deployedVersion} on the ${split} split`);
      const run = await runEvaluation(
        {
          label: `${cand.label} (agent v${cand.deployedVersion})`,
          kind: "candidate",
          datasetName: rec.options.datasetName,
          datasetVersion,
          split,
          builtins: rec.options.builtins,
          includeRubric: rec.options.includeRubric,
          judgeModel: rec.options.evalModel,
        },
        api
      );
      cand.holdoutRunId = run.runId;
      save(rec);
      runs.push(run.runId);
    }
  } finally {
    // Never leave the live agent on an unreviewed candidate: restore the baseline source and redeploy it.
    restoreState(keep);
  }
  const before = Number((await listAgentVersions())[0]?.version ?? 0);
  await execStep(api, "azd", ["deploy", getCtx().agentName, "--no-prompt"]);
  const restored = await waitForNewVersion(before, api);
  api.log(`Baseline configuration restored as the live version (agent v${restored}). Promote a winner to make it live.`);
  return { runs, restoredVersion: restored };
}

// Step 6: apply one candidate to the local source and deploy it as a new agent version. The candidate stays live until
// rollbackToBaseline runs, so step 7 can evaluate the deployed version.
export async function deployCandidate(jobId: string, candidateId: string, api: TaskApi): Promise<{ version: string }> {
  const rec = getOptimization(jobId);
  const cand = rec?.candidates.find((c) => c.id === candidateId);
  if (!rec || !cand) throw new Error("Candidate not found.");
  const keep = path.join(dirFor(jobId), "pre-deploy");
  if (!fs.existsSync(keep)) snapshotState(keep);
  restoreState(keep);
  cand.deployedVersion = await applyAndDeploy(cand, api);
  save(rec);
  api.log(`${cand.label} is deployed as agent v${cand.deployedVersion}.`);
  return { version: cand.deployedVersion };
}

// Restores the baseline source (from the snapshot taken before the first deploy) and redeploys it.
export async function rollbackToBaseline(jobId: string, api: TaskApi): Promise<{ version: string }> {
  const keep = path.join(dirFor(jobId), "pre-deploy");
  if (!fs.existsSync(keep)) throw new Error("Nothing to roll back: no candidate was deployed from this optimization.");
  restoreState(keep);
  const before = Number((await listAgentVersions())[0]?.version ?? 0);
  await execStep(api, "azd", ["deploy", getCtx().agentName, "--no-prompt"]);
  const version = await waitForNewVersion(before, api);
  api.log(`Baseline restored as the live version (agent v${version}).`);
  return { version };
}

function diffState(pre: string): FileDiff[] {
  const files: FileDiff[] = [];
  const walk = (dir: string): string[] =>
    fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)])) : [];
  const rel = (p: string, base: string) => path.relative(base, p).replace(/\\/g, "/");
  const after = walk(CONFIGS_DIR).map((p) => rel(p, CONFIGS_DIR));
  const before = walk(path.join(pre, "configs")).map((p) => rel(p, path.join(pre, "configs")));
  for (const f of new Set([...after, ...before])) {
    const a = fs.existsSync(path.join(CONFIGS_DIR, f)) ? fs.readFileSync(path.join(CONFIGS_DIR, f), "utf8") : "";
    const b = fs.existsSync(path.join(pre, "configs", f)) ? fs.readFileSync(path.join(pre, "configs", f), "utf8") : "";
    if (a !== b) files.push({ path: `agent/src/support-agent/.agent_configs/${f}`, before: b, after: a });
  }
  const ya = fs.readFileSync(AZURE_YAML, "utf8");
  const yb = fs.readFileSync(path.join(pre, "azure.yaml"), "utf8");
  if (ya !== yb) files.push({ path: "agent/azure.yaml", before: yb, after: ya });
  return files;
}

// Final step: apply the winner to the local source, redeploy with azd, re-evaluate on the holdout split.
export async function promoteCandidate(jobId: string, candidateId: string, datasetVersion: number, api: TaskApi) {
  const rec = getOptimization(jobId);
  const cand = rec?.candidates.find((c) => c.id === candidateId);
  if (!rec || !cand) throw new Error("Candidate not found.");
  const ctx = getCtx();
  const pre = path.join(dirFor(jobId), "pre-promote");
  snapshotState(pre);

  await execStep(api, "azd", ["ai", "agent", "optimize", "apply", "--candidate", cand.id, "--agent", ctx.agentName, "--no-prompt"]);
  const files = diffState(pre);
  api.log(`Applied ${cand.label} locally. Changed files: ${files.map((f) => f.path).join(", ") || "(none)"}`);

  const before = Number((await listAgentVersions())[0]?.version ?? 0);
  await execStep(api, "azd", ["deploy", ctx.agentName, "--no-prompt"]);
  const version = await waitForNewVersion(before, api);
  api.log(`Agent v${version} is active. Running the post-deploy regression evaluation...`);
  const run = await runEvaluation(
    {
      label: `promoted ${cand.label} (agent v${version})`,
      kind: "post-deploy",
      datasetName: rec.options.datasetName,
      datasetVersion,
      split: "holdout",
      builtins: rec.options.builtins,
      includeRubric: rec.options.includeRubric,
      judgeModel: rec.options.evalModel,
    },
    api
  );
  rec.promotion = { candidateId: cand.id, version, runId: run.runId, files, at: new Date().toISOString() };
  save(rec);
  return rec.promotion;
}
