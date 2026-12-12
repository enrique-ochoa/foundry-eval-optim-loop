# Backend API contract

Base URL: `http://127.0.0.1:8787/api` (Vite dev server proxies `/api` to it). All bodies are JSON.
Long-running work returns a **Job summary**; stream logs over SSE and read the final `result` with `GET /jobs/:id`.

```ts
type JobStatus = "running" | "succeeded" | "failed" | "cancelled";
interface JobSummary { id: string; kind: string; title: string; command?: string; status: JobStatus;
  startedAt: string; endedAt?: string; exitCode?: number | null; result?: unknown; error?: string; logCount: number }
// SSE  GET /jobs/:id/stream  -> events:  {type:"log", line:string} | {type:"status", status:JobStatus, job:JobSummary}
```

| Method | Path | Notes |
|---|---|---|
| GET | `/jobs` | JobSummary[] newest first |
| GET | `/jobs/:id` | `Job` = JobSummary + `logs: string[]` + `result` |
| POST | `/jobs/:id/cancel` | `{cancelled:boolean}` |

**Heavy jobs** (evaluation, optimization, workload, candidate evaluation) are serialized: starting one while another runs returns `409 { error }`. Scheduled continuous evaluation is paused while a heavy job runs.

**Demo mode** (the default with `npm start` or `npm run dev`, `DEMO_MODE=1`): `GET /demo` returns `{ demo:true, recordedAt, agent, agentVersion }`; every non-GET request returns `403`; live-service views (`/context`, `/evals/options`, `/monitoring`, `/traces/*`) are answered from `demo-data/snapshots`, and everything else from `demo-data/state`. Use `npm run start:live` or `npm run dev:live` to enable live mode. Recorded data carries `__PLACEHOLDER__` tokens for environment-specific values; if `config/demo-values.local.json` (git-ignored) exists, every response has its tokens replaced with those values.

## Workflow steps (10-step workflow)
| Method | Path | Notes |
|---|---|---|
| GET | `/steps` | `{id,num,title,summary,dataset?,commands:{label,cmd}[],action:{file,dispatch,snippet}}[]` with this project's real values |
| GET | `/steps/:id/output` | `{label, job:{id,title,status,startedAt,endedAt}, lines:string[]}[]`: the recorded output of the step's command(s), taken from real job logs |
| POST | `/datasets/generate` | `{mode:"A"|"B", maxSamples?, generationModel?, instruction?}` -> job `datasets.generate`. A: `azd ai eval generate --dataset --from prompt`. B: data-generation job with a traces source, downloaded with `azd ai eval dataset download`, merged into the latest Mode A version. Creates a new dataset version with `mode` `synthetic` / `synthetic+traces` |
| POST | `/optimize/:id/deploy` | `{candidateId}` -> job `optimize.deploy` (`optimize apply` + `azd deploy`; the candidate stays live) |
| POST | `/optimize/:id/rollback` | -> job `optimize.rollback` (restore the baseline source and redeploy) |
| GET | `/alert/status` | `{threshold, metric, evalName, points:{runId,createdAt,scored,passed,score,weakest}[], latest, breached, skipped}` from the continuous-evaluation runs |
| PUT | `/alert/threshold` | `{threshold}` (0-1, default 0.75) |
| POST | `/alert/check` | `{threshold?, dispatch?}` -> job `alert.check`; with `dispatch` runs `gh workflow run 10-refresh-dataset.yml` when breached |

## Setup (step 1)
| GET | `/context` | `{ ctx:{envName,projectEndpoint,projectId,subscriptionId,resourceGroup,accountName,projectName,agentName,modelDeployment,appInsightsResourceId?,logAnalyticsWorkspaceId?}, tools:{azd,agentsExtension,azAccount:{name,user}|null}, versions: {id,version,status,createdAt,model?}[] | {error}, appInsights:{resourceId?,name?,connected}, deployments:{name,model}[], baseline:{metadata,instructions,tools} }` |
| POST | `/setup/appinsights` | Job. Creates App Insights + links it to the Foundry project + grants the project identity read access |
| POST | `/setup/deploy` | Job. `azd deploy` of the agent |
| POST | `/agent/invoke` `{message}` | `{text, toolCalls:[{name,arguments,output?}], responseId?, agentVersion?, inputTokens, outputTokens, latencyMs, status}` |
| GET | `/agent/info` | `{ name, kind: "hosted"|"prompt"|"unknown", description?, runtime?, protocols: string[] }` read from the agent service in `agent/azure.yaml` (also served in demo mode) |

## Continuous evaluation / monitoring (step 2)
| GET | `/monitoring` | `{ state:{evalName?,evalId?,options?,enabledAt?}, rule: object|null, runs: {runId,createdAt,status,total,passed,failed,errored,perEvaluator:{name,passed,failed,errored,passRate:number|null}[]}[] }` |
| POST | `/monitoring/enable` `{evaluators:string[], judgeModel:string, intervalHours:number, maxTraces:number, traceDays:1|7|30}` | Job |
| POST | `/monitoring/run-now` | Job. Evaluates recent traces immediately |
| DELETE | `/monitoring` | `{deleted:boolean}` |
Defaults: evaluators `["builtin.task_adherence","builtin.relevance","builtin.task_completion","builtin.intent_resolution"]`, intervalHours 1, maxTraces 50, traceDays 1.

## Synthetic workload (step 3)
| GET | `/workload/defaults` | `{ defaults:{count,concurrency,personas[],mix:Record<category,number>,useLlm,seed}, categories:string[], personas:string[] }` |
| POST | `/workload` `{count,concurrency,personas,mix,useLlm,seed}` | Job; `result` = `{total,succeeded,failed,avgLatencyMs,p95LatencyMs,totalTokens,byCategory,byVersion}`. count 1..500, concurrency 1..16 |
| GET | `/workloads` | run summaries `{id,startedAt,endedAt?,config,summary?}[]` |
| GET | `/workloads/:id` | full run incl. `records:[{index,category,persona,prompt,expect:{behavior,tools,mustMention,mustNotMention},reply?:AgentReply,error?}]` |

## Traces (step 4)
| GET | `/traces/overview?hours=24` | `{hours,agent,byVersion:{version,requests,failures,avgMs,p50Ms,p95Ms}[], series:{timestamp,requests,failures,avgMs}[], tools:{tool,calls,failures,avgMs}[], tokens:{llmCalls,inputTokens,outputTokens,avgLlmMs}, errors:any[]}` |
| GET | `/traces/turns?hours=24&limit=200&failed=false` | `{timestamp,operationId,version,responseId,conversationId,durationMs,success,question,answer,tools:string[],toolErrors,llmCalls,inputTokens,outputTokens}[]` |
| GET | `/traces/turns/:operationId` | `{operationId, spans:{id,parentId,itemType,name,type,offsetMs,durationMs,success,attributes:Record<string,string>}[]}` |
| POST | `/traces/query` `{query}` | rows (KQL against the App Insights resource; classic tables `requests`, `dependencies`, `customEvents`, `traces`, `exceptions`) |

## Datasets (steps 5 & 6)
| POST | `/datasets/harvest` `{hours,max,agentVersion?}` | Job; result `{added,total,duplicates}` |
| GET | `/datasets/candidates` | `Candidate[]` = `{id,timestamp,question,answer,tools,durationMs,version,responseId,success,toolErrors,category?,persona?,expect?,groundTruth,flags:string[],suggested:"accept"|"reject",status:"pending"|"accepted"|"rejected"}` |
| PATCH | `/datasets/candidates/:id` `{status?,question?,groundTruth?}` | Candidate |
| POST | `/datasets/candidates/bulk` `{ids:string[]|"suggested", status}` | `{updated}`; `"suggested"` applies each pending candidate's own suggestion |
| GET | `/datasets` | `{datasets:{[name]:{versions:{version,createdAt,count,holdoutCount,file,holdoutFile,optimizeFile,categories,lineage:{operationIds,sourceHours?,parent?},note?}[]}}}` |
| POST | `/datasets` `{name?,note?,hours?}` | creates the next immutable version from accepted candidates (min 5); returns the version |
| GET | `/datasets/:name/versions/:v/rows?split=full|holdout|optimize` | rows `{id,query,ground_truth?,description,category,persona?,expected_tools?,source_operation_id}` |

## Evaluators & rubrics (step 7)
| GET | `/evals/options` | `{ builtins:{id,label,description}[], defaultBuiltins:string[], judgeModel, deployments, declared:{name,source}[], rubric: Rubric|null, rubricInstruction }` |
| POST | `/evals/rubric/generate` `{traceDays,generationModel,instruction}` | Job (azd generates the rubric from traces); result = Rubric |
| GET | `/evals/rubric` | `Rubric = {name,file?,dimensions:{id,description,weight:number,always_applicable:boolean}[],pass_threshold:number}` |
| PUT | `/evals/rubric` `{dimensions,pass_threshold}` | Job: publishes a new rubric version |

## Evaluate & analyze (steps 8 & 9)
| POST | `/evals/run` `{label,kind:"baseline"|"candidate"|"post-deploy"|"regression"|"adhoc",datasetName?,datasetVersion,split:"full"|"holdout"|"optimize",builtins?,includeRubric?,judgeModel?}` | Job; result = EvalRunResult. A run takes several minutes |
| GET | `/evals/runs` | `RunIndexEntry[]` (EvalRunResult without `items`), newest first |
| GET | `/evals/runs/:id` | `EvalRunResult` |
| GET | `/evals/runs/:id/analysis?force=false` | `RunAnalysis` |

```ts
interface EvalRunResult { runId; evalId; evalName; label; kind; agentVersion: string; datasetName; datasetVersion: number;
  split; evaluators: string[]; createdAt; counts:{total,passed,failed,errored,blocked}; passRate: number /*all scored evaluators pass*/;
  qualityIndex: number /*headline: mean of per-evaluator pass rates*/; perEvaluator:{name,pass,fail,error,scored,passRate:number|null,meanScore:number|null}[];
  avgLatencyMs; p95LatencyMs; portalUrl?; items: ItemResult[] }
interface ItemResult { id; query; answer; tools: string[]; category?; latencyMs?; passedAll; errored; blocked /*content-filter*/;
  scores: Record<evaluator,{score:number|null;passed:boolean|null;label?;reason?;status?}> }
interface RunAnalysis { runId; generatedAt; method:"llm"|"heuristic"; fallbackReason?;
  quality:{passRate,qualityIndex,perEvaluator,errored,blocked}; performance:{avgLatencyMs,p95LatencyMs,avgToolCalls,avgAnswerChars};
  byCategory:{category,total,passed,passRate,avgLatencyMs}[];
  clusters:{id,title,description,rootCause,suggestedFix:"instructions"|"tool_descriptions"|"model"|"dataset"|"other",itemIds:(string|number)[],evaluators:string[],categories:string[],examples:{id,query,answer,reasons:string[]}[]}[] }
```

## Optimize, compare, promote (steps 10-12)
| POST | `/optimize` `{datasetVersion,maxCandidates=3,optimizeModel?,evalModel?,builtins?,includeRubric?}` | Job (`azd ai agent optimize`, minutes) |
| GET | `/optimize` | `OptimizeRecord[]` newest first |
| GET | `/optimize/:jobId` | `OptimizeRecord` |
| POST | `/optimize/:jobId/resume` | Job: re-attach polling after a backend restart |
| POST | `/optimize/:jobId/evaluate` `{candidateIds?:string[],datasetVersion,split="holdout"}` | Job: for each candidate, deploys it as an agent version and runs the same eval on the holdout split |
| POST | `/optimize/:jobId/promote` `{candidateId,datasetVersion}` | Job: applies the candidate to the local agent source, `azd deploy`, post-deploy eval and regression gate |
| GET | `/compare?runs=<baselineRunId>,<runId>,...` | `{ baseline: RunIndexEntry, others:{ run: RunIndexEntry, deltas:{qualityIndex,passRate,avgLatencyMs,p95LatencyMs,perEvaluator:{name,baseline:number|null,candidate:number|null,delta:number|null}[]}, categoryDeltas:{category,baseline,candidate,delta}[], improvements:{id,query}[], regressions:{id,query}[], gate:{passed:boolean,reasons:string[]} }[], recommended: string|null }` |

```ts
interface OptimizeRecord { jobId; operationId?; startedAt; endedAt?; status: string; options; evalName;
  raw?: unknown /*service status JSON*/; candidates: OptCandidate[] }
interface OptCandidate { id; label: string; isBaseline: boolean; score: number | null /*overall 0..1*/; scores: Record<string, number>;
  avgLatencyMs?: number; costPerTask?: number;
  tokens?: { total; prompt; completion; cached; avgPerTask? } /*consumed while the optimizer evaluated the candidate*/;
  changes: { instructions?: {before:string;after:string}; model?: {before:string;after:string}; tools?: {name:string;before:string;after:string}[] };
  deployedVersion?: string; holdoutRunId?: string }
```

Notes
* `qualityIndex`, per-evaluator `passRate` and `passRate` are 0..1 fractions.
* Rows whose agent response was blocked by the platform content filter are `blocked` (not agent defects) and excluded from scoring.
* Evaluations and optimizations take minutes; always show the live job log.
