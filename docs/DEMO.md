# Demo script (8-10 minutes, recorded results)

The demo shows **pre-run results only**. Nothing is executed live: the slow steps were run ahead of time and recorded in [`demo-data/`](../demo-data). Every step screen has the same three parts:

1. **Command**: the `az` / `azd` command (with a copy button).
2. **GitHub Action**: the workflow file, the `gh workflow run` command and the step inside it.
3. **Outcome**: the recorded result of that command as a summary, with a link to the Foundry resource it created. Examples: the baseline scorecard (step 4), the candidate comparison table (step 5), the baseline-versus-best comparison (step 7), the alert flow (step 9) and the synthetic versus production-trace rows (step 10). The exact output of the run stays available under **Show recorded evidence and raw output** (collapsed).

## Start the demo

```powershell
npm run build --prefix backend; npm run build --prefix frontend   # once
npm run demo --prefix backend                                      # http://127.0.0.1:8787, read-only
```

A yellow banner confirms the results are recorded. All write requests return HTTP 403, and no Azure access is needed.

The recording holds `__PLACEHOLDER__` tokens instead of the real subscription, resource names and ids. For the presenter, copy [config/demo-values.example.json](../config/demo-values.example.json) to `config/demo-values.local.json` (git-ignored) and fill in the real values: the backend then restores them in every response, and the Foundry links in each step open the real resources. Without that file the tokens are shown as they are and the Foundry links are disabled.

## Narrative (about 50 seconds per step)

| Step | Say | Show |
|------|-----|------|
| 1 Deploy the initial agent | "One agent, observable from day one." | The agent card (name, hosted type, runtime) and the link to the agent in Foundry. |
| 2 Build the dataset | "Start with synthetic data generated from a description of the agent." | The Mode A dataset in Foundry, its split, and a few of its 20 rows. |
| 3 Generate the rubric | "azd writes the rubric; a person reviews it." | The rubric's weighted dimensions and the published version. |
| 4 Evaluate the baseline | "Built-in evaluators plus the rubric give the reference score." | The evaluators added (built-in and custom), the pass-rate scorecard and the per-evaluator bars. |
| 5 Generate optimized versions | "The platform proposes candidates and scores them on the optimize rows." | One table: baseline and candidates side by side (score, latency, tokens, cost). Nothing is deployed. |
| 6 Deploy the optimized agent | "Only the best candidate is applied locally and deployed as a new agent version." | The best candidate, its agent version (linked) and the changes applied. |
| 7 Evaluate the optimized agent | "Same evaluation, same rows, compare with the baseline." | The baseline-versus-best table with change per metric, rows improved or regressed, and the regression gate. |
| 8 Continuous evaluation | "Production traffic is scored every hour." | The continuous-evaluation configuration: schedule, trace window, sample size, judge model and evaluators. |
| 9 Quality alert | "A score below the threshold starts the refresh through an Azure Monitor alert and a Logic App." | The four-step push flow, the threshold, and the latest score against it. The alert is defined in `infra/quality-alert.bicep` and was not deployed. |
| 10 Refresh the dataset | "The alert adds real traces to the dataset, and the loop continues at step 4." | Synthetic records on the left, the production traces just added (with responses) on the right, and the merged dataset size. |

## What the recorded run does and does not show

- The recorded evaluation and optimization (steps 4-7) ran on the earlier dataset v3 (built by the KQL harvest). The new dataset steps (2 and 10) were recorded as datasets v4 (Mode A) and v5 (Mode B), and the loop was not re-run on them because a full pass takes hours.
- Step 6 shows only the best candidate as deployed. The recorded run deployed every candidate to evaluate it, and the raw output (collapsed) lists all of them.
- Step 7's recorded evaluations scored each candidate on the holdout rows with the evaluators used during optimization.
- No candidate was clearly better than the baseline on the holdout rows. That is the real result of the run, and the step 7 comparison shows it (the regression gate does not pass).
- The alert condition is met in the recorded data: the latest score (about 63%) is below the 75% threshold. The push alert (`infra/quality-alert.bicep`) was not deployed and the refresh workflow was not dispatched from GitHub.

## Recording fresh results

```powershell
npm start --prefix backend              # normal mode, needs Azure access
# run the steps with the CLI (npm run cli --prefix backend -- ...) or the GitHub workflows
npm run demo:export --prefix backend    # copies results to demo-data/ and sanitizes paths, emails and, with config/demo-values.local.json, ids and resource names
npm run demo:sanitize --prefix backend  # makes sure no real value is left in demo-data/ or agent/evals/ (replaces it with its __PLACEHOLDER__)
```
