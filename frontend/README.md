# Foundry eval-loop frontend

React 18 + TypeScript + Vite single-page UI for the 10-step evaluation & optimization workflow. It is read-only and only talks to the REST API in `docs/API.md`.

Each step screen (`src/pages/StepScreen.tsx`) shows the command, the GitHub Action and the **outcome** of the step:

- `src/outcomes/data.ts` loads the recorded data for all steps (step output, evaluation runs, datasets, optimizer candidates, baseline comparison, monitoring, alert status, agent info, rubric).
- `src/outcomes/StepOutcome.tsx` renders one summary per step, for example the baseline scorecard (step 4), the candidate comparison table (step 5), the baseline-versus-best table (step 7), the alert flow (step 9) and the synthetic versus production-trace rows (step 10). Each summary links to its Foundry resource, and the raw output stays under a collapsed "Show recorded evidence and raw output".
- `src/outcomes/outcomes.css` holds the styles for the outcome section.

Commands:

- `npm install`
- `npm run dev` → http://localhost:5173 (proxies `/api`, incl. SSE, to the backend on `127.0.0.1:8787`; start the backend first)
- `npm run build` → type-checks (strict) and writes `frontend/dist`, which the backend serves
- `npm run preview` → serves the production build on port 5173 with the same proxy
