import type { StepOutput } from "../api";

export const percent = (v: number | null | undefined) => (v == null ? "—" : `${Math.round(v * 100)}%`);
export const percent1 = (v: number | null | undefined) => (v == null ? "—" : `${(v * 100).toFixed(1)}%`);
export const evaluatorLabel = (name: string) => name.replace(/^builtin\./, "").replaceAll("_", " ");
export const humanize = (id: string) => id.replaceAll("_", " ");
export const when = (iso: string) => new Date(iso).toLocaleString();
// Recorded data uses __PLACEHOLDER__ tokens for environment-specific values (see config/demo-values.example.json).
export const hasPlaceholder = (text: string) => /__[A-Z][A-Z0-9_]*__/.test(text);
export const compact = (n: number | undefined) =>
  n == null ? "—" : new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: n < 1000 ? 0 : 1 }).format(n);

export function durationLabel(output: StepOutput): string {
  if (!output.job.endedAt) return "In progress";
  const seconds = Math.max(0, Math.round((Date.parse(output.job.endedAt) - Date.parse(output.job.startedAt)) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

// Foundry portal routes under <project>/build. Only routes that appear in recorded azd output are used here.
const isFoundryUrl = (href: string) => {
  try {
    const u = new URL(href);
    return u.protocol === "https:" && u.hostname === "ai.azure.com";
  } catch {
    return false;
  }
};

export function foundryUrls(outputs: StepOutput[]): string[] {
  const found = outputs.flatMap((o) => o.lines.flatMap((line) => line.match(/https:\/\/ai\.azure\.com\/[^\s"'<>]+/g) ?? []));
  return [...new Set(found.map((href) => href.replace(/[),.;]+$/, "")).filter(isFoundryUrl))];
}

export function foundryBase(urls: string[]): string | undefined {
  const url = urls.find((href) => href.includes("/build/"));
  if (!url) return undefined;
  const u = new URL(url);
  return `${u.origin}${u.pathname.slice(0, u.pathname.indexOf("/build/"))}/build`;
}

export const foundryDatasetUrl = (base: string, name: string, version: string) =>
  `${base}/data/datasets/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;

export const foundryEvalUrl = (base: string, evalId: string, runId?: string) =>
  `${base}/evaluations/${encodeURIComponent(evalId)}${runId ? `/run/${encodeURIComponent(runId)}` : ""}`;

export function agentVersionUrl(agentUrl: string, version: string): string {
  const u = new URL(agentUrl);
  u.searchParams.set("version", version);
  return u.toString();
}

export function versionFromUrl(href: string | undefined): string | undefined {
  if (!href) return undefined;
  try {
    return new URL(href).searchParams.get("version") ?? undefined;
  } catch {
    return undefined;
  }
}

// "--- Candidate 2: ..." headings followed by "SUCCESS: ... in 1 minute 26 seconds." lines.
export function deployTimes(lines: string[]): Record<number, string> {
  const out: Record<number, string> = {};
  let current: number | undefined;
  for (const line of lines) {
    const heading = /^--- Candidate (\d+):/.exec(line.trim());
    if (heading) current = Number(heading[1]);
    const done = /^SUCCESS:.* in (.+?)\.?$/.exec(line.trim());
    if (done && current != null) out[current] = done[1];
  }
  return out;
}
