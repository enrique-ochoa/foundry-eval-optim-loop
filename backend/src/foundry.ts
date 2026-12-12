import { getCtx } from "./env.js";
import { getToken, SCOPES } from "./auth.js";

const API = "api-version=v1";

export class FoundryError extends Error {
  constructor(public status: number, message: string, public body?: string) {
    super(message);
  }
}

interface FetchOpts {
  method?: string;
  body?: unknown;
  features?: string;
  retries?: number;
  timeoutMs?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Data-plane call against the project endpoint. `path` must not include the api-version.
export async function foundryFetch<T = any>(path: string, opts: FetchOpts = {}): Promise<T> {
  const ctx = getCtx();
  if (!ctx.projectEndpoint) throw new Error("Foundry project endpoint is not configured (agent/.azure/<env>/.env).");
  const sep = path.includes("?") ? "&" : "?";
  // The OpenAI-compatible /openai/v1 surface rejects an api-version parameter.
  const addVersion = !path.includes("api-version=") && !path.startsWith("/openai/v1");
  const url = `${ctx.projectEndpoint}${path}${addVersion ? `${sep}${API}` : ""}`;
  const retries = opts.retries ?? 3;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const token = await getToken(SCOPES.foundry);
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (opts.features) headers["Foundry-Features"] = opts.features;
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    try {
      const res = await fetch(url, {
        method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: AbortSignal.timeout(opts.timeoutMs ?? 120000),
      });
      const text = await res.text();
      if (res.ok) return (text ? JSON.parse(text) : {}) as T;
      const transient = res.status === 429 || res.status >= 500;
      if (transient && attempt < retries) {
        const retryAfter = Number(res.headers.get("retry-after")) || 0;
        await sleep(Math.max(retryAfter * 1000, 1500 * 2 ** attempt));
        continue;
      }
      throw new FoundryError(res.status, `${opts.method ?? "GET"} ${path} -> ${res.status}: ${text.slice(0, 400)}`, text);
    } catch (e) {
      lastErr = e;
      if (e instanceof FoundryError) throw e;
      if (attempt < retries) {
        await sleep(1500 * 2 ** attempt);
        continue;
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

export const HOSTED = "HostedAgents=V1Preview";
export const EVALS = "Evaluations=V1Preview";

export interface AgentVersion {
  id: string;
  version: string;
  status: string;
  createdAt: string;
  instructionsFile?: string;
  model?: string;
}

export async function listAgentVersions(): Promise<AgentVersion[]> {
  const ctx = getCtx();
  try {
    const r = await foundryFetch<{ data: any[] }>(`/agents/${ctx.agentName}/versions`, { features: HOSTED });
    return r.data
      .map((v) => ({
        id: v.id,
        version: String(v.version),
        status: v.status,
        createdAt: new Date(v.created_at * 1000).toISOString(),
        model: v.definition?.environment_variables?.AZURE_AI_MODEL_DEPLOYMENT_NAME,
      }))
      .sort((a, b) => Number(b.version) - Number(a.version));
  } catch (e) {
    if (e instanceof FoundryError && e.status === 404) return [];
    throw e;
  }
}

export interface ToolCall {
  name: string;
  arguments: string;
  output?: string;
}

export interface AgentReply {
  text: string;
  toolCalls: ToolCall[];
  responseId?: string;
  agentVersion?: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  status: string;
}

export type ChatMessage = { role: "user" | "assistant"; content: string };

export async function invokeAgent(input: string | ChatMessage[]): Promise<AgentReply> {
  const ctx = getCtx();
  const t0 = Date.now();
  const r = await foundryFetch<any>(`/agents/${ctx.agentName}/endpoint/protocols/openai/responses`, {
    method: "POST",
    body: { input, stream: false },
    timeoutMs: 180000,
  });
  const out: any[] = r.output ?? [];
  const calls = new Map<string, ToolCall>();
  let text = "";
  for (const item of out) {
    if (item.type === "function_call") calls.set(item.call_id, { name: item.name, arguments: item.arguments });
    else if (item.type === "function_call_output") {
      const c = calls.get(item.call_id);
      if (c) c.output = typeof item.output === "string" ? item.output : JSON.stringify(item.output);
    } else if (item.type === "message") {
      text = (item.content ?? []).filter((c: any) => c.type === "output_text").map((c: any) => c.text).join("\n") || text;
    }
  }
  return {
    text,
    toolCalls: [...calls.values()],
    responseId: r.response_id ?? r.id,
    agentVersion: r.agent_reference?.version,
    inputTokens: r.usage?.input_tokens ?? 0,
    outputTokens: r.usage?.output_tokens ?? 0,
    latencyMs: Date.now() - t0,
    status: r.status ?? "unknown",
  };
}

export async function listDeployments(): Promise<{ name: string; model: string }[]> {
  const r = await foundryFetch<{ value?: any[]; data?: any[] }>(`/deployments`);
  return (r.value ?? r.data ?? []).map((d) => ({ name: d.name, model: d.modelName ?? d.model?.name ?? d.name }));
}

export async function listConnections(): Promise<any[]> {
  const r = await foundryFetch<{ value: any[] }>(`/connections`);
  return r.value ?? [];
}

// Small helper for demo utilities (workload variation, failure clustering) using a project model deployment.
export async function llmText(prompt: string, model?: string, system?: string): Promise<string> {
  const ctx = getCtx();
  const r = await foundryFetch<any>(`/openai/v1/responses`, {
    method: "POST",
    body: { model: model ?? ctx.modelDeployment, input: prompt, instructions: system, store: false },
    timeoutMs: 180000,
  });
  const msgs = (r.output ?? []).filter((o: any) => o.type === "message");
  return msgs.flatMap((m: any) => m.content ?? []).filter((c: any) => c.type === "output_text").map((c: any) => c.text).join("\n");
}
