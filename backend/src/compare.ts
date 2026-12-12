import { getRun, subsetRun, type EvalRunResult, type ItemResult, type RunIndexEntry } from "./evals.js";
import { loadManifest, readDatasetRows } from "./datasets.js";

export interface GateConfig {
  maxEvaluatorRegression: number; // absolute pass-rate drop allowed per evaluator
  maxRegressedRows: number;
  maxP95LatencyRatio: number;
}

export const DEFAULT_GATE: GateConfig = { maxEvaluatorRegression: 0.05, maxRegressedRows: 2, maxP95LatencyRatio: 1.5 };

const strip = ({ items: _i, ...rest }: EvalRunResult): RunIndexEntry => rest;

// When a candidate was evaluated on the holdout split, compare it with the baseline restricted to the same rows.
function alignBaseline(baseline: EvalRunResult, other: EvalRunResult): EvalRunResult {
  if (baseline.split === other.split || other.split === "full") return baseline;
  const v = loadManifest().datasets[other.datasetName]?.versions.find((x) => x.version === other.datasetVersion);
  if (!v) return baseline;
  const file = other.split === "holdout" ? v.holdoutFile : v.optimizeFile;
  const queries = new Set(readDatasetRows(file).map((r) => String(r.query)));
  return subsetRun(baseline, queries);
}

const rate = (items: ItemResult[]) => {
  const scored = items.filter((i) => !i.blocked && !i.errored);
  return scored.length ? scored.filter((i) => i.passedAll).length / scored.length : null;
};

export function compareRuns(ids: string[], gate: GateConfig = DEFAULT_GATE) {
  const base = getRun(ids[0]);
  if (!base) throw new Error(`Baseline run ${ids[0]} not found.`);
  const others = ids
    .slice(1)
    .map((id) => getRun(id))
    .filter((r): r is EvalRunResult => !!r);

  const results = others.map((o) => {
    const b = alignBaseline(base, o);
    const evaluatorNames = [...new Set([...b.perEvaluator.map((p) => p.name), ...o.perEvaluator.map((p) => p.name)])];
    const perEvaluator = evaluatorNames.map((name) => {
      const bs = b.perEvaluator.find((p) => p.name === name);
      const cs = o.perEvaluator.find((p) => p.name === name);
      // baseline/candidate/delta are normalized scores (0..1); passBaseline/passCandidate are pass rates.
      const bp = bs?.score ?? null;
      const cp = cs?.score ?? null;
      const pb = bs?.passRate ?? null;
      const pc = cs?.passRate ?? null;
      return {
        name,
        custom: !!(cs?.custom ?? bs?.custom),
        baseline: bp,
        candidate: cp,
        delta: bp !== null && cp !== null ? cp - bp : null,
        passBaseline: pb,
        passCandidate: pc,
        passDelta: pb !== null && pc !== null ? pc - pb : null,
      };
    });

    const bByQ = new Map(b.items.map((i) => [i.query, i]));
    const improvements: { id: string | number; query: string }[] = [];
    const regressions: { id: string | number; query: string }[] = [];
    const cats = new Map<string, { b: ItemResult[]; c: ItemResult[] }>();
    for (const c of o.items) {
      const bi = bByQ.get(c.query);
      if (!bi) continue;
      const cat = c.category ?? bi.category ?? "other";
      const e = cats.get(cat) ?? { b: [], c: [] };
      e.b.push(bi);
      e.c.push(c);
      cats.set(cat, e);
      if (bi.blocked || bi.errored || c.blocked || c.errored) continue;
      if (!bi.passedAll && c.passedAll) improvements.push({ id: c.id, query: c.query });
      if (bi.passedAll && !c.passedAll) regressions.push({ id: c.id, query: c.query });
    }
    const categoryDeltas = [...cats.entries()].map(([category, v]) => {
      const bp = rate(v.b);
      const cp = rate(v.c);
      return { category, baseline: bp, candidate: cp, delta: bp !== null && cp !== null ? cp - bp : null };
    });

    const reasons: string[] = [];
    const notes: string[] = [];
    const scoredRows = o.counts.total - o.counts.blocked - o.counts.errored;
    if (scoredRows < 30) notes.push(`Small sample (n=${scoredRows}): score differences under ~5 pp are within run-to-run noise. Add more curated rows in the next dataset version for tighter comparisons.`);
    // Compare only evaluators both runs have; otherwise an evaluator that one run skipped skews the index.
    const shared = perEvaluator.filter((p) => p.baseline !== null && p.candidate !== null);
    const mean = (xs: number[]) => (xs.length ? xs.reduce((a, x) => a + x, 0) / xs.length : null);
    const groupIndex = (pick: "baseline" | "candidate") => {
      const cust = mean(shared.filter((p) => p.custom).map((p) => p[pick] as number));
      const built = mean(shared.filter((p) => !p.custom).map((p) => p[pick] as number));
      return cust !== null && built !== null ? 0.5 * cust + 0.5 * built : (cust ?? built ?? 0);
    };
    const sharedBase = groupIndex("baseline");
    const sharedCand = groupIndex("candidate");
    const dQ = sharedCand - sharedBase;
    if (shared.length < perEvaluator.length) notes.push(`Score index compares the ${shared.length} evaluators both runs have (${shared.map((p) => p.name).join(", ")}).`);
    if (dQ < 0) reasons.push(`Score index dropped by ${(-dQ * 100).toFixed(1)} pp.`);
    for (const p of perEvaluator) if (p.delta !== null && p.delta < -gate.maxEvaluatorRegression) reasons.push(`${p.name} score regressed by ${(-p.delta * 100).toFixed(1)} pp (limit ${(gate.maxEvaluatorRegression * 100).toFixed(0)} pp).`);
    if (regressions.length > gate.maxRegressedRows) reasons.push(`${regressions.length} rows regressed (limit ${gate.maxRegressedRows}).`);
    // p95 over a small sample is just the slowest couple of rows, so fall back to the average below 30 rows.
    const latBase = scoredRows >= 30 ? b.p95LatencyMs : b.avgLatencyMs;
    const latCand = scoredRows >= 30 ? o.p95LatencyMs : o.avgLatencyMs;
    if (latBase && latCand > latBase * gate.maxP95LatencyRatio) reasons.push(`${scoredRows >= 30 ? "p95" : "Average"} latency is ${(latCand / latBase).toFixed(2)}x the baseline (limit ${gate.maxP95LatencyRatio}x).`);

    return {
      run: strip(o),
      alignedBaseline: strip(b),
      deltas: {
        qualityIndex: dQ,
        sharedBaselineIndex: sharedBase,
        sharedCandidateIndex: sharedCand,
        passRate: o.passRate - b.passRate,
        avgLatencyMs: o.avgLatencyMs - b.avgLatencyMs,
        p95LatencyMs: o.p95LatencyMs - b.p95LatencyMs,
        perEvaluator,
      },
      categoryDeltas,
      improvements,
      regressions,
      gate: { passed: reasons.length === 0, reasons },
      notes,
    };
  });

  const passing = results.filter((r) => r.gate.passed).sort((a, b) => b.run.qualityIndex - a.run.qualityIndex);
  return { baseline: strip(base), others: results, recommended: passing[0]?.run.runId ?? null, gateConfig: gate };
}
