# Foundry Agent Evaluation & Optimization Loop

A 10-step, closed-loop **evaluation-driven optimization** workflow for a Microsoft Foundry hosted agent, run with `azd` and GitHub Actions. The repo also contains a small UI that shows the **recorded results** of a real run: for each step it shows the command, the GitHub Action behind it and the recorded outcome of that command (a summary with links to the Foundry resources, such as the baseline scorecard, the candidate comparison table or the synthetic and production-trace dataset rows; the raw output is collapsed). The UI never runs anything live.

```
 1 deploy ─► 2 dataset (A: synthetic | B: + traces) ─► 3 rubric ─► 4 evaluate baseline ─► 5 optimize ─► 6 deploy candidate ─► 7 evaluate it
   ▲                                                                                                                              │
   └─ 10 refresh dataset with traces ◄─ 9 quality alert (score < threshold) ◄─ 8 continuous evaluation of production traces ◄──────┘
```

The demo agent is a Contoso Outdoor **customer-support agent** (order lookup, return eligibility, policy search, escalation) deliberately shipped with a minimal prompt so the optimizer has measurable room to improve. The full step table with commands is in [docs/WORKFLOW.md](docs/WORKFLOW.md).

## The 10 steps and what powers them

| # | Step | What happens | Mechanism |
|---|------|--------------|-----------|
| 1 | Deploy the initial agent | Application Insights is created and linked; the agent is deployed | `az deployment group create` (Bicep), `azd deploy` |
| 2 | Build the dataset | **Mode A** synthetic only; **Mode B** adds production traces (merged into the Mode A rows) | `azd ai eval generate --dataset --from prompt`; Foundry data-generation job with a traces source + `azd ai eval dataset download` |
| 3 | Generate the rubric | A weighted LLM-judge rubric from traces; reviewed and published | `azd ai eval generate --evaluator`, `azd ai eval evaluator update` |
| 4 | Evaluate the baseline | Built-in evaluators plus the rubric on the dataset | `azd ai eval init/create/run start` |
| 5 | Generate optimized versions of the agent | Candidates scored on the optimize rows; nothing is deployed | `azd ai agent optimize`, `status` |
| 6 | Deploy the optimized agent | Apply a candidate locally and deploy a new agent version | `azd ai agent optimize apply`, `azd deploy` |
| 7 | Evaluate the optimized agent | The same evaluation as step 4, compared with the baseline | `azd ai eval run start` |
| 8 | Continuous evaluation | Hourly scoring of sampled production traces | Foundry evaluation rule (scheduled trace evaluation) |
| 9 | Quality alert | Latest score below a threshold starts the refresh workflow | Pull (default): `alert-check` + `gh workflow run`. Push (alternative): [infra/quality-alert.bicep](infra/quality-alert.bicep) (App Insights alert -> Logic App -> `repository_dispatch`) |
| 10 | Refresh the dataset and loop back | Mode B dataset, regenerate the rubric, re-evaluate the baseline | Same commands as steps 2, 3 and 4 |

## Prerequisites

**Azure**
- A subscription and an existing **Microsoft Foundry project** with at least one chat model deployment (the agent model, and a stronger judge/optimizer model; the optimizer recommends the GPT-5 family).
- Permissions: Contributor on the resource group and permission to create role assignments (the Bicep grants the project's managed identity *Reader* on App Insights and *Log Analytics Reader* on the workspace; scheduled continuous evaluation fails without them). Azure AI User (or higher) on the project.
- Quota for the models used by the agent, judge and optimizer. Evaluations and optimization consume a significant number of tokens.

**Local**
- Windows, macOS or Linux with PowerShell 7+ (for the bootstrap script), Node.js 20+, Azure CLI 2.60+, Azure Developer CLI (`azd`) 1.37+ and the extensions `azure.ai.agents` (1.3+) and `azure.ai.evaluations`.
- `az login` and `azd auth login` completed. Docker is **not** required (hosted agents use remote build).

## Quick start

```powershell
# 1. Point the repo at your Foundry project and model, create App Insights, install and build everything
./scripts/bootstrap.ps1 -ProjectId "/subscriptions/<sub>/resourceGroups/<rg>/providers/Microsoft.CognitiveServices/accounts/<account>/projects/<project>" -Model "<chat-deployment-name>"

# 2. Show the recorded results (no Azure access needed): http://127.0.0.1:8787
npm run build --prefix backend; npm run build --prefix frontend
npm start
```

Each step screen shows the command, the GitHub Action and the recorded outcome (a summary with links to the Foundry resources, and the raw output collapsed). A presenter script is in [docs/DEMO.md](docs/DEMO.md).

### Recorded results (nothing runs live)

`npm start` serves the committed results in [demo-data/](demo-data) read-only (`DEMO_MODE=1`): every write is blocked and a "Pre-run results" banner identifies recorded data. `npm run dev` also defaults to recorded data. To use live data and enable API writes, explicitly start `npm run start:live` (or `npm run dev:live` for development). Refresh the recording after real runs using the live backend and `npm run demo:export --prefix backend` (ids, local paths and emails are sanitized).

The committed recording contains no subscription, resource names or ids: they are `__PLACEHOLDER__` tokens (for example `__SUBSCRIPTION_ID_B64__`, `__RESOURCE_GROUP__`, `__FOUNDRY_ACCOUNT__`, `__FOUNDRY_PROJECT__`). In that state the demo shows the tokens and the Foundry links are disabled, because those resources are private to whoever recorded them.

- [config/demo-values.example.json](config/demo-values.example.json) is the generic template (committed).
- `config/demo-values.local.json` is yours, **git-ignored**, with the real values. Copy the example, fill it in, and the demo replaces every token with your value, so the Foundry links work.
- After `demo:export`, run `npm run demo:sanitize --prefix backend` to turn real values back into placeholders before you commit. Never commit `config/*.local.json`.

### Before publishing or using real data

- Sanitization and secret scanners cannot establish whether trace content is safe to disclose. Review the recorded conversations, datasets, raw outputs, identifiers, and any PII flags; publish only data you are authorized to share.
- GitHub Actions caches `.foundry` and `agent/evals` across runs and uploads evaluation artifacts. Do not run these workflows with sensitive data in a public repository: pull requests from forks can access base-branch caches, and workflow logs and artifacts may disclose run data. Use a private repository or redesign the storage before using real traces.
- Scheduled workflows can access Azure and incur costs once configured. Configure narrowly scoped Azure federated credentials and require approval for the `production` environment before enabling deployments.

### Running the steps: CLI and GitHub Actions

Run steps with `npm run cli --prefix backend -- <command>` (see `--help`): `build-dataset --mode A|B`, `eval`, `optimize`, `deploy-candidate`, `rollback`, `compare`, `alert-check`, plus supporting commands. The workflows in [.github/workflows](.github/workflows) wrap these commands and the `azd` calls, one per step (`01-deploy-agent` ... `10-refresh-dataset`), authenticate with Azure OIDC through [.github/actions/setup](.github/actions/setup), and use a `production` environment approval for deploying a candidate. Configure the repository variables `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, `AZURE_RESOURCE_GROUP`, `AZURE_AI_ACCOUNT_NAME`, `AZURE_AI_PROJECT_NAME` and `AZURE_AI_MODEL_DEPLOYMENT_NAME`, and optionally `ALERT_THRESHOLD` (default 0.75). The workflow YAML parses, but the workflows have not been run on GitHub yet.

The live backend (`npm run start:live`) also exposes the same operations as an API for the CLI and for recording runs ([docs/API.md](docs/API.md)).

### Push alert from Application Insights (alternative to the pull check)

The default (pull) option is the scheduled workflow `09-quality-alert.yml`. As an alternative, an Azure Monitor alert can start workflow 10 as soon as quality drops, with no polling:

```
Foundry scheduled rule -> Application Insights (gen_ai.evaluation.result events)
  -> scheduled-query alert (every 15 min) -> action group -> Logic App -> GitHub repository_dispatch -> workflow 10
```

Deploy it with `az deployment group create -g <rg> -n evalloop-quality-alert -f infra/quality-alert.bicep -p githubOwner=<owner> githubRepo=<repo> githubToken=<token>` (optional parameters: `agentName`, `threshold` (0.75), `minSamples` (30)). The token needs permission to create repository dispatch events (fine-grained token with Contents: write, or a GitHub App token); it is stored as a secure Logic App parameter, so for production keep it in Key Vault instead. The Bicep passes ARM validation but has **not been deployed**, so the alert, the Logic App call and the dispatch are untested end to end.

How it behaves, from the project's own data:
- Only continuous-evaluation results count: they carry `gen_ai.evaluation.azure_ai_scheduled = "time_based"`, while evaluations started by people or pipelines carry `one_off` and are ignored.
- The scheduled rule scores traces from the last hour and its run is `skipped` when there are none. An idle agent therefore produces no scores and no alert; the alert also needs at least `minSamples` results in the 2-hour window.
- Repeat firing is limited by a 24-hour mute period on the alert and a `concurrency` group on workflow 10.
- The alert scores individual evaluator results, while `alert-check` uses Foundry's per-run counts, so the two numbers differ slightly. On the recorded data the 24-hour pass rate of scheduled results was about 43%.

UI development: `npm run dev` (recorded-data backend, no file-watching) and `npm run dev:ui` (Vite on :5173). Use `npm run dev:live` for the live backend.

## Architecture

```
frontend (React)  ──REST/SSE──►  backend (Express, Node)  ──►  azd (child processes, AZURE_DEV_USER_AGENT set inline)
                                        │                  ──►  Foundry data plane (agents, deployments, rules)
                                        └─────────────────►  Application Insights (KQL, resource-scoped)
agent/   azd project + hosted Python agent         infra/   Bicep: App Insights + project connection + RBAC
```

Local state lives in `.foundry/` (jobs, workloads, candidates, results) and curated datasets/rubrics in `agent/evals/`. Both are git-friendly; only `.foundry/` is ignored.

## Design decisions worth knowing

- **Humans decide; automation does the work.** Harvested traces are never committed to a dataset without review. Optimizer candidates are only deployed to be evaluated, the baseline is restored afterwards, and promotion is an explicit action with a regression gate.
- **Same rows, fair comparison.** The optimizer tunes on the 70% *optimize* split; candidates are compared with the baseline on the 30% *holdout* split it never saw.
- **Safety filtering is not a defect.** Rows whose response was blocked by the platform content filter (jailbreak-style prompts) are reported as *blocked* and excluded from quality scoring.
- **Headline metric.** *Score index* = 50% mean normalized score of the custom rubric + 50% mean normalized score of the built-in evaluators (1-5 scales are mapped to 0-100%). It is sensitive to partial improvements, unlike a fixed pass/fail threshold. The stricter "all evaluators pass" rate and per-evaluator pass counts are shown alongside it.
- **A measurable baseline.** The agent ships with a deliberately minimal prompt. The custom rubric is generated by `azd ai eval generate` from traces plus a "Contoso support playbook" instruction (grounding, ask for a missing order number, correct tool choice, no redundant calls, escalation, safe refusals, scope, concise style), so the gaps a better prompt can close are scored. Built-ins default to task adherence and intent resolution (relevance/coherence sit near 95% for this agent and only add noise).
- **Clean datasets.** Harvesting can start from a fresh review queue; unlabeled traffic and empty (content-filtered) answers are suggested for rejection and categories are balanced.
- **Hosted code agents** cannot be deployed through the optimizer's direct-deploy API, so candidates are applied to the local source (`.agent_configs/baseline`) and deployed with `azd deploy`.
- **Speed.** Evaluations and optimization are slow mainly because of model throttling and contention, so: a dedicated judge deployment (`eval-judge`, [infra/judge-deployment.bicep](infra/judge-deployment.bicep)) keeps judge calls off the agent's quota; the optimizer tunes on a small stratified *optimize* split (40 rows) while the *holdout* split (29 rows) is used only for comparison; the optimizer scores only task adherence plus an answer-only rubric; and only one heavy job runs at a time (a second one gets HTTP 409) while scheduled continuous evaluation is paused automatically.
- **Two rubric variants.** The full rubric (tool-aware, via `dataMapping` to the whole conversation) is used for evaluation and comparison. The optimizer cannot represent a custom data mapping, so it uses [support-agent-rubric-answer](agent/evals/evaluators/support-agent-rubric-answer.json), the dimensions judgeable from the final answer alone.

## Known behaviors (verified while building this)

- A **new Foundry project** can take ~30 minutes before its agent data plane answers; early `azd deploy` calls may return a misleading *"project does not exist"* 404. Re-run later. Updating the `azure.ai.agents` extension to 1.3+ also fixed a preview-header issue.
- `azd ai agent eval` is deprecated in favor of `azd ai eval` (extension `azure.ai.evaluations`).
- Optimization is slow (about 50 minutes for 39 rows x 5 evaluators x 3 candidates); the UI tracks it and can re-attach after a backend restart.
- Built-in tool evaluators need tool definitions that turn-level agent targets do not supply, so they are not selected by default.
- The `azd ai eval generate --dataset --from traces` source is rejected by the service in `azure.ai.evaluations` 1.0.0-beta.2 ("Invalid seed source"), and `--from agent` can fail too. Mode A therefore uses `--from prompt`, and Mode B submits the data-generation job with a traces source directly (the same request as the Python SDK, with epoch-second times) and downloads the result with `azd ai eval dataset download`.
- Foundry data generation from traces needs the App Insights read access described above. Generated trace rows hold the conversation as chat messages, so the backend extracts the last user message as the query.
- Rubric generation and `azd ai eval evaluator update` publish outside `azd ai eval create`; the backend records the new evaluator hash/version in the azd env config so `create` does not report drift.
- Foundry model throttling matters: a 122-row evaluation on the shared deployment took over two hours; a 69-row evaluation on the dedicated judge took 18 minutes. Keep workload concurrency moderate and avoid running several large jobs at once.

## Repo layout

```
agent/        azd project, hosted agent source, eval config + curated datasets + rubrics
backend/      Node/TypeScript orchestrator, headless CLI (src/cli.ts), demo mode (src/demo.ts)
frontend/     React viewer: one screen per step (command, GitHub Action, recorded outcome)
infra/        Bicep (App Insights, connection, RBAC, dedicated judge deployment)
scripts/      bootstrap.ps1
demo-data/    recorded results shown by demo mode (environment values are __PLACEHOLDER__ tokens)
config/       demo-values.example.json (generic template); demo-values.local.json is git-ignored
.github/      composite setup action and one workflow per step
docs/         WORKFLOW.md (the 10 steps and commands), API.md, DEMO.md
```
