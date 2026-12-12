import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AGENT_DIR, dirs, readJson, writeJson } from "./paths.js";
import { listTurns, type TraceTurn } from "./traces.js";
import { getWorkload, listWorkloads, type Expectation } from "./workload.js";
import { execStep } from "./azd.js";
import { foundryFetch } from "./foundry.js";
import { getCtx } from "./env.js";
import type { TaskApi } from "./jobs.js";

export type CandidateStatus = "pending" | "accepted" | "rejected";
// legacy = built by the earlier KQL harvest and manual curation; synthetic / synthetic+traces = Foundry data generation.
export type DatasetMode = "legacy" | "synthetic" | "synthetic+traces";

export interface Candidate {
  id: string; // trace operation id
  timestamp: string;
  question: string;
  answer: string;
  tools: string[];
  durationMs: number;
  version: string;
  responseId: string;
  success: boolean;
  toolErrors: number;
  category?: string;
  persona?: string;
  expect?: Expectation;
  groundTruth: string;
  flags: string[];
  suggested: "accept" | "reject";
  status: CandidateStatus;
}

export interface DatasetVersion {
  version: number;
  createdAt: string;
  count: number;
  holdoutCount: number;
  file: string; // relative to agent/evals
  holdoutFile: string;
  optimizeFile: string;
  categories: Record<string, number>;
  lineage: { operationIds: string[]; sourceHours?: number; parent?: number };
  note?: string;
  mode?: DatasetMode;
  generator?: string;
  jobId?: string;
}

interface Manifest {
  datasets: Record<string, { versions: DatasetVersion[] }>;
}

const candidatesFile = path.join(dirs.datasets, "candidates.json");
const manifestFile = path.join(dirs.datasets, "manifest.json");
export const EVALS_DIR = path.join(AGENT_DIR, "evals");
export const DEFAULT_DATASET = "support-agent-curated";

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export function loadCandidates(): Candidate[] {
  return readJson<Candidate[]>(candidatesFile, []);
}

function saveCandidates(c: Candidate[]): void {
  writeJson(candidatesFile, c);
}

function workloadIndex() {
  const byResponse = new Map<string, { category: string; persona: string; expect: Expectation }>();
  const byPrompt = new Map<string, { category: string; persona: string; expect: Expectation }>();
  for (const w of listWorkloads()) {
    const full = getWorkload(w.id);
    if (!full) continue;
    for (const r of full.records) {
      const v = { category: r.category, persona: r.persona, expect: r.expect };
      if (r.reply?.responseId) byResponse.set(r.reply.responseId, v);
      byPrompt.set(norm(r.prompt), v);
    }
  }
  return { byResponse, byPrompt };
}

function flagsFor(t: TraceTurn, expect: Expectation | undefined, p90: number): string[] {
  const flags: string[] = [];
  if (!t.success) flags.push("failed-request");
  if (t.toolErrors > 0) flags.push("tool-error");
  if (!t.answer.trim()) flags.push("no-answer");
  if (t.durationMs > p90) flags.push("slow");
  if (expect) {
    const missingTool = expect.tools.filter((x) => !t.tools.includes(x));
    if (missingTool.length) flags.push("missing-expected-tool");
    const ans = t.answer.toLowerCase();
    if (expect.mustMention.length && !expect.mustMention.every((m) => ans.includes(m.toLowerCase()))) flags.push("missing-expected-fact");
    if (expect.mustNotMention.some((m) => ans.includes(m.toLowerCase()))) flags.push("forbidden-content");
    if (expect.tools.length === 0 && t.tools.length > 0 && !/refund|discount|prompt|card/i.test(t.question)) flags.push("unnecessary-tool-call");
  }
  return flags;
}

export interface HarvestOptions {
  hours: number;
  max: number;
  version?: string;
  // Archive the current review queue first so the new dataset version starts clean.
  fresh?: boolean;
}

const PER_CATEGORY_CAP = 16;

// Moves the current review queue aside; its decisions stay on disk but no longer affect de-duplication.
export function archiveCandidates(): number {
  const all = loadCandidates();
  if (all.length) writeJson(path.join(dirs.datasets, `candidates.archive-${Date.now()}.json`), all);
  saveCandidates([]);
  return all.length;
}

// Step 5: turn production traces into dataset candidates. Nothing is committed to a dataset here.
export async function harvest(opts: HarvestOptions, log: (s: string) => void): Promise<{ added: number; total: number; duplicates: number }> {
  if (opts.fresh) log(`Archived ${archiveCandidates()} previous candidates; starting from a clean review queue.`);
  log(`Querying Application Insights for the last ${opts.hours}h (max ${opts.max} turns)...`);
  let turns = await listTurns(opts.hours, opts.max);
  if (opts.version) turns = turns.filter((t) => t.version === opts.version);
  log(`Found ${turns.length} agent turns in traces.`);
  const idx = workloadIndex();
  const durations = turns.map((t) => t.durationMs).sort((a, b) => a - b);
  const p90 = durations.length ? durations[Math.floor(durations.length * 0.9)] : Infinity;

  const existing = loadCandidates();
  const known = new Map(existing.map((c) => [c.id, c]));
  const seenQuestions = new Set(existing.map((c) => norm(c.question)));
  let added = 0;
  let duplicates = 0;
  const perCategory: Record<string, number> = {};
  for (const c of existing) if (c.suggested === "accept") perCategory[c.category ?? "other"] = (perCategory[c.category ?? "other"] ?? 0) + 1;

  for (const t of [...turns].reverse()) {
    if (!t.question.trim() || known.has(t.operationId)) continue;
    const q = norm(t.question);
    if (seenQuestions.has(q)) {
      duplicates++;
      continue;
    }
    seenQuestions.add(q);
    const meta = idx.byResponse.get(t.responseId) ?? idx.byPrompt.get(q);
    const flags = flagsFor(t, meta?.expect, p90);
    if (!meta) flags.push("unlabeled-traffic");
    const cat = meta?.category ?? "other";
    const hard = flags.some((f) => f !== "slow" && f !== "unlabeled-traffic");
    // Suggest a balanced, labeled set: hard cases always, otherwise up to PER_CATEGORY_CAP per category.
    // Unlabeled traffic (no scenario expectation) and empty answers (e.g. content-filtered) are suggested for rejection.
    const usable = !!meta && !flags.includes("no-answer");
    const suggestAccept = usable && (hard || (perCategory[cat] ?? 0) < PER_CATEGORY_CAP);
    if (suggestAccept) perCategory[cat] = (perCategory[cat] ?? 0) + 1;
    known.set(t.operationId, {
      id: t.operationId,
      timestamp: t.timestamp,
      question: t.question,
      answer: t.answer,
      tools: t.tools,
      durationMs: t.durationMs,
      version: t.version,
      responseId: t.responseId,
      success: t.success,
      toolErrors: t.toolErrors,
      category: meta?.category,
      persona: meta?.persona,
      expect: meta?.expect,
      groundTruth: meta?.expect?.behavior ?? "",
      flags,
      suggested: suggestAccept ? "accept" : "reject",
      status: "pending",
    });
    added++;
  }
  const all = [...known.values()].sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  saveCandidates(all);
  log(`Added ${added} new candidates (${duplicates} duplicates skipped). ${all.length} candidates in the review queue.`);
  return { added, total: all.length, duplicates };
}

export function updateCandidate(id: string, patch: Partial<Pick<Candidate, "status" | "question" | "groundTruth">>): Candidate | undefined {
  const all = loadCandidates();
  const c = all.find((x) => x.id === id);
  if (!c) return undefined;
  if (patch.status) c.status = patch.status;
  if (typeof patch.question === "string") c.question = patch.question;
  if (typeof patch.groundTruth === "string") c.groundTruth = patch.groundTruth;
  saveCandidates(all);
  return c;
}

export function bulkUpdate(ids: string[] | "suggested", status: CandidateStatus): number {
  const all = loadCandidates();
  let n = 0;
  for (const c of all) {
    const hit = ids === "suggested" ? c.status === "pending" : ids.includes(c.id);
    if (!hit) continue;
    c.status = ids === "suggested" ? (c.suggested === "accept" ? "accepted" : "rejected") : status;
    n++;
  }
  saveCandidates(all);
  return n;
}

export function loadManifest(): Manifest {
  return readJson<Manifest>(manifestFile, { datasets: {} });
}

function isHoldout(id: string): boolean {
  return crypto.createHash("sha1").update(id).digest()[0] % 10 < 3; // stable ~30% holdout
}

export interface SplitOptions {
  // Optional caps. Smaller splits make optimization and evaluation much faster; rows are picked round-robin per
  // category so every scenario type stays represented.
  optimizeRows?: number;
  holdoutRows?: number;
}

type DatasetRow = { id: number; query: string; ground_truth?: string; description: string; category: string; persona?: string; expected_tools?: string[]; candidate_response?: string; source_operation_id: string };

function pickStratified(rows: DatasetRow[], cap?: number): DatasetRow[] {
  if (!cap || rows.length <= cap) return rows;
  const groups = new Map<string, DatasetRow[]>();
  for (const r of [...rows].sort((a, b) => crypto.createHash("sha1").update(a.source_operation_id).digest("hex").localeCompare(crypto.createHash("sha1").update(b.source_operation_id).digest("hex")))) {
    groups.set(r.category, [...(groups.get(r.category) ?? []), r]);
  }
  const picked: DatasetRow[] = [];
  const lists = [...groups.values()];
  for (let i = 0; picked.length < cap && lists.some((l) => l.length > i); i++) {
    for (const l of lists) if (l[i] && picked.length < cap) picked.push(l[i]);
  }
  return picked;
}

// Step 6 (legacy KQL harvest): freeze the accepted candidates as a new immutable dataset version.
export function createVersion(name: string, note: string | undefined, sourceHours?: number, split: SplitOptions = {}): DatasetVersion {
  const accepted = loadCandidates().filter((c) => c.status === "accepted");
  if (accepted.length < 5) throw new Error(`Accept at least 5 candidates before creating a dataset version (currently ${accepted.length}).`);
  const all: DatasetRow[] = accepted.map((c, i) => ({
    id: i + 1,
    query: c.question,
    ground_truth: c.groundTruth || undefined,
    description: c.expect?.behavior ?? c.groundTruth ?? "",
    category: c.category ?? "other",
    persona: c.persona,
    expected_tools: c.expect?.tools,
    source_operation_id: c.id,
  }));
  return freezeRows(name, all, note, { sourceHours, mode: "legacy" }, split);
}

interface FreezeExtra {
  sourceHours?: number;
  mode?: DatasetMode;
  generator?: string;
  jobId?: string;
}

// Writes the full / optimize / holdout files for a set of rows and records the version in the manifest.
function freezeRows(name: string, all: DatasetRow[], note: string | undefined, extra: FreezeExtra, split: SplitOptions): DatasetVersion {
  const manifest = loadManifest();
  const entry = (manifest.datasets[name] ??= { versions: [] });
  const version = (entry.versions.at(-1)?.version ?? 0) + 1;
  const small = all.length < 10;
  const holdoutRows = pickStratified(small ? all : all.filter((r) => isHoldout(r.source_operation_id)), split.holdoutRows);
  const optimizeRows = pickStratified(small ? all : all.filter((r) => !isHoldout(r.source_operation_id)), split.optimizeRows);
  // The "full" set is exactly the rows of both splits, renumbered, so a full evaluation never includes dropped rows.
  const rows = small ? all : [...optimizeRows, ...holdoutRows].map((r, i) => ({ ...r, id: i + 1 }));
  const dir = path.join(EVALS_DIR, "datasets");
  fs.mkdirSync(dir, { recursive: true });
  const base = `${name}.v${version}`;
  const write = (suffix: string, r: unknown[]) => {
    const f = path.join(dir, `${base}${suffix}.jsonl`);
    fs.writeFileSync(f, r.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
    return `./datasets/${path.basename(f)}`;
  };
  const categories: Record<string, number> = {};
  for (const r of rows) categories[r.category] = (categories[r.category] ?? 0) + 1;
  const v: DatasetVersion = {
    version,
    createdAt: new Date().toISOString(),
    count: rows.length,
    holdoutCount: holdoutRows.length,
    file: write("", rows),
    holdoutFile: write(".holdout", holdoutRows),
    optimizeFile: write(".optimize", optimizeRows),
    categories,
    lineage: { operationIds: rows.map((r) => r.source_operation_id), sourceHours: extra.sourceHours, parent: entry.versions.at(-1)?.version },
    note,
    mode: extra.mode,
    generator: extra.generator,
    jobId: extra.jobId,
  };
  entry.versions.push(v);
  writeJson(manifestFile, manifest);
  return v;
}

export interface GenerateOptions {
  mode: "A" | "B";
  maxSamples: number;
  generationModel: string;
  instruction: string;
}

export const DEFAULT_GENERATION_INSTRUCTION =
  "Contoso Outdoor customer support agent that answers questions about order status, return eligibility and store policies (returns, shipping, warranty, price-match) and can escalate to a human. " +
  "Tools: lookup_order, check_return_eligibility, search_policy, escalate_to_human.";

// Step 2: Foundry data generation builds a versioned dataset. Mode A synthesizes from an instruction describing the agent
// (`azd ai eval generate --dataset --from prompt`). Mode B adds the agent's production traces to the Mode A dataset.
export async function generateDataset(o: GenerateOptions, api: TaskApi): Promise<DatasetVersion> {
  if (o.mode === "B") return generateWithTraces(o, api);
  const agent = getCtx().agentName;
  const genName = `${agent}-synthetic`;
  api.log("Mode A: synthetic only");
  await execStep(api, "azd", [
    "ai", "eval", "generate", "--dataset", "--from", "prompt",
    "--target", agent,
    "--agent-instruction", o.instruction,
    "--generation-model", o.generationModel,
    "--max-samples", String(o.maxSamples),
    "--dataset-name", genName,
    "--evaluation-level", "turn",
    "--path", "./evals",
    "--output-dir", "datasets",
    "--force",
    "--no-prompt",
  ]);
  const generated = readDatasetRows(`./datasets/${genName}.jsonl`);
  if (!generated.length) throw new Error(`Data generation returned no rows for ${genName}.`);
  const rows: DatasetRow[] = generated.map((r, i) => ({
    id: i + 1,
    query: String(r.query ?? ""),
    ground_truth: typeof r.description === "string" ? r.description : undefined,
    description: typeof r.description === "string" ? r.description : "",
    category: "synthetic",
    candidate_response: typeof r.candidate_response === "string" ? r.candidate_response : undefined,
    source_operation_id: `${genName}-${r.id ?? i + 1}`,
  }));
  const v = freezeRows(DEFAULT_DATASET, rows, `Foundry data generation, mode A (${genName})`, { mode: "synthetic", generator: "azd ai eval generate --dataset --from prompt", jobId: api.job.id }, {});
  api.log(`Dataset ${DEFAULT_DATASET} v${v.version}: ${v.count} rows (${v.count - v.holdoutCount} optimize / ${v.holdoutCount} holdout).`);
  return v;
}

// Text of the last user message in a trace-based row's `query` (a list of chat messages).
function lastUserText(query: unknown): string {
  if (typeof query === "string") return query;
  const msgs = Array.isArray(query) ? (query as { role?: string; content?: unknown }[]) : [];
  const user = [...msgs].reverse().find((m) => m.role === "user");
  const c = user?.content;
  if (typeof c === "string") return c;
  return Array.isArray(c) ? c.map((p: { text?: string }) => p.text ?? "").join(" ").trim() : "";
}

function responseText(response: unknown): string {
  return (Array.isArray(response) ? (response as { content?: { text?: string }[] }[]) : [])
    .flatMap((m) => (Array.isArray(m.content) ? m.content.map((p) => p.text ?? "") : []))
    .join(" ")
    .trim();
}

// Mode B: the service converts the agent's traces from the last week into test cases (the same request as the SDK's
// begin_create_generation_job with a TracesDataGenerationJobSource), then the rows are added to the Mode A dataset.
async function generateWithTraces(o: GenerateOptions, api: TaskApi): Promise<DatasetVersion> {
  const agent = getCtx().agentName;
  const genName = `${agent}-traces`;
  const parent = loadManifest().datasets[DEFAULT_DATASET]?.versions.filter((v) => v.mode === "synthetic").at(-1);
  if (!parent) throw new Error("Run Mode A first: Mode B adds production traces to the synthetic dataset.");

  const end = Math.floor(Date.now() / 1000);
  const body = {
    name: genName,
    scenario: "evaluation",
    sources: [{ type: "traces", agent_name: agent, start_time: end - 7 * 86400, end_time: end }],
    generation_configuration: { type: "traces", max_samples: o.maxSamples, redact_private_content: true },
  };
  api.log("Mode B: synthetic + production traces");
  api.log(`POST /data_generation_jobs  (SDK: project_client.datasets.begin_create_generation_job)`);
  api.log(JSON.stringify(body));
  const job = await foundryFetch<{ id: string }>("/data_generation_jobs", { body });
  api.log(`Data generation job: ${job.id}`);
  let status = "queued";
  let result: { result?: { outputs?: { name?: string; version?: string }[]; generated_samples?: number }; error?: unknown } = {};
  for (let i = 0; i < 90 && !["succeeded", "failed", "cancelled"].includes(status); i++) {
    await new Promise((r) => setTimeout(r, 10000));
    const j = await foundryFetch<{ status: string } & typeof result>(`/data_generation_jobs/${job.id}`, { retries: 1 });
    if (j.status !== status) api.log(`status=${j.status}`);
    status = j.status;
    result = j;
  }
  if (status !== "succeeded") throw new Error(`Data generation job ${job.id} ended with status ${status}: ${JSON.stringify(result.error ?? {})}`);
  const out = result.result?.outputs?.[0];
  if (!out?.name) throw new Error("The data generation job returned no dataset.");
  api.log(`Generated ${result.result?.generated_samples ?? "?"} test cases from traces: dataset ${out.name} v${out.version}`);

  const file = `./datasets/${genName}.jsonl`;
  await execStep(api, "azd", ["ai", "eval", "dataset", "download", out.name, "--version", String(out.version), "--output-file", `./evals/datasets/${genName}.jsonl`, "--force", "--no-prompt"]);
  const fromTraces: DatasetRow[] = readDatasetRows(file).map((r, i) => ({
    id: 0,
    query: lastUserText(r.query),
    description: "Test case generated from a production trace.",
    category: "traces",
    candidate_response: responseText(r.response),
    source_operation_id: `${genName}-${r.id ?? i + 1}`,
  }));
  const base = readDatasetRows(parent.file) as unknown as DatasetRow[];
  const seen = new Set(base.map((r) => norm(r.query)));
  const added = fromTraces.filter((r) => r.query && !seen.has(norm(r.query)));
  const rows = [...base, ...added].map((r, i) => ({ ...r, id: i + 1 }));
  api.log(`Merged ${added.length} trace-based test cases into dataset v${parent.version} (${base.length} synthetic rows).`);
  const v = freezeRows(DEFAULT_DATASET, rows, `Dataset v${parent.version} plus production traces (${genName})`, { mode: "synthetic+traces", generator: "Foundry data generation job (traces source) + azd ai eval dataset download", jobId: api.job.id }, {});
  api.log(`Dataset ${DEFAULT_DATASET} v${v.version}: ${v.count} rows (${v.count - v.holdoutCount} optimize / ${v.holdoutCount} holdout).`);
  return v;
}

export function readDatasetRows(file: string): Record<string, unknown>[] {
  const f = path.join(EVALS_DIR, file);
  if (!fs.existsSync(f)) return [];
  return fs
    .readFileSync(f, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}
