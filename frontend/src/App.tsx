import { useEffect, useState } from "react";
import { Link, NavLink, Route, Routes } from "react-router-dom";
import { api, type DemoInfo, type Step } from "./api";
import Overview from "./pages/Overview";
import StepScreen from "./pages/StepScreen";

function DemoBanner({ info }: { info: DemoInfo }) {
  const when = info.recordedAt ? new Date(info.recordedAt).toLocaleString() : "";
  return (
    <div className="demo-banner" role="status">
      <b>Pre-run results.</b> Recorded{when ? ` on ${when}` : ""}
      {info.agent ? ` for ${info.agent}` : ""}. Nothing runs live: each step shows its command, the GitHub Action behind it and the output of a real run.
    </div>
  );
}

export default function App() {
  const [steps, setSteps] = useState<Step[]>([]);
  const [demo, setDemo] = useState<DemoInfo>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    api.steps().then(setSteps).catch((e: Error) => setError(e.message));
    void api.demo().then((d) => d?.demo && setDemo(d));
  }, []);

  return (
    <div className="app">
      {demo && <DemoBanner info={demo} />}
      <header className="topbar">
        <Link to="/" className="brand">
          Foundry agent <b>evaluation &amp; optimization workflow</b>
        </Link>
      </header>
      <div className="shell">
        <nav className="sidebar" aria-label="Workflow steps">
          <ol>
            {steps.map((s) => (
              <li key={s.id}>
                <NavLink to={`/step/${s.id}`} className={({ isActive }) => (isActive ? "active" : "")}>
                  <span className="num">{s.num}</span>
                  <span>{s.title}</span>
                </NavLink>
              </li>
            ))}
          </ol>
        </nav>
        <main className="main">
          {error && <p className="error">Cannot reach the backend: {error}</p>}
          <Routes>
            <Route path="/" element={<Overview steps={steps} />} />
            <Route path="/step/:id" element={<StepScreen steps={steps} />} />
            <Route path="*" element={<Overview steps={steps} />} />
          </Routes>
        </main>
      </div>
    </div>
  );
}
