import { kql, AGENT_REQUEST_FILTER, type Row } from "./appinsights.js";
import { getCtx } from "./env.js";

const num = (v: unknown) => (v === null || v === undefined || v === "" ? 0 : Number(v));

// gen_ai message arrays look like [{"role":"user","parts":[{"type":"text","content":"..."}]}]
export function messageText(json: string | undefined | null, role: "user" | "assistant", which: "first" | "last"): string {
  if (!json) return "";
  try {
    const msgs = JSON.parse(json) as any[];
    const texts = msgs
      .filter((m) => m.role === role)
      .map((m) =>
        (m.parts ?? [])
          .filter((p: any) => p.type === "text")
          .map((p: any) => p.content)
          .join("\n")
      )
      .filter((t: string) => t.trim());
    if (!texts.length) return "";
    return which === "first" ? texts[0] : texts[texts.length - 1];
  } catch {
    return "";
  }
}

export async function overview(hours: number) {
  const agent = getCtx().agentName;
  const h = Math.max(1, Math.min(hours, 24 * 30));
  const reqBase = `requests | where timestamp > ago(${h}h) | where ${AGENT_REQUEST_FILTER(agent)} | extend version=tostring(customDimensions["gen_ai.agent.version"])`;
  const [byVersion, series, tools, tokens, errors] = await Promise.all([
    kql(`${reqBase} | summarize requests=count(), failures=countif(success == false), avgMs=avg(duration), p50Ms=percentile(duration,50), p95Ms=percentile(duration,95) by version | order by version desc`),
    kql(`${reqBase} | summarize requests=count(), failures=countif(success == false), avgMs=avg(duration) by bin(timestamp, ${h <= 3 ? "5m" : h <= 24 ? "30m" : "6h"}) | order by timestamp asc`),
    kql(`dependencies | where timestamp > ago(${h}h) | where name startswith "execute_tool " | extend tool=replace_string(name, "execute_tool ", "") | summarize calls=count(), failures=countif(success == false), avgMs=avg(duration) by tool | order by calls desc`),
    kql(`dependencies | where timestamp > ago(${h}h) | where name startswith "chat " | summarize llmCalls=count(), inputTokens=sum(toint(customDimensions["gen_ai.usage.input_tokens"])), outputTokens=sum(toint(customDimensions["gen_ai.usage.output_tokens"])), avgMs=avg(duration)`),
    kql(`exceptions | where timestamp > ago(${h}h) | summarize n=count() by type, outerMessage=substring(outerMessage, 0, 160) | order by n desc | take 10`),
  ]);
  const t = tokens[0] ?? {};
  return {
    hours: h,
    agent,
    byVersion: byVersion.map((r) => ({ ...r, requests: num(r.requests), failures: num(r.failures), avgMs: Math.round(num(r.avgMs)), p50Ms: Math.round(num(r.p50Ms)), p95Ms: Math.round(num(r.p95Ms)) })),
    series: series.map((r) => ({ timestamp: r.timestamp, requests: num(r.requests), failures: num(r.failures), avgMs: Math.round(num(r.avgMs)) })),
    tools: tools.map((r) => ({ tool: r.tool, calls: num(r.calls), failures: num(r.failures), avgMs: Math.round(num(r.avgMs)) })),
    tokens: { llmCalls: num(t.llmCalls), inputTokens: num(t.inputTokens), outputTokens: num(t.outputTokens), avgLlmMs: Math.round(num(t.avgMs)) },
    errors,
  };
}

export interface TraceTurn {
  timestamp: string;
  operationId: string;
  version: string;
  responseId: string;
  conversationId: string;
  durationMs: number;
  success: boolean;
  question: string;
  answer: string;
  tools: string[];
  toolErrors: number;
  llmCalls: number;
  inputTokens: number;
  outputTokens: number;
}

export async function listTurns(hours: number, limit = 200, onlyFailed = false): Promise<TraceTurn[]> {
  const agent = getCtx().agentName;
  const h = Math.max(1, Math.min(hours, 24 * 30));
  const q = `
let reqs = requests
  | where timestamp > ago(${h}h)
  | where ${AGENT_REQUEST_FILTER(agent)}
  ${onlyFailed ? "| where success == false" : ""}
  | project timestamp, operation_Id, durationMs=duration, success,
      version=tostring(customDimensions["gen_ai.agent.version"]),
      responseId=tostring(customDimensions["azure.ai.agentserver.response_id"]),
      conversationId=tostring(customDimensions["gen_ai.conversation.id"]);
let spans = dependencies
  | where timestamp > ago(${h}h)
  | where name startswith "invoke_agent ${agent}"
  | project operation_Id, st=timestamp, input=tostring(customDimensions["gen_ai.input.messages"]), output=tostring(customDimensions["gen_ai.output.messages"]);
let firstIn = spans | summarize arg_min(st, input) by operation_Id | project operation_Id, input;
let lastOut = spans | summarize arg_max(st, output) by operation_Id | project operation_Id, output;
let tools = dependencies
  | where timestamp > ago(${h}h)
  | where name startswith "execute_tool " and name != "execute_tool multi_tool_use.parallel"
  | summarize tools=make_list(replace_string(name, "execute_tool ", "")), toolErrors=countif(success == false) by operation_Id;
let llm = dependencies
  | where timestamp > ago(${h}h)
  | where name startswith "chat "
  | summarize llmCalls=count(), inTok=sum(toint(customDimensions["gen_ai.usage.input_tokens"])), outTok=sum(toint(customDimensions["gen_ai.usage.output_tokens"])) by operation_Id;
reqs
| join kind=leftouter firstIn on operation_Id
| join kind=leftouter lastOut on operation_Id
| join kind=leftouter tools on operation_Id
| join kind=leftouter llm on operation_Id
| project timestamp, operation_Id, version, responseId, conversationId, durationMs, success, input, output, tools, toolErrors, llmCalls, inTok, outTok
| order by timestamp desc
| take ${Math.max(1, Math.min(limit, 2000))}`;
  const rows = await kql(q);
  return rows.map((r: Row) => ({
    timestamp: r.timestamp,
    operationId: r.operation_Id,
    version: r.version,
    responseId: r.responseId,
    conversationId: r.conversationId,
    durationMs: Math.round(num(r.durationMs)),
    success: String(r.success).toLowerCase() === "true",
    question: messageText(r.input, "user", "last"),
    answer: messageText(r.output, "assistant", "last"),
    tools: Array.isArray(r.tools) ? r.tools : r.tools ? JSON.parse(r.tools) : [],
    toolErrors: num(r.toolErrors),
    llmCalls: num(r.llmCalls),
    inputTokens: num(r.inTok),
    outputTokens: num(r.outTok),
  }));
}

export async function traceDetail(operationId: string) {
  if (!/^[a-f0-9]{16,64}$/i.test(operationId)) throw new Error("Invalid operation id");
  const rows = await kql(`
union requests, dependencies, exceptions
| where operation_Id == "${operationId}"
| project timestamp, itemType, name, duration=todouble(duration), success, id, parentId=operation_ParentId, type=tostring(column_ifexists("type", "")), customDimensions
| order by timestamp asc`);
  if (!rows.length) return { operationId, spans: [] };
  const t0 = Date.parse(rows[0].timestamp);
  const spans = rows.map((r) => {
    let dims: Record<string, any> = {};
    try {
      dims = typeof r.customDimensions === "string" ? JSON.parse(r.customDimensions) : r.customDimensions ?? {};
    } catch {
      /* ignore */
    }
    const keep: Record<string, string> = {};
    for (const [k, v] of Object.entries(dims)) {
      if (/^(gen_ai\.|error|azure\.ai\.agentserver\.(response|conversation))/.test(k) && !/tool\.definitions/.test(k)) keep[k] = String(v).slice(0, 3000);
    }
    return {
      id: r.id,
      parentId: r.parentId,
      itemType: r.itemType,
      name: r.name,
      type: r.type,
      offsetMs: Math.max(0, Date.parse(r.timestamp) - t0),
      durationMs: Math.round(num(r.duration)),
      success: r.success === null || r.success === undefined ? true : String(r.success).toLowerCase() === "true",
      attributes: keep,
    };
  });
  return { operationId, spans };
}
