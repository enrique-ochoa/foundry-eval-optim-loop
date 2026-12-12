import type { CSSProperties, ReactNode } from "react";
import type { AlertStatus, DatasetRow, EvalRunSummary, MonitoringSummary, OptimizationSummary, Rubric, StepOutput } from "../api";
import { bestCandidate, STEPS, type OutcomeData, type StepId } from "./data";
import {
  agentVersionUrl,
  compact,
  deployTimes,
  durationLabel,
  evaluatorLabel,
  foundryBase,
  foundryDatasetUrl,
  foundryEvalUrl,
  foundryUrls,
  hasPlaceholder,
  humanize,
  percent,
  percent1,
  versionFromUrl,
  when,
} from "./format";

interface ResourceLink {
  href: string;
  label: string;
}

const SYNTHETIC_DATASET = { name: "support-agent-synthetic", version: "1.0" };

// Mirrors the alert rule defined in infra/quality-alert.bicep.
const PUSH_ALERT = { checkEvery: "15 minutes", window: "2 hours", minResults: 30 };

function stepLinks(id: StepId, data: OutcomeData): ResourceLink[] {
  const outputs = data.outputs[id] ?? [];
  const urls = foundryUrls(outputs);
  const base = foundryBase(foundryUrls(Object.values(data.outputs).flat()));
  const agentUrl = foundryUrls(data.outputs.deploy ?? []).find((href) => href.includes("/build/agents/"));
  const best = bestCandidate(data.optimization);
  const links: ResourceLink[] = [];
  const add = (href: string | undefined, label: string) => href && links.push({ href, label });

  switch (id) {
    case "deploy":
      add(agentUrl, "Open agent in Foundry");
      break;
    case "deploy-optimized":
      if (agentUrl && best?.deployedVersion) add(agentVersionUrl(agentUrl, best.deployedVersion), `Open agent v${best.deployedVersion} in Foundry`);
      break;
    case "dataset":
      if (base) add(foundryDatasetUrl(base, SYNTHETIC_DATASET.name, SYNTHETIC_DATASET.version), "Open dataset in Foundry");
      break;
    case "rubric":
      if (base && data.baseline) add(foundryEvalUrl(base, data.baseline.evalId), "Open evaluation using this rubric");
      break;
    case "baseline":
      add(urls.find((href) => href.includes("/run/")) ?? urls.find((href) => href.includes("/build/evaluations/")), "Open evaluation in Foundry");
      break;
    case "optimize":
      add(urls.find((href) => href.includes("/optimization/")), "Open optimization in Foundry");
      break;
    case "evaluate-optimized":
      if (base && data.comparison) add(foundryEvalUrl(base, data.comparison.run.evalId, data.comparison.run.runId), "Open best candidate run");
      break;
    case "monitoring":
      if (base && data.monitoring?.state?.evalId) add(foundryEvalUrl(base, data.monitoring.state.evalId), "Open continuous evaluation");
      break;
    case "alert":
      if (base && data.monitoring?.state?.evalId && data.alert?.latest) {
        add(foundryEvalUrl(base, data.monitoring.state.evalId, data.alert.latest.runId), "Open latest evaluated run");
      }
      break;
    case "refresh":
      add(urls.find((href) => href.includes("/datasets/support-agent-traces/")), "Open trace dataset in Foundry");
      if (base) add(foundryDatasetUrl(base, SYNTHETIC_DATASET.name, SYNTHETIC_DATASET.version), "Open synthetic dataset in Foundry");
      break;
  }
  return links;
}

// Links to the recorded Foundry resources. When the recording still carries __PLACEHOLDER__ tokens (no local values file),
// the resource is private to the person who recorded it, so the link is shown disabled instead of leading to a broken page.
function ExternalLink({ href, className, children }: { href: string; className: string; children: ReactNode }) {
  if (hasPlaceholder(href)) {
    return (
      <span className={`${className} link-disabled`} title="This resource is private to the recorded environment. Add config/demo-values.local.json to enable the link.">
        {children}
      </span>
    );
  }
  return <a className={className} href={href} target="_blank" rel="noreferrer">{children}</a>;
}

function Pill({ tone, children }: { tone?: "ok" | "bad" | "info"; children: ReactNode }) {
  return <span className={`pill ${tone === "ok" ? "success-pill" : tone === "bad" ? "issue-pill" : ""}`}>{children}</span>;
}

function Kpi({ label, value, sub, tone }: { label: string; value: ReactNode; sub?: ReactNode; tone?: "good" }) {
  return (
    <div className="kpi">
      <span>{label}</span>
      <b className={tone === "good" ? "positive-delta" : undefined}>{value}</b>
      {sub && <small>{sub}</small>}
    </div>
  );
}

interface CompareColumn {
  label: string;
  sub?: string;
  badge?: string;
}

interface CompareRow {
  label: string;
  values: (number | null | undefined)[];
  format: (n: number) => string;
  better?: "higher" | "lower";
  // Formats the difference between the second and first column (used when the table shows a Change column).
  change?: (diff: number) => string;
}

const signed = (n: number, text: string) => `${n > 0 ? "+" : ""}${text}`;
const pp = (n: number) => signed(n, `${(n * 100).toFixed(1)} pp`);

// Side-by-side table. The best value of each row is shaded (higher is better for scores, lower for latency, tokens and cost).
function CompareTable({ columns, rows, highlight, showChange }: { columns: CompareColumn[]; rows: CompareRow[]; highlight?: number; showChange?: boolean }) {
  return (
    <div className="table-scroll">
      <table className="compare-table">
        <thead>
          <tr>
            <th>Metric</th>
            {columns.map((column, i) => (
              <th key={column.label} className={i === highlight ? "col-best" : undefined}>
                <span>{column.label}</span>
                {column.badge && <Pill tone="ok">{column.badge}</Pill>}
                {column.sub && <small>{column.sub}</small>}
              </th>
            ))}
            {showChange && <th>Change</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const present = row.values.filter((v): v is number => v != null);
            const target = row.better === "lower" ? Math.min(...present) : Math.max(...present);
            const hasBest = !!row.better && present.length > 1 && Math.min(...present) !== Math.max(...present);
            const [first, second] = row.values;
            const diff = first != null && second != null ? second - first : undefined;
            const good = diff != null && diff !== 0 && (row.better === "lower" ? diff < 0 : row.better === "higher" ? diff > 0 : false);
            const bad = diff != null && diff !== 0 && (row.better === "lower" ? diff > 0 : row.better === "higher" ? diff < 0 : false);
            return (
              <tr key={row.label}>
                <th scope="row">{row.label}</th>
                {row.values.map((value, i) => (
                  <td key={i} className={`${i === highlight ? "col-best" : ""} ${hasBest && value === target ? "cell-best" : ""}`}>
                    {value == null ? "—" : row.format(value)}
                  </td>
                ))}
                {showChange && (
                  <td className={good ? "change-good" : bad ? "change-bad" : undefined}>
                    {diff == null || !row.better ? "—" : row.change ? row.change(diff) : row.format(diff)}
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function AgentCard({ data, version }: { data: OutcomeData; version?: string }) {
  const agent = data.agent;
  if (!agent) return null;
  const type = agent.kind === "hosted" ? "Hosted agent" : agent.kind === "prompt" ? "Prompt agent" : "Agent";
  return (
    <div className="agent-card">
      <div className="agent-card-title">
        <b>{agent.name}</b>
        <Pill tone="info">{type}</Pill>
        {version && <span className="muted small">live version v{version}</span>}
      </div>
      {agent.description && <p className="muted small">{agent.description}</p>}
      <div className="agent-card-meta">
        {agent.kind === "hosted" && <span>Runs your code in a Foundry-hosted container{agent.runtime ? ` (${agent.runtime.replace("python_", "Python ").replace("_", ".")})` : ""}</span>}
        {agent.kind === "prompt" && <span>Defined by instructions, model and tools</span>}
        {agent.protocols.length > 0 && <span>Protocol: {agent.protocols.join(", ")}</span>}
      </div>
    </div>
  );
}

function EvaluatorsAdded({ run, data }: { run: EvalRunSummary; data: OutcomeData }) {
  const builtins = run.evaluators.filter((name) => name.startsWith("builtin."));
  const custom = run.evaluators.filter((name) => !name.startsWith("builtin."));
  const describe = (id: string) => data.evalOptions?.builtins.find((b) => b.id === id)?.description;
  return (
    <div className="evaluators-added">
      <b>Evaluators added to this evaluation</b>
      <div className="evaluator-groups">
        <div>
          <span className="item-label">Built-in ({builtins.length})</span>
          {builtins.map((id) => (
            <div className="evaluator-chip" key={id}>
              <b>{evaluatorLabel(id)}</b>
              {describe(id) && <small className="muted">{describe(id)}</small>}
            </div>
          ))}
        </div>
        <div>
          <span className="item-label">Custom ({custom.length})</span>
          {custom.map((name) => (
            <div className="evaluator-chip" key={name}>
              <b>{name}</b>
              <small className="muted">Weighted rubric generated in step 3</small>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function Scorecard({ run }: { run: EvalRunSummary }) {
  return (
    <div>
      <div className="scorecard-hero">
        <div className="score-ring" style={{ "--score": `${run.passRate * 100}%` } as CSSProperties}>
          <strong>{percent(run.passRate)}</strong>
          <span>pass rate</span>
        </div>
        <div className="scorecard-copy">
          <div className="kicker">Baseline result</div>
          <h4>{run.counts.passed} of {run.counts.total} cases passed</h4>
          <p className="muted">{run.counts.failed} failed · {run.counts.errored} errored · {run.counts.blocked} blocked</p>
        </div>
        <div className="quality-badge">
          <span>Quality index</span>
          <b>{percent(run.qualityIndex)}</b>
        </div>
      </div>
      <div className="kpi-grid kpi-grid-3">
        <Kpi label="Evaluators" value={run.perEvaluator.length} />
        <Kpi label="Avg. latency" value={`${(run.avgLatencyMs / 1000).toFixed(1)}s`} />
        <Kpi label="95th percentile" value={`${(run.p95LatencyMs / 1000).toFixed(1)}s`} />
      </div>
      <div className="evaluator-list">
        {run.perEvaluator.map((evaluator) => (
          <div className="evaluator-row" key={evaluator.name}>
            <div className="evaluator-name">{evaluatorLabel(evaluator.name)}</div>
            <div className="metric-track"><span style={{ width: percent(evaluator.passRate) }} /></div>
            <b>{percent(evaluator.passRate)}</b>
            <span className="muted small">{evaluator.pass}/{evaluator.scored} passed</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function DatasetItems({ rows, total, kind }: { rows: DatasetRow[]; total: number; kind: "synthetic" | "traces" }) {
  const shown = rows.slice(0, 3);
  if (!shown.length) return <p className="muted small">No dataset rows are available.</p>;
  return (
    <div className="item-list">
      {shown.map((row) => (
        <div className="item" key={row.id}>
          <div className="item-meta">
            <b>Row {row.id}</b>
            <Pill>{kind === "traces" ? "from production trace" : "synthetic"}</Pill>
          </div>
          <span className="item-label">Customer message</span>
          <p className="clamp clamp-2">{row.query}</p>
          <span className="item-label">{kind === "traces" ? "Agent response (from the trace)" : "Expected behavior"}</span>
          <p className="clamp clamp-3 muted">
            {kind === "traces" ? row.candidate_response || "No response recorded." : row.ground_truth ?? row.description ?? "No expected behavior recorded."}
          </p>
        </div>
      ))}
      <p className="muted small item-footer">Showing {shown.length} of {total} rows (partial view)</p>
    </div>
  );
}

function RubricCard({ rubric, outputs }: { rubric?: Rubric | null; outputs: StepOutput[] }) {
  if (!rubric) return <p className="muted small">No rubric is available.</p>;
  const published = outputs.flatMap((o) => o.lines).map((line) => /Registered evaluator (\S+) version (\d+)/.exec(line)).find(Boolean);
  const total = rubric.dimensions.reduce((sum, d) => sum + d.weight, 0);
  return (
    <div>
      <div className="rubric-head">
        <b>{rubric.name}</b>
        {published && <Pill tone="ok">published v{published[2]}</Pill>}
        <span className="muted small">{rubric.dimensions.length} weighted dimensions · pass threshold {percent(rubric.pass_threshold)}</span>
      </div>
      <div className="rubric-list">
        {rubric.dimensions.map((dimension) => (
          <div className="rubric-row" key={dimension.id}>
            <div className="rubric-row-head">
              <b>{humanize(dimension.id)}</b>
              {dimension.always_applicable && <Pill>always applies</Pill>}
              <span className="rubric-weight">weight {dimension.weight} · {percent(dimension.weight / total)}</span>
            </div>
            <div className="metric-track"><span style={{ width: percent(dimension.weight / total) }} /></div>
            <p className="clamp clamp-2 muted small">{dimension.description}</p>
          </div>
        ))}
      </div>
    </div>
  );
}

function CandidateComparison({ optimization }: { optimization?: OptimizationSummary }) {
  const candidates = optimization?.candidates ?? [];
  if (!candidates.length) return <p className="muted small">No candidate KPIs recorded.</p>;
  const baseline = candidates.find((c) => c.isBaseline);
  const best = bestCandidate(optimization);
  const columns: CompareColumn[] = candidates.map((c) => ({
    label: c.label,
    sub: c.isBaseline ? "reference" : c.strategies.join(" + "),
    badge: c.id === best?.id ? "best" : undefined,
  }));
  const evaluators = [...new Set(candidates.flatMap((c) => Object.keys(c.scores)))].sort();
  const rows: CompareRow[] = [
    { label: "Overall score", values: candidates.map((c) => c.score), format: percent1, better: "higher" },
    {
      label: "Change vs baseline",
      values: candidates.map((c) => (c.isBaseline || c.score == null || baseline?.score == null ? null : c.score - baseline.score)),
      format: pp,
      better: "higher",
    },
    ...evaluators.map((name): CompareRow => ({ label: `${evaluatorLabel(name)} score`, values: candidates.map((c) => c.scores[name]), format: percent1, better: "higher" })),
    { label: "Avg. latency", values: candidates.map((c) => c.avgLatencyMs), format: (n) => `${(n / 1000).toFixed(1)}s`, better: "lower" },
    { label: "Tokens consumed", values: candidates.map((c) => c.tokens?.total), format: compact, better: "lower" },
    { label: "Prompt tokens", values: candidates.map((c) => c.tokens?.prompt), format: compact },
    { label: "Completion tokens", values: candidates.map((c) => c.tokens?.completion), format: compact },
    { label: "Tokens per task", values: candidates.map((c) => c.tokens?.avgPerTask), format: compact, better: "lower" },
    { label: "Cost per task", values: candidates.map((c) => c.costPerTask), format: (n) => `$${n.toFixed(5)}`, better: "lower" },
  ];
  return (
    <div className="candidate-list">
      <div className="candidate-list-head">
        <b>Baseline vs candidates</b>
        <Pill tone={optimization?.status === "succeeded" ? "ok" : undefined}>{optimization?.status}</Pill>
        <span className="muted small">Measured on the optimize rows. Shaded cells are the best value in each row.</span>
      </div>
      <CompareTable columns={columns} rows={rows} highlight={candidates.findIndex((c) => c.id === best?.id)} />
    </div>
  );
}

function BestDeployment({ data, outputs }: { data: OutcomeData; outputs: StepOutput[] }) {
  const best = bestCandidate(data.optimization);
  const agentUrl = foundryUrls(data.outputs.deploy ?? []).find((href) => href.includes("/build/agents/"));
  if (!best?.deployedVersion) return null;
  const number = Number(/(\d+)/.exec(best.label)?.[1]);
  const deployTime = deployTimes(outputs.flatMap((o) => o.lines))[number];
  return (
    <div className="best-deploy">
      <div className="best-deploy-head">
        <b>{best.label}</b>
        <Pill tone="ok">best candidate</Pill>
        <span className="muted small">Only the best candidate is deployed</span>
      </div>
      <div className="kpi-grid kpi-grid-3">
        <Kpi
          label="Deployed as"
          value={agentUrl ? <ExternalLink className="inline-link" href={agentVersionUrl(agentUrl, best.deployedVersion)}>agent v{best.deployedVersion} ↗</ExternalLink> : `agent v${best.deployedVersion}`}
          sub={deployTime ? `deployed in ${deployTime}` : undefined}
        />
        <Kpi label="Changes applied" value={best.strategies.join(" + ") || "—"} />
        <Kpi label="Tokens per task" value={compact(best.tokens?.avgPerTask)} />
      </div>
    </div>
  );
}

function BaselineVsBest({ data }: { data: OutcomeData }) {
  const comparison = data.comparison;
  const best = bestCandidate(data.optimization);
  if (!comparison) return <p className="muted small">No baseline comparison is recorded.</p>;
  const { alignedBaseline: base, run, deltas } = comparison;
  const columns: CompareColumn[] = [
    { label: "Baseline", sub: `agent v${base.agentVersion}` },
    { label: best?.label ?? "Best candidate", sub: `agent v${run.agentVersion}`, badge: "best" },
  ];
  const seconds = (n: number) => `${(n / 1000).toFixed(1)}s`;
  const rows: CompareRow[] = [
    { label: "Overall score", values: [deltas.sharedBaselineIndex, deltas.sharedCandidateIndex], format: percent1, change: pp, better: "higher" },
    { label: "Pass rate", values: [base.passRate, run.passRate], format: percent1, change: pp, better: "higher" },
    { label: "Failed cases", values: [base.counts.failed, run.counts.failed], format: String, change: (n) => signed(n, String(n)), better: "lower" },
    ...deltas.perEvaluator
      .filter((e) => e.baseline != null && e.candidate != null)
      .map((e): CompareRow => ({ label: `${evaluatorLabel(e.name)} score`, values: [e.baseline, e.candidate], format: percent1, change: pp, better: "higher" })),
    { label: "Avg. latency", values: [base.avgLatencyMs, run.avgLatencyMs], format: seconds, change: (n) => signed(n, seconds(n)), better: "lower" },
    { label: "Rows compared", values: [base.counts.total, run.counts.total], format: String },
  ];
  return (
    <div className="candidate-list">
      <div className="candidate-list-head">
        <b>Baseline vs best candidate</b>
        <span className="muted small">Same {run.counts.total} holdout rows. Shaded cells are the best value in each row.</span>
      </div>
      <CompareTable columns={columns} rows={rows} showChange />
      <div className="verdict">
        <span>Rows changed: <b className="change-good">{comparison.improvements.length} improved</b> · <b className="change-bad">{comparison.regressions.length} regressed</b></span>
        <Pill tone={comparison.gate.passed ? "ok" : "bad"}>{comparison.gate.passed ? "Regression gate passed" : "Regression gate not passed"}</Pill>
        {comparison.gate.reasons.length > 0 && <span className="muted small">{comparison.gate.reasons.join(" ")}</span>}
      </div>
      {comparison.notes[0] && <p className="muted small">{comparison.notes[0]}</p>}
    </div>
  );
}

function MonitorConfig({ monitoring }: { monitoring?: MonitoringSummary }) {
  const options = monitoring?.state?.options;
  const rule = monitoring?.rule;
  const source = rule?.action?.source;
  if (!monitoring?.state?.evalName) return <p className="muted small">Continuous evaluation is not configured.</p>;
  const runs = monitoring.runs ?? [];
  const interval = rule?.schedule?.interval ?? options?.intervalHours ?? 1;
  const rows: [string, ReactNode][] = [
    ["Evaluation", monitoring.state.evalName],
    ["Schedule", `Every ${interval} hour${interval === 1 ? "" : "s"} (${rule?.schedule?.timeZone ?? "UTC"})`],
    ["Trace window", source?.lookback_hours ? `Last ${source.lookback_hours} hour${source.lookback_hours === 1 ? "" : "s"} of traces` : options ? `Last ${options.traceDays} day(s)` : "—"],
    ["Sample size", `Up to ${source?.max_traces ?? options?.maxTraces ?? "—"} traces per run`],
    ["Ingestion delay", source?.ingestion_delay_seconds ? `${Math.round(source.ingestion_delay_seconds / 60)} min` : "—"],
    ["Judge model", options?.judgeModel ?? "—"],
    ["Rule", <Pill key="rule" tone={rule?.enabled ? "ok" : "bad"}>{rule?.enabled ? "Enabled" : "Disabled"}{rule?.provisioningStatus ? ` · ${rule.provisioningStatus}` : ""}</Pill>],
    ["Enabled on", monitoring.state.enabledAt ? when(monitoring.state.enabledAt) : "—"],
  ];
  return (
    <div>
      <div className="config-grid">
        {rows.map(([label, value]) => (
          <div className="config-item" key={label}>
            <span>{label}</span>
            <b>{value}</b>
          </div>
        ))}
      </div>
      {options && (
        <div className="chip-row">
          <span className="item-label">Evaluators</span>
          {options.evaluators.map((name) => <Pill key={name}>{evaluatorLabel(name)}</Pill>)}
        </div>
      )}
      <p className="muted small">
        {runs.filter((r) => r.status === "completed").length} completed runs · {runs.filter((r) => r.status === "skipped").length} skipped (no traces in the window)
      </p>
    </div>
  );
}

function PushAlert({ alert }: { alert?: AlertStatus }) {
  const threshold = alert?.threshold ?? 0.75;
  const latest = alert?.latest?.score;
  const fires = latest != null && latest < threshold;
  const flow = [
    { title: "Continuous evaluation", text: "Scores sampled production traces every hour and writes the results to Application Insights." },
    { title: "Azure Monitor alert", text: `Fires when the pass rate over the last ${PUSH_ALERT.window} is below ${percent(threshold)} (at least ${PUSH_ALERT.minResults} results). Checked every ${PUSH_ALERT.checkEvery}.` },
    { title: "Logic App", text: "Sends a repository_dispatch event (quality-alert) to GitHub." },
    { title: "Refresh workflow", text: "Workflow 10 adds production traces to the dataset, then the loop resumes at step 4." },
  ];
  return (
    <div>
      <ol className="flow">
        {flow.map((item, i) => (
          <li key={item.title} className="flow-step">
            <span className="flow-number">{i + 1}</span>
            <b>{item.title}</b>
            <p className="muted small">{item.text}</p>
          </li>
        ))}
      </ol>
      <div className="alert-status">
        <Kpi label="Threshold" value={percent(threshold)} />
        <Kpi label="Latest evaluation score" value={percent(latest)} />
        <Pill tone={fires ? "bad" : "ok"}>{fires ? "Below threshold: the alert would fire" : "At or above threshold"}</Pill>
      </div>
      <p className="muted small">Defined in infra/quality-alert.bicep. It is not deployed in this recording.</p>
    </div>
  );
}

function Body({ id, data, outputs }: { id: StepId; data: OutcomeData; outputs: StepOutput[] }) {
  const agentUrl = foundryUrls(data.outputs.deploy ?? []).find((href) => href.includes("/build/agents/"));
  const links = stepLinks(id, data);
  const traceLink = links.find((l) => l.label === "Open trace dataset in Foundry");
  const syntheticLink = links.find((l) => l.label === "Open synthetic dataset in Foundry");
  const success = outputs.flatMap((o) => o.lines).find((line) => /^SUCCESS:/.test(line.trim()));

  switch (id) {
    case "deploy":
      return (
        <>
          <AgentCard data={data} version={versionFromUrl(agentUrl)} />
          {success && <p className="outcome-note">{success.trim()}</p>}
        </>
      );
    case "dataset":
      return (
        <>
          <div className="kpi-grid kpi-grid-3">
            <Kpi label="Foundry dataset" value={SYNTHETIC_DATASET.name} sub={`version ${SYNTHETIC_DATASET.version} · synthetic only`} />
            <Kpi label="Generated rows" value={data.modeA?.count ?? "—"} />
            <Kpi label="Split" value={data.modeA ? `${data.modeA.count - data.modeA.holdoutCount} / ${data.modeA.holdoutCount}` : "—"} sub="optimize / holdout" />
          </div>
          <DatasetItems rows={data.modeARows} total={data.modeA?.count ?? data.modeARows.length} kind="synthetic" />
        </>
      );
    case "rubric":
      return <RubricCard rubric={data.rubric} outputs={outputs} />;
    case "baseline":
      return data.baseline ? (
        <>
          <EvaluatorsAdded run={data.baseline} data={data} />
          <Scorecard run={data.baseline} />
        </>
      ) : null;
    case "optimize":
      return <CandidateComparison optimization={data.optimization} />;
    case "deploy-optimized":
      return (
        <>
          <AgentCard data={data} />
          <BestDeployment data={data} outputs={outputs} />
        </>
      );
    case "evaluate-optimized":
      return <BaselineVsBest data={data} />;
    case "monitoring":
      return <MonitorConfig monitoring={data.monitoring} />;
    case "alert":
      return <PushAlert alert={data.alert} />;
    case "refresh":
      return (
        <>
          <div className="kpi-grid kpi-grid-3">
            <Kpi label="Synthetic records" value={data.syntheticRows.length} sub="already in the dataset" />
            <Kpi label="Production traces added" value={`+${data.traceRows.length}`} sub="support-agent-traces v2.0" />
            <Kpi
              label="Merged dataset"
              value={data.modeB ? `v${data.modeB.version} · ${data.modeB.count} rows` : "—"}
              sub={data.modeB ? `${data.modeB.count - data.modeB.holdoutCount} optimize / ${data.modeB.holdoutCount} holdout` : undefined}
            />
          </div>
          <div className="two-col">
            <section className="panel">
              <div className="panel-head">
                <div><b>Synthetic records</b><small className="muted"> already in the dataset</small></div>
                {syntheticLink && <ExternalLink className="resource-link" href={syntheticLink.href}>Dataset ↗</ExternalLink>}
              </div>
              <DatasetItems rows={data.syntheticRows} total={data.syntheticRows.length} kind="synthetic" />
            </section>
            <section className="panel panel-new">
              <div className="panel-head">
                <div><b>Production traces</b><small className="muted"> just added</small></div>
                {traceLink && <ExternalLink className="resource-link" href={traceLink.href}>Traces ↗</ExternalLink>}
              </div>
              <DatasetItems rows={data.traceRows} total={data.traceRows.length} kind="traces" />
            </section>
          </div>
        </>
      );
  }
}

export function StepOutcome({ stepId, data, embedded = false }: { stepId: StepId; data: OutcomeData; embedded?: boolean }) {
  const step = STEPS.find((s) => s.id === stepId)!;
  const outputs = data.outputs[stepId] ?? [];
  const succeeded = outputs.filter((o) => o.job.status === "succeeded").length;
  const allOk = outputs.length > 0 && succeeded === outputs.length;
  const links = stepLinks(stepId, data);
  // Raw output stays available, collapsed, for people who want the exact log.
  return (
    <article className={`outcome-card${embedded ? " outcome-embedded" : ""}`}>
      <header className="outcome-head">
        {!embedded && (
          <div>
            <span className="kicker">Step {step.num}</span>
            <h3>{step.title}</h3>
          </div>
        )}
        <div className="outcome-actions">
          {links.slice(0, 1).map((link) => (
            <ExternalLink className="resource-link" key={link.href} href={link.href}>{link.label} ↗</ExternalLink>
          ))}
          <Pill tone={allOk ? "ok" : "bad"}>{allOk ? "Succeeded" : `${succeeded}/${outputs.length} succeeded`}</Pill>
        </div>
      </header>
      <div className="kpi-grid kpi-grid-3 job-strip">
        <Kpi label="Recorded jobs" value={outputs.length} />
        <Kpi label="Successful" value={`${succeeded}/${outputs.length}`} />
        <Kpi label="Duration" value={outputs.length ? outputs.map(durationLabel).join(" · ") : "—"} />
      </div>
      <Body id={stepId} data={data} outputs={outputs} />
      <details className="step-evidence">
        <summary>Show recorded evidence and raw output</summary>
        {outputs.map((output) => (
          <div className="evidence-block" key={`${output.job.id}-${output.label}`}>
            <b>{output.label}</b>
            <pre>{output.lines.join("\n")}</pre>
          </div>
        ))}
      </details>
    </article>
  );
}
