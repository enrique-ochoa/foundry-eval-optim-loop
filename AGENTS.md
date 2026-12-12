# Agent instructions

This repository is a 10-step Microsoft Foundry agent evaluation and optimization workflow (`docs/WORKFLOW.md`), run with `azd` and GitHub Actions, plus a small read-only viewer (`frontend/`) that shows each step's command, GitHub Action and recorded outcome (a summary with links to the Foundry resources, plus the raw output collapsed). A local orchestrator (`backend/`) runs `azd` and calls Foundry / Application Insights, and serves the recorded results in demo mode.

This project was built with the microsoft-foundry skill. Before working on or answering questions about foundry agents, read the microsoft-foundry skill first. If you are in VS Code, read the vscode-microsoft-foundry skill first.

## Layout

- `agent/` - the azd project and hosted Python agent (`agent/src/support-agent`). Instructions, model and tool descriptions live in `agent/src/support-agent/.agent_configs/baseline/` so `azd ai agent optimize` can improve them. `agent/evals/` holds generated eval config, curated datasets and rubrics.
- `backend/` - Node/TypeScript orchestrator (Express). Runs azd as child processes (always with `AZURE_DEV_USER_AGENT=microsoft_foundry_skill` set inline, never persisted), streams logs over SSE, and calls the Foundry data plane and App Insights.
- `frontend/` - React viewer: one generic screen per step (command, GitHub Action, recorded outcome). The outcome section lives in `frontend/src/outcomes/` (`data.ts` loads the recorded data, `StepOutcome.tsx` renders one summary per step, `outcomes.css` styles it). It never runs anything.
- `infra/` - Bicep for Application Insights, its Foundry project connection and the RBAC needed for continuous evaluation.
- `docs/WORKFLOW.md` - the 10 steps and their commands. `docs/API.md` - backend API contract. `docs/DEMO.md` - presenter script.
- `demo-data/` - recorded results served by demo mode (`npm run demo --prefix backend`). Refresh with `npm run demo:export --prefix backend`, then `npm run demo:sanitize --prefix backend`.
- `config/` - `demo-values.example.json` (generic, committed) and `demo-values.local.json` (real values for the `__PLACEHOLDER__` tokens used in `demo-data/` and `agent/evals/`; git-ignored). In demo mode the backend fills the tokens from the local file; without it they stay as tokens and the Foundry links are disabled.
- `.foundry/` - local runtime state (jobs, workloads, datasets, results). Git-ignored.

## Conventions

- Prefer azd (`azd ai agent ...`, `azd ai eval ...`) over hand-rolled REST for deploy, eval, rubric generation and optimization.
- Never deploy a candidate without an explicit action (the `deploy-candidate` command or the `06` workflow, which uses the `production` environment); always run `rollback` if the candidate is rejected.
- Evaluations compare agent versions on the same dataset rows; never shrink datasets or weaken evaluators to recover scores.
- Do not commit `.env`, `.azure/`, `.foundry/` or `config/*.local.json`. No subscription id, tenant id, resource names, principal ids or emails belong in committed files: use the `__PLACEHOLDER__` tokens from `config/demo-values.example.json` (run `npm run demo:sanitize --prefix backend` after recording).

## Commands

```powershell
npm run install:all   # backend + frontend dependencies
npm run build         # build UI and backend
npm start             # serve UI + API on http://127.0.0.1:8787
npm run dev           # backend only (no file watching so running jobs are never interrupted)
npm run dev:ui        # Vite dev server for the UI on :5173
```
