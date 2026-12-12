import { getCtx } from "./env.js";
import { getToken, SCOPES } from "./auth.js";
import { listConnections } from "./foundry.js";

export async function resolveAppInsights(): Promise<{ resourceId?: string; name?: string; connected: boolean }> {
  const ctx = getCtx();
  try {
    const conns = await listConnections();
    const ai = conns.find((c) => String(c.type ?? c.properties?.category ?? "").toLowerCase().includes("appinsights"));
    const target: string | undefined = ai?.target ?? ai?.properties?.target;
    if (target) return { resourceId: target, name: target.split("/").pop(), connected: true };
  } catch {
    // fall through to azd env value
  }
  if (ctx.appInsightsResourceId) return { resourceId: ctx.appInsightsResourceId, name: ctx.appInsightsResourceId.split("/").pop(), connected: false };
  return { connected: false };
}

export type Row = Record<string, any>;

// Queries the App Insights resource (classic schema: requests, dependencies, customEvents, traces).
export async function kql(query: string, timespan?: string): Promise<Row[]> {
  const ai = await resolveAppInsights();
  if (!ai.resourceId) throw new Error("No Application Insights resource is connected to the Foundry project.");
  const token = await getToken(SCOPES.logAnalytics);
  const res = await fetch(`https://api.loganalytics.io/v1${ai.resourceId}/query`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(timespan ? { query, timespan } : { query }),
    signal: AbortSignal.timeout(90000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`KQL failed (${res.status}): ${text.slice(0, 500)}`);
  const t = JSON.parse(text).tables?.[0];
  if (!t) return [];
  const cols: string[] = t.columns.map((c: any) => c.name);
  return t.rows.map((r: any[]) => Object.fromEntries(cols.map((c, i) => [c, r[i]])));
}

export const AGENT_REQUEST_FILTER = (agent: string) =>
  `name == "invoke_agent" and tostring(customDimensions["gen_ai.agent.name"]) == "${agent}"`;
