// Records the current results into demo-data/ so the UI can show them read-only (DEMO_MODE=1).
// Needs the normal backend running on PORT (default 8787) because live-only views are snapshotted through its API.
import fs from "node:fs";
import path from "node:path";
import { DEMO_DIR, DEMO_SNAPSHOTS, REPO_ROOT } from "./paths.js";
import { DEMO_META_FILE, snapshotFile, snapshotKey, type DemoMeta } from "./demo.js";
import { anonymize, loadValues, VALUES_FILE } from "./placeholders.js";

const LIVE_STATE = path.join(REPO_ROOT, ".foundry");
const DEMO_STATE = path.join(DEMO_DIR, "state");
const BASE = `http://127.0.0.1:${process.env.PORT ?? 8787}/api`;
const TURN_DETAILS = Number(process.env.DEMO_TURN_DETAILS ?? 40);
const WINDOW_HOURS = 720;

const home = process.env.USERPROFILE ?? "";
// Local account identifiers are taken from the environment, never hardcoded in this file.
const userName = home ? path.basename(home) : "";
const replacements: Array<[RegExp, string]> = [
  [/C:(\\\\|\\|\/)GitHub_Repos(\\\\|\\|\/)foundry-eval-loop-demo/gi, "<repo>"],
  [/C:(\\\\|\\|\/)Users(\\\\|\\|\/)[^\\/"\s]+/gi, "<home>"],
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "user@example.com"],
];
let subscriptionName = "";

const placeholderValues = loadValues();
if (!Object.keys(placeholderValues).length) {
  console.warn(`Warning: ${VALUES_FILE} not found. Subscription, resource names and ids will NOT be replaced with placeholders. Create it from config/demo-values.example.json and run \`npm run demo:sanitize --prefix backend\`.`);
}

function sanitize(text: string, secrets: string[]): string {
  let out = text;
  for (const [re, to] of replacements) out = out.replace(re, to);
  for (const s of secrets) if (s) out = out.split(s).join("00000000-0000-0000-0000-000000000000");
  if (home) out = out.split(home).join("<home>");
  if (userName.length > 2) out = out.split(userName).join("user");
  if (subscriptionName.length > 2) out = out.split(subscriptionName).join("subscription");
  return anonymize(out, placeholderValues);
}

async function get<T>(p: string): Promise<T> {
  const r = await fetch(`${BASE}${p}`);
  if (!r.ok) throw new Error(`${p} -> HTTP ${r.status}`);
  return (await r.json()) as T;
}

function copyTree(src: string, dst: string, secrets: string[], skip: (f: string, text: string) => boolean): number {
  if (!fs.existsSync(src)) return 0;
  let n = 0;
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) {
      n += copyTree(s, d, secrets, skip);
      continue;
    }
    const text = fs.readFileSync(s, "utf8");
    if (skip(s, text)) continue;
    fs.mkdirSync(path.dirname(d), { recursive: true });
    fs.writeFileSync(d, sanitize(text, secrets), "utf8");
    n++;
  }
  return n;
}

async function main(): Promise<void> {
  const mode = await fetch(`${BASE}/demo`);
  if (mode.ok) throw new Error("Cannot export from a demo-mode backend. Start the live backend with npm run start:live --prefix backend.");
  if (mode.status !== 404) throw new Error(`Cannot determine backend mode: /demo -> HTTP ${mode.status}`);

  const ctx = await get<any>("/context");
  subscriptionName = String(ctx.tools?.azAccount?.name ?? "");
  const secrets = [String(ctx.ctx?.subscriptionId ?? ""), String(ctx.ctx?.logAnalyticsWorkspaceId ?? "")].filter(Boolean);

  fs.rmSync(DEMO_DIR, { recursive: true, force: true });
  fs.mkdirSync(DEMO_SNAPSHOTS, { recursive: true });

  const save = (urlPath: string, query: Record<string, unknown>, data: unknown) => {
    const file = snapshotFile(snapshotKey(urlPath, query));
    fs.writeFileSync(file, sanitize(JSON.stringify(data), secrets), "utf8");
  };

  save("/context", {}, ctx);
  console.log("snapshot: context");

  for (const [p, label] of [["/steps", "steps"], ["/alert/status", "alert status"], ["/evals/options", "eval options"], ["/monitoring", "monitoring"]] as const) {
    try {
      save(p, {}, await get(p));
      console.log(`snapshot: ${label}`);
    } catch (e) {
      console.warn(`skipped ${label}: ${(e as Error).message}`);
    }
  }

  try {
    save("/traces/overview", { hours: WINDOW_HOURS }, await get(`/traces/overview?hours=${WINDOW_HOURS}`));
    const turns = await get<any[]>(`/traces/turns?hours=${WINDOW_HOURS}&limit=300`);
    save("/traces/turns", { hours: WINDOW_HOURS, limit: 300 }, turns);
    save("/traces/turns", { hours: WINDOW_HOURS, limit: 300, failed: "true" }, turns.filter((t) => t.success === false || t.failed));
    let detailed = 0;
    const failedFirst = [...turns].sort((a, b) => Number(Boolean(b.failed || b.success === false)) - Number(Boolean(a.failed || a.success === false)));
    for (const t of failedFirst.slice(0, TURN_DETAILS)) {
      const id = String(t.operationId ?? t.operation_Id);
      try {
        save(`/traces/turns/${id}`, {}, await get(`/traces/turns/${encodeURIComponent(id)}`));
        detailed++;
      } catch {
        /* skip a trace that can no longer be read */
      }
    }
    console.log(`snapshot: traces (${turns.length} conversations, ${detailed} with full detail)`);
  } catch (e) {
    console.warn(`skipped traces: ${(e as Error).message}`);
  }

  // Raw evaluator exports are large and only needed to re-score; running jobs and archived candidate files are noise.
  const skip = (file: string, text: string) => {
    const base = path.basename(file);
    if (base.endsWith(".raw.json")) return true;
    if (base.startsWith("candidates.archive-")) return true;
    if (file.includes(`${path.sep}jobs${path.sep}`)) {
      try {
        return JSON.parse(text).status === "running";
      } catch {
        return true;
      }
    }
    return false;
  };
  const files = copyTree(LIVE_STATE, DEMO_STATE, secrets, skip);
  console.log(`state: ${files} files copied`);

  const versions = Array.isArray(ctx.versions) ? ctx.versions : [];
  const live = versions[0];
  const meta: DemoMeta = {
    recordedAt: new Date().toISOString(),
    agent: ctx.ctx?.agentName,
    agentVersion: live?.version ? String(live.version) : undefined,
    notes: [`Trace views show the last ${WINDOW_HOURS / 24} days at recording time.`],
  };
  fs.writeFileSync(DEMO_META_FILE, JSON.stringify(meta, null, 2), "utf8");
  console.log(`done: ${DEMO_DIR}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
