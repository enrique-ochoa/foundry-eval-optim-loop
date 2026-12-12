import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { AGENT_DIR, readJson } from "./paths.js";

export type AzdEnv = Record<string, string>;

// Reads the active azd environment directly from agent/.azure so no azd process is needed per request.
export function getAzdEnv(): AzdEnv {
  const cfg = readJson<{ defaultEnvironment?: string }>(path.join(AGENT_DIR, ".azure", "config.json"), {});
  const envName = cfg.defaultEnvironment;
  if (!envName) return {};
  const file = path.join(AGENT_DIR, ".azure", envName, ".env");
  if (!fs.existsSync(file)) return {};
  const out: AzdEnv = {};
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^([A-Za-z0-9_]+)=(.*)$/.exec(line.trim());
    if (!m) continue;
    let v = m[2];
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  out.AZURE_ENV_NAME ??= envName;
  return out;
}

export interface Ctx {
  envName: string;
  projectEndpoint: string;
  projectId: string;
  subscriptionId: string;
  location: string;
  resourceGroup: string;
  accountName: string;
  projectName: string;
  agentName: string;
  modelDeployment: string;
  appInsightsResourceId?: string;
  logAnalyticsWorkspaceId?: string;
}

export interface AgentInfo {
  name: string;
  // "hosted" agents run your container or code; "prompt" agents are defined by instructions and tools only.
  kind: "hosted" | "prompt" | "unknown";
  description?: string;
  runtime?: string;
  protocols: string[];
}

// Reads the agent service declared in agent/azure.yaml (the service whose host is azure.ai.agent).
export function getAgentInfo(): AgentInfo {
  const fallback: AgentInfo = { name: getCtx().agentName, kind: "unknown", protocols: [] };
  try {
    const doc = YAML.parse(fs.readFileSync(path.join(AGENT_DIR, "azure.yaml"), "utf8")) ?? {};
    const svc = Object.values<any>(doc.services ?? {}).find((s) => s?.host === "azure.ai.agent");
    if (!svc) return fallback;
    return {
      name: String(svc.name ?? fallback.name),
      kind: svc.kind === "hosted" || svc.kind === "prompt" ? svc.kind : "unknown",
      description: svc.description,
      runtime: svc.codeConfiguration?.runtime,
      protocols: (svc.protocols ?? []).map((p: any) => `${p.protocol} ${p.version}`.trim()),
    };
  } catch {
    return fallback;
  }
}

export function getCtx(): Ctx {
  const e = getAzdEnv();
  const projectId = e.AZURE_AI_PROJECT_ID ?? "";
  return {
    envName: e.AZURE_ENV_NAME ?? "",
    projectEndpoint: (e.FOUNDRY_PROJECT_ENDPOINT ?? e.AZURE_AI_PROJECT_ENDPOINT ?? "").replace(/\/$/, ""),
    projectId,
    subscriptionId: e.AZURE_SUBSCRIPTION_ID ?? "",
    location: e.AZURE_LOCATION ?? "",
    resourceGroup: e.AZURE_RESOURCE_GROUP ?? "",
    accountName: e.AZURE_AI_ACCOUNT_NAME ?? "",
    projectName: e.AZURE_AI_PROJECT_NAME ?? "",
    agentName: e.AGENT_NAME ?? "support-agent",
    modelDeployment: e.AZURE_AI_MODEL_DEPLOYMENT_NAME ?? "",
    appInsightsResourceId: e.APPLICATIONINSIGHTS_RESOURCE_ID,
    logAnalyticsWorkspaceId: e.LOG_ANALYTICS_WORKSPACE_ID,
  };
}
