import path from "node:path";
import { dirs, readJson, writeJson } from "./paths.js";
import { getRun, type EvalRunResult, type ItemResult } from "./evals.js";
import { llmText } from "./foundry.js";

export interface FailureCluster {
  id: string;
  title: string;
  description: string;
  rootCause: string;
  suggestedFix: "instructions" | "tool_descriptions" | "model" | "dataset" | "other";
  itemIds: (string | number)[];
  evaluators: string[];
  categories: string[];
  examples: { id: string | number; query: string; answer: string; reasons: string[] }[];
}

export interface RunAnalysis {
  runId: string;
  generatedAt: string;
  method: "llm" | "heuristic";
  fallbackReason?: string;
  quality: { passRate: number; qualityIndex: number; perEvaluator: EvalRunResult["perEvaluator"]; errored: number; blocked: number };
  performance: { avgLatencyMs: number; p95LatencyMs: number; avgToolCalls: number; avgAnswerChars: number };
  byCategory: { category: string; total: number; passed: number; passRate: number; avgLatencyMs: number }[];
  clusters: FailureCluster[];
}

const failing = (i: ItemResult) => !i.errored && !i.blocked && !i.passedAll;
const failedEvaluators = (i: ItemResult) => Object.entries(i.scores).filter(([, s]) => s.passed === false).map(([n]) => n);
const reasons = (i: ItemResult) =>
  Object.entries(i.scores)
    .filter(([, s]) => s.passed === false && s.reason)
    .map(([n, s]) => `${n}: ${String(s.reason).slice(0, 260)}`);

function heuristicClusters(items: ItemResult[]): FailureCluster[] {
  const groups = new Map<string, ItemResult[]>();
  for (const i of items.filter(failing)) {
    const key = `${i.category ?? "other"}|${failedEvaluators(i).sort().join("+")}`;
    groups.set(key, [...(groups.get(key) ?? []), i]);
  }
  return [...groups.entries()]
    .sort((a, b) => b[1].length - a[1].length)
    .slice(0, 8)
    .map(([key, rows], n) => {
      const [cat, evs] = key.split("|");
      return {
        id: `c${n + 1}`,
        title: `${cat}: failing ${evs.replace(/\+/g, ", ")}`,
        description: `${rows.length} rows in category "${cat}" failed ${evs.replace(/\+/g, " and ")}.`,
        rootCause: "Not analyzed (heuristic grouping by category and failing evaluators).",
        suggestedFix: "instructions" as const,
        itemIds: rows.map((r) => r.id),
        evaluators: evs.split("+"),
        categories: [cat],
        examples: rows.slice(0, 3).map((r) => ({ id: r.id, query: r.query, answer: r.answer.slice(0, 300), reasons: reasons(r) })),
      };
    });
}

function parseJson(text: string): any {
  const cleaned = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  return JSON.parse(cleaned.slice(start, end + 1));
}

async function llmClusters(run: EvalRunResult, model: string): Promise<FailureCluster[]> {
  const rows = run.items.filter(failing).slice(0, 45);
  if (!rows.length) return [];
  const payload = rows.map((i) => ({
    id: i.id,
    category: i.category,
    query: i.query,
    answer: i.answer.slice(0, 320),
    tools_called: i.tools,
    failed_evaluators: failedEvaluators(i),
    judge_reasons: reasons(i),
  }));
  const prompt = `You analyze failures of a customer-support AI agent (tools: lookup_order, check_return_eligibility, search_policy, escalate_to_human).
Cluster the failing evaluation rows below into at most 6 distinct failure modes. For each cluster give a short title, a one-sentence description, the most likely root cause in the agent's configuration, and the best fix target.
suggestedFix must be one of: "instructions" (system prompt), "tool_descriptions" (how tools are described to the model), "model" (model capability), "dataset" (bad or ambiguous test row), "other".
Every row id must appear in exactly one cluster.
Return ONLY JSON: {"clusters":[{"title":"","description":"","rootCause":"","suggestedFix":"","itemIds":[]}]}

Failing rows:
${JSON.stringify(payload)}`;
  const text = await llmText(prompt, model, "You are a precise evaluation analyst. Output valid JSON only.");
  const j = parseJson(text);
  const byId = new Map(run.items.map((i) => [String(i.id), i]));
  return (j.clusters ?? []).map((c: any, n: number): FailureCluster => {
    const members = (c.itemIds ?? []).map((id: any) => byId.get(String(id))).filter((x: ItemResult | undefined): x is ItemResult => !!x);
    return {
      id: `c${n + 1}`,
      title: String(c.title ?? `Cluster ${n + 1}`),
      description: String(c.description ?? ""),
      rootCause: String(c.rootCause ?? ""),
      suggestedFix: (["instructions", "tool_descriptions", "model", "dataset", "other"].includes(c.suggestedFix) ? c.suggestedFix : "other") as FailureCluster["suggestedFix"],
      itemIds: members.map((m: ItemResult) => m.id),
      evaluators: [...new Set(members.flatMap(failedEvaluators))] as string[],
      categories: [...new Set(members.map((m: ItemResult) => m.category ?? "other"))] as string[],
      examples: members.slice(0, 3).map((r: ItemResult) => ({ id: r.id, query: r.query, answer: r.answer.slice(0, 300), reasons: reasons(r) })),
    };
  });
}

export async function analyzeRun(runId: string, model: string, force = false): Promise<RunAnalysis> {
  const cache = path.join(dirs.results, `${runId}.analysis.json`);
  if (!force) {
    const cached = readJson<RunAnalysis | null>(cache, null);
    if (cached) return cached;
  }
  const run = getRun(runId);
  if (!run) throw new Error(`Run ${runId} not found.`);
  const cats = new Map<string, ItemResult[]>();
  for (const i of run.items) cats.set(i.category ?? "other", [...(cats.get(i.category ?? "other") ?? []), i]);
  const avg = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : 0);

  let clusters: FailureCluster[] = [];
  let method: RunAnalysis["method"] = "llm";
  let fallbackReason: string | undefined;
  try {
    clusters = await llmClusters(run, model);
    if (!clusters.length && run.items.some(failing)) throw new Error("model returned no clusters");
  } catch (e) {
    method = "heuristic";
    fallbackReason = e instanceof Error ? e.message : String(e);
    console.error("Failure clustering fell back to heuristic:", fallbackReason);
    clusters = heuristicClusters(run.items);
  }

  const analysis: RunAnalysis = {
    runId,
    generatedAt: new Date().toISOString(),
    method,
    fallbackReason,
    quality: { passRate: run.passRate, qualityIndex: run.qualityIndex, perEvaluator: run.perEvaluator, errored: run.counts.errored, blocked: run.counts.blocked },
    performance: {
      avgLatencyMs: run.avgLatencyMs,
      p95LatencyMs: run.p95LatencyMs,
      avgToolCalls: run.items.length ? +(run.items.reduce((a, i) => a + i.tools.length, 0) / run.items.length).toFixed(2) : 0,
      avgAnswerChars: avg(run.items.map((i) => i.answer.length)),
    },
    byCategory: [...cats.entries()]
      .map(([category, rows]) => ({
        category,
        total: rows.length,
        passed: rows.filter((r) => r.passedAll).length,
        passRate: rows.filter((r) => r.passedAll).length / rows.length,
        avgLatencyMs: avg(rows.map((r) => r.latencyMs ?? 0).filter(Boolean)),
      }))
      .sort((a, b) => a.passRate - b.passRate),
    clusters,
  };
  writeJson(cache, analysis);
  return analysis;
}
