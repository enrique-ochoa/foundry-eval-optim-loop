import { useParams } from "react-router-dom";
import type { Step } from "../api";
import { CodeBlock } from "../CodeBlock";
import { useFetch } from "../hooks";
import "../outcomes/outcomes.css";
import { loadOutcomeData, STEPS, type StepId } from "../outcomes/data";
import { StepOutcome } from "../outcomes/StepOutcome";

export default function StepScreen({ steps }: { steps: Step[] }) {
  const { id = "" } = useParams();
  const step = steps.find((s) => s.id === id);
  const outcome = useFetch(loadOutcomeData, [id]);
  if (!step) return <p>Unknown step.</p>;
  const known = STEPS.some((s) => s.id === step.id);

  return (
    <div className="step">
      <div className="kicker">Step {step.num}</div>
      <h1>{step.title}</h1>
      <p className="summary">{step.summary}</p>

      <h2>Command</h2>
      {step.commands.map((c) => (
        <div key={c.label} className="cmd">
          <div className="cmd-label">{c.label}</div>
          <CodeBlock code={c.cmd} />
        </div>
      ))}

      <h2>GitHub Action</h2>
      <div className="cmd">
        <div className="cmd-label">
          Workflow <code>.github/workflows/{step.action.file}</code>
        </div>
        <CodeBlock tone="gh" code={`# start it\n${step.action.dispatch}\n\n# the step inside the workflow\n${step.action.snippet}`} />
      </div>

      <h2>Outcome</h2>
      {outcome.loading && <p className="muted">Loading…</p>}
      {outcome.error && <p className="error">Could not load the recorded outcome: {outcome.error}</p>}
      {!outcome.loading && outcome.data && known && <StepOutcome stepId={step.id as StepId} data={outcome.data} embedded />}
    </div>
  );
}
