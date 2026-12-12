import { getCtx } from "./env.js";
import { listJobs, summary, type Job } from "./jobs.js";
import { listRuns } from "./evals.js";
import { listOptimizations } from "./optimize.js";
import { DEFAULT_DATASET } from "./datasets.js";

export interface StepCommand {
  label: string;
  cmd: string;
}

export interface StepAction {
  file: string;
  dispatch: string;
  snippet: string;
}

export interface StepView {
  id: string;
  num: string;
  title: string;
  summary: string;
  dataset?: boolean;
  commands: StepCommand[];
  action: StepAction;
}

export interface StepOutput {
  label: string;
  job: Omit<Job, "logs"> & { logCount: number };
  lines: string[];
}

const MAX_LINES = 400;

// The ten steps of the workflow. Commands carry this project's real values.
export function stepViews(): StepView[] {
  const c = getCtx();
  const agent = c.agentName;
  const rubric = "support-agent-rubric";
  const judge = "eval-judge";
  const runs = listRuns();
  const base = [...runs].reverse().find((r) => r.kind === "baseline" && r.datasetVersion === 3) ?? runs.find((r) => r.kind === "baseline");
  const opt = listOptimizations()[0];
  const evalName = base?.evalName ?? "<eval-name>";
  const opId = opt?.operationId ?? "<operation-id>";
  const best = opt?.candidates.filter((x) => !x.isBaseline).sort((a, b) => (b.score ?? 0) - (a.score ?? 0))[0]?.id ?? "<candidate-id>";
  const instruction = '"Contoso Outdoor customer support agent that answers questions about order status, return eligibility and store policies, and can escalate to a human."';
  const modeA = `azd ai eval generate --dataset --from prompt --target ${agent} --agent-instruction ${instruction} --generation-model gpt-5.6-terra --max-samples 20 --dataset-name ${agent}-synthetic --evaluation-level turn --path ./evals --output-dir datasets --force --no-prompt`;
  const modeB: StepCommand[] = [
    {
      label: "Mode B: generate test cases from production traces (Foundry data generation job)",
      cmd: `POST {project-endpoint}/data_generation_jobs   # same request as the Python SDK:\nproject_client.datasets.begin_create_generation_job(job=EvaluationDataGenerationJobInputs(\n  sources=[TracesDataGenerationJobSource(agent_name="${agent}", start_time=<t0>, end_time=<t1>)],\n  generation_configuration=TracesDataGenerationJobConfiguration(max_samples=20, redact_private_content=True), ...))`,
    },
    { label: "Download the generated dataset", cmd: `azd ai eval dataset download ${agent}-traces --version 1.0 --output-file ./evals/datasets/${agent}-traces.jsonl --force --no-prompt` },
  ];

  return [
    {
      id: "deploy",
      num: "1",
      title: "Deploy the initial agent",
      summary: "Create App Insights, connect it to the project, and deploy the agent as a Foundry hosted agent version.",
      commands: [
        { label: "Create App Insights and its project connection", cmd: `az deployment group create -g ${c.resourceGroup} -n evalloop-appinsights -f infra/appinsights.bicep -p accountName=${c.accountName} projectName=${c.projectName}` },
        { label: "Deploy the agent", cmd: "azd deploy --no-prompt" },
      ],
      action: {
        file: "01-deploy-agent.yml",
        dispatch: "gh workflow run 01-deploy-agent.yml",
        snippet: "- name: Deploy the agent\n  working-directory: agent\n  run: azd deploy --no-prompt",
      },
    },
    {
      id: "dataset",
      num: "2",
      title: "Build the dataset",
      summary: "Foundry data generation builds a versioned evaluation dataset. Mode A uses synthetic data only. Mode B adds the agent's production traces.",
      dataset: true,
      commands: [
        { label: "Mode A: synthetic only", cmd: modeA },
        ...modeB,
      ],
      action: {
        file: "02-build-dataset.yml",
        dispatch: "gh workflow run 02-build-dataset.yml -f mode=A     # or -f mode=B",
        snippet: "- name: Generate the dataset with Foundry data generation\n  run: npm run cli --prefix backend -- build-dataset --mode ${{ inputs.mode }} --max-samples 20",
      },
    },
    {
      id: "rubric",
      num: "3",
      title: "Generate the rubric",
      summary: "azd drafts a weighted LLM-judge rubric from the agent's traces and a description of its standards. A person reviews it and publishes a version.",
      commands: [
        { label: "Generate the rubric", cmd: `azd ai eval generate --evaluator --target ${agent} --generation-model gpt-5.6-terra --trace-days 1 --agent-instruction "<playbook>" --evaluator-name ${rubric} --path ./evals --output-dir evaluators --force --no-prompt` },
        { label: "Publish the reviewed rubric as a new version", cmd: `azd ai eval evaluator update ${rubric} --from-file ./evals/evaluators/${rubric}.json --no-prompt` },
      ],
      action: {
        file: "03-rubric.yml",
        dispatch: "gh workflow run 03-rubric.yml -f trace_days=1",
        snippet: `- name: Generate the rubric from traces\n  working-directory: agent\n  run: azd ai eval generate --evaluator --target ${agent} --evaluator-name ${rubric} --trace-days 1 --path ./evals --output-dir evaluators --force --no-prompt`,
      },
    },
    {
      id: "baseline",
      num: "4",
      title: "Evaluate the baseline",
      summary: "Score the deployed agent on the dataset with the built-in evaluators plus the rubric. This is the reference every later version is compared with.",
      commands: [
        { label: "Declare the evaluation", cmd: `azd ai eval init --target ${agent} --source dataset --dataset ${DEFAULT_DATASET}-v3 --evaluation-level turn --evaluator builtin.task_adherence --evaluator builtin.intent_resolution --evaluator ${rubric} --path ./evals --judge-model ${judge} --name ${evalName}` },
        { label: "Register it in Foundry", cmd: `azd ai eval create ${evalName} --path ./evals --no-prompt` },
        { label: "Run it", cmd: `azd ai eval run start --eval ${evalName} --name baseline --path ./evals --wait --no-prompt` },
        { label: "Export the results", cmd: `azd ai eval run output export --eval ${evalName} --run ${base?.runId ?? "<run-id>"} --output-file ./results.json --force --no-prompt` },
      ],
      action: {
        file: "04-evaluate-baseline.yml",
        dispatch: "gh workflow run 04-evaluate-baseline.yml -f dataset_version=3",
        snippet: "- name: Evaluate the deployed agent\n  run: npm run cli --prefix backend -- eval --dataset-version ${{ inputs.dataset_version }} --split full --label baseline --kind baseline",
      },
    },
    {
      id: "optimize",
      num: "5",
      title: "Generate optimized versions of the agent",
      summary: "The agent optimizer proposes better instructions and tool descriptions as candidates and scores each on the optimize rows. Nothing is deployed.",
      commands: [
        { label: "Start the optimizer", cmd: `azd ai agent optimize --agent ${agent} --eval ${evalName} --eval-config ./evals/azure.eval.yaml --optimize-model gpt-5.6-terra --eval-model ${judge} --max-candidates 3 --no-wait --no-prompt` },
        { label: "Check progress and candidates", cmd: `azd ai agent optimize status ${opId} --output json` },
        { label: "Inspect one candidate", cmd: `azd ai agent optimize status ${opId} --candidate ${best} --output json` },
      ],
      action: {
        file: "05-optimize.yml",
        dispatch: "gh workflow run 05-optimize.yml -f dataset_version=3 -f max_candidates=3",
        snippet: "- name: Run the optimizer and wait\n  run: npm run cli --prefix backend -- optimize --dataset-version ${{ inputs.dataset_version }} --max-candidates ${{ inputs.max_candidates }}",
      },
    },
    {
      id: "deploy-optimized",
      num: "6",
      title: "Deploy the optimized agent",
      summary: "Write the chosen candidate into the agent's local files, then deploy it as a new agent version.",
      commands: [
        { label: "Select the optimization job (only if a newer job was started)", cmd: `azd env set AGENT_${agent.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_OPTIMIZATION_JOB_ID ${opt?.operationId ?? "<operation-id>"}` },
        { label: "Apply the candidate locally", cmd: `azd ai agent optimize apply --candidate ${best}` },
        { label: "Deploy it", cmd: `azd deploy ${agent} --no-prompt` },
      ],
      action: {
        file: "06-deploy-optimized.yml",
        dispatch: `gh workflow run 06-deploy-optimized.yml -f optimize_job=${opt?.jobId ?? "<job-id>"} -f candidate=${best}`,
        snippet: "- name: Apply and deploy the candidate\n  run: npm run cli --prefix backend -- deploy-candidate --job ${{ inputs.optimize_job }} --candidate ${{ inputs.candidate }}",
      },
    },
    {
      id: "evaluate-optimized",
      num: "7",
      title: "Evaluate the optimized agent",
      summary: "Run the same evaluation as the baseline against the deployed candidate and compare the two.",
      commands: [
        { label: "Run the same evaluation", cmd: `azd ai eval run start --eval ${evalName} --name optimized --path ./evals --wait --no-prompt` },
        { label: "Export the results", cmd: `azd ai eval run output export --eval ${evalName} --run <run-id> --output-file ./results.json --force --no-prompt` },
        { label: "Compare with the baseline", cmd: `npm run cli --prefix backend -- compare --baseline ${base?.runId ?? "<baseline-run>"} --candidates <run-id>` },
      ],
      action: {
        file: "07-evaluate-optimized.yml",
        dispatch: `gh workflow run 07-evaluate-optimized.yml -f dataset_version=3 -f baseline_run=${base?.runId ?? "<run-id>"}`,
        snippet: "- name: Evaluate the deployed candidate and compare\n  run: npm run cli --prefix backend -- eval --dataset-version ${{ inputs.dataset_version }} --split full --label optimized --kind candidate",
      },
    },
    {
      id: "monitoring",
      num: "8",
      title: "Continuous evaluation",
      summary: "Every hour Foundry scores a sample of the agent's production traces with the evaluators you choose.",
      commands: [
        { label: "Declare a trace-based evaluation", cmd: `azd ai eval init --target ${agent} --source traces --trace-days 1 --max-traces 20 --evaluation-level turn --evaluator builtin.task_adherence,builtin.relevance,builtin.task_completion,builtin.intent_resolution --judge-model ${judge} --name support-agent-monitor --path ./evals --no-prompt` },
        { label: "Register it in Foundry", cmd: "azd ai eval create support-agent-monitor --path ./evals --no-prompt" },
        { label: "Schedule it (Foundry evaluation rule, hourly)", cmd: "PUT {project-endpoint}/evaluationrules/support-agent-continuous   # TraceEvaluationRuleAction + hourly RecurrenceTrigger" },
      ],
      action: {
        file: "08-continuous-eval.yml",
        dispatch: "gh workflow run 08-continuous-eval.yml",
        snippet: "- name: Score recent production traces now\n  working-directory: agent\n  run: azd ai eval run start --eval support-agent-monitor --path ./evals --no-prompt",
      },
    },
    {
      id: "alert",
      num: "9",
      title: "Quality alert",
      summary: "Compare the latest continuous-evaluation score with a threshold. When it is lower, start the refresh workflow. Pull option: a scheduled check reads the score. Push option (alternative): an Azure Monitor alert on Application Insights dispatches the workflow as soon as quality drops.",
      commands: [
        { label: "Pull: check the score against the threshold", cmd: "npm run cli --prefix backend -- alert-check --threshold 0.75" },
        { label: "Pull: check, and dispatch the refresh workflow if breached", cmd: "npm run cli --prefix backend -- alert-check --threshold 0.75 --dispatch" },
        {
          label: "Push (alternative): deploy the Azure Monitor alert (Application Insights -> action group -> Logic App -> GitHub)",
          cmd: `az deployment group create -g ${c.resourceGroup} -n evalloop-quality-alert -f infra/quality-alert.bicep -p githubOwner=<owner> githubRepo=<repo> githubToken=<token> agentName=${agent} threshold=0.75`,
        },
        {
          label: "Push (alternative): the alert query (runs every 15 minutes over the last 2 hours)",
          cmd: `AppEvents\n| where TimeGenerated > ago(2h) and Name == "gen_ai.evaluation.result"\n| extend p = todynamic(Properties), ip = todynamic(tostring(todynamic(Properties)["internal_properties"]))\n| where tostring(p["gen_ai.agent.name"]) == "${agent}"\n| where tostring(ip["gen_ai.evaluation.azure_ai_scheduled"]) == "time_based"\n| summarize samples = count(), passRate = countif(tostring(p["gen_ai.evaluation.score.label"]) == "pass") * 1.0 / count()\n| where samples >= 30 and passRate < 0.75`,
        },
      ],
      action: {
        file: "09-quality-alert.yml",
        dispatch: "gh workflow run 09-quality-alert.yml     # pull option; also runs on a schedule",
        snippet: "# pull (default)\n- name: Check the score and dispatch the refresh\n  env:\n    GH_TOKEN: ${{ github.token }}\n  run: npm run cli --prefix backend -- alert-check --threshold ${{ vars.ALERT_THRESHOLD || '0.75' }} --dispatch\n\n# push (alternative): 10-refresh-dataset.yml also starts on\non:\n  repository_dispatch:\n    types: [quality-alert]",
      },
    },
    {
      id: "refresh",
      num: "10",
      title: "Refresh the dataset and loop back",
      summary: "Rebuild the dataset with production traces (Mode B), regenerate the rubric, then rejoin the workflow at step 4.",
      dataset: true,
      commands: [
        ...modeB,
        { label: "Regenerate the rubric", cmd: `azd ai eval generate --evaluator --target ${agent} --generation-model gpt-5.6-terra --trace-days 1 --evaluator-name ${rubric} --path ./evals --output-dir evaluators --force --no-prompt` },
        { label: "Then re-run step 4 on the new dataset version", cmd: `azd ai eval run start --eval <new-eval-name> --name baseline --path ./evals --wait --no-prompt` },
      ],
      action: {
        file: "10-refresh-dataset.yml",
        dispatch: "gh workflow run 10-refresh-dataset.yml     # started by the alert in step 9",
        snippet: "- name: Rebuild the dataset with traces\n  run: npm run cli --prefix backend -- build-dataset --mode B --max-samples 20\n- name: Regenerate the rubric\n  working-directory: agent\n  run: azd ai eval generate --evaluator --target support-agent --evaluator-name support-agent-rubric --trace-days 1 --path ./evals --output-dir evaluators --force --no-prompt",
      },
    },
  ];
}

const KEEP_DEPLOY = /^\$ azd (ai agent optimize apply|deploy)|^--- .*(applying|deploying)|SUCCESS|Packaging|Publishing|Deploying|Applied|agent v\d+|Baseline configuration/i;
const KEEP_EVAL = /^\$ azd ai eval|^--- .*evaluating|Run evalrun|quality index|Evaluation "|status:|Waiting for run/i;

function latest(kinds: string[], pred: (j: Job) => boolean = () => true): Job | undefined {
  return listJobs().find((j) => kinds.includes(j.kind) && j.status === "succeeded" && pred(j));
}

const out = (label: string, j: Job | undefined, filter?: RegExp): StepOutput[] =>
  j ? [{ label, job: summary(j), lines: (filter ? j.logs.filter((l) => filter.test(l)) : j.logs).slice(-MAX_LINES) }] : [];

// The recorded output of the command(s) behind a step, taken from the real runs.
export function stepOutputs(id: string): StepOutput[] {
  const mode = (m: string) => latest(["datasets.generate"], (j) => (j.result as { mode?: string } | undefined)?.mode === m);
  switch (id) {
    case "deploy":
      return out("azd deploy", latest(["setup.deploy"]));
    case "dataset":
      return [...out("Mode A: synthetic only", mode("synthetic")), ...out("Mode B: synthetic + traces", mode("synthetic+traces"))];
    case "rubric":
      return [...out("Generate the rubric", latest(["evals.rubric"])), ...out("Publish the reviewed rubric", latest(["evals.rubric.publish"]))];
    case "baseline":
      return out("Baseline evaluation", latest(["evals.run"], (j) => j.title.startsWith("Evaluate agent: baseline")));
    case "optimize":
      return out("Optimizer run", latest(["optimize"]));
    case "deploy-optimized":
      return out("Apply and deploy each candidate", latest(["optimize.evaluate"]), KEEP_DEPLOY);
    case "evaluate-optimized":
      return out("Evaluate each deployed candidate", latest(["optimize.evaluate"]), KEEP_EVAL);
    case "monitoring":
      return out("Enable continuous evaluation", latest(["monitoring.enable"]));
    case "alert":
      return out("Alert check", latest(["alert.check"]));
    case "refresh":
      return out("Refresh run (Mode B)", mode("synthetic+traces"));
    default:
      return [];
  }
}
