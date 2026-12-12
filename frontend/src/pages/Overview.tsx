import { Link } from "react-router-dom";
import type { Step } from "../api";

export default function Overview({ steps }: { steps: Step[] }) {
  return (
    <div className="step">
      <div className="kicker">Overview</div>
      <h1>Evaluation and optimization workflow</h1>
      <p className="summary">
        Ten steps take a Foundry agent from first deployment to an evaluation-driven improvement loop. Each step shows the
        command, the GitHub Action that runs it, and the recorded output of a real run.
      </p>
      <ol className="overview">
        {steps.map((s) => (
          <li key={s.id}>
            <Link to={`/step/${s.id}`}>
              <span className="num">{s.num}</span>
              <span>
                <b>{s.title}</b>
                <span className="muted"> — {s.summary}</span>
              </span>
            </Link>
          </li>
        ))}
      </ol>
    </div>
  );
}
