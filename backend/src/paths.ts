import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

export const REPO_ROOT = path.resolve(here, "..", "..");
export const AGENT_DIR = path.join(REPO_ROOT, "agent");
export const AGENT_SRC_DIR = path.join(AGENT_DIR, "src", "support-agent");
export const BASELINE_DIR = path.join(AGENT_SRC_DIR, ".agent_configs", "baseline");
export const INFRA_DIR = path.join(REPO_ROOT, "infra");
export const DEMO_MODE = process.env.DEMO_MODE === "1";
export const DEMO_DIR = path.join(REPO_ROOT, "demo-data");
export const DEMO_SNAPSHOTS = path.join(DEMO_DIR, "snapshots");
// Demo mode is read-only and serves the recorded results committed under demo-data/state.
export const STATE_DIR = DEMO_MODE ? path.join(DEMO_DIR, "state") : path.join(REPO_ROOT, ".foundry");
export const FRONTEND_DIST = path.join(REPO_ROOT, "frontend", "dist");

export const dirs = {
  jobs: path.join(STATE_DIR, "jobs"),
  workloads: path.join(STATE_DIR, "workloads"),
  datasets: path.join(STATE_DIR, "datasets"),
  results: path.join(STATE_DIR, "results"),
  optimize: path.join(STATE_DIR, "optimize"),
};

export function ensureDirs(): void {
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

export function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), "utf8");
}
