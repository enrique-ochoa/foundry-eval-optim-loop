import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { dirs, readJson, writeJson } from "./paths.js";

export type JobStatus = "running" | "succeeded" | "failed" | "cancelled";

export interface Job {
  id: string;
  kind: string;
  title: string;
  command?: string;
  status: JobStatus;
  startedAt: string;
  endedAt?: string;
  exitCode?: number | null;
  logs: string[];
  result?: unknown;
  error?: string;
}

const MAX_LOG_LINES = 4000;
const jobs = new Map<string, Job>();
const done = new Map<string, Promise<Job>>();
const children = new Map<string, number>();
export const jobEvents = new EventEmitter();
jobEvents.setMaxListeners(100);

// Jobs that drive the agent and the judge/optimizer models hard; only one runs at a time.
export const HEAVY_KINDS = new Set(["workload", "evals.run", "evals.collect", "optimize", "optimize.evaluate", "optimize.promote", "optimize.deploy", "optimize.rollback", "monitoring.run"]);
export const heavyEvents = new EventEmitter();
export class BusyError extends Error {}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
const SPINNER = /^[|/\\-]\s+/;

export function loadPersistedJobs(): void {
  if (!fs.existsSync(dirs.jobs)) return;
  for (const f of fs.readdirSync(dirs.jobs)) {
    if (!f.endsWith(".json")) continue;
    const j = readJson<Job | null>(path.join(dirs.jobs, f), null);
    if (j && !jobs.has(j.id)) {
      if (j.status === "running") {
        j.status = "failed";
        j.error = "Backend restarted while the job was running.";
      }
      jobs.set(j.id, j);
    }
  }
}

function persist(job: Job): void {
  try {
    writeJson(path.join(dirs.jobs, `${job.id}.json`), job);
  } catch {
    // history is best-effort
  }
}

function appendLog(job: Job, raw: string, state: { last: string }): void {
  for (const piece of raw.split(/\r\n|\r|\n/)) {
    const line = piece.replace(ANSI, "").replace(/\s+$/, "");
    if (!line.trim()) continue;
    // azd animates spinners by re-printing the same text with a different leading glyph.
    const norm = line.replace(SPINNER, "");
    if (norm === state.last) continue;
    state.last = norm;
    job.logs.push(line);
    if (job.logs.length > MAX_LOG_LINES) job.logs.splice(0, job.logs.length - MAX_LOG_LINES);
    jobEvents.emit(job.id, { type: "log", line });
  }
}

function finish(job: Job, status: JobStatus, extra: Partial<Job> = {}): void {
  Object.assign(job, extra, { status, endedAt: new Date().toISOString() });
  jobEvents.emit(job.id, { type: "status", status, job: summary(job) });
  persist(job);
  if (HEAVY_KINDS.has(job.kind)) heavyEvents.emit("end", job);
}

export function summary(job: Job): Omit<Job, "logs"> & { logCount: number } {
  const { logs, ...rest } = job;
  return { ...rest, logCount: logs.length };
}

export function listJobs(): Job[] {
  return [...jobs.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

export function getJob(id: string): Job | undefined {
  return jobs.get(id);
}

export function awaitJob(id: string): Promise<Job> {
  return done.get(id) ?? Promise.resolve(jobs.get(id)!);
}

function newJob(kind: string, title: string, command?: string): Job {
  // Heavy jobs share model capacity (agent, judge, optimizer), so running them concurrently just gets everything throttled.
  if (HEAVY_KINDS.has(kind)) {
    const busy = [...jobs.values()].find((j) => j.status === "running" && HEAVY_KINDS.has(j.kind));
    if (busy) throw new BusyError(`Another heavy job is already running ("${busy.title}"). Wait for it to finish or cancel it first.`);
  }
  const job: Job = { id: randomUUID().slice(0, 8), kind, title, command, status: "running", startedAt: new Date().toISOString(), logs: [] };
  jobs.set(job.id, job);
  jobEvents.emit("created", summary(job));
  if (HEAVY_KINDS.has(kind)) heavyEvents.emit("start", job);
  return job;
}

export interface TaskApi {
  log: (line: string) => void;
  job: Job;
}

// In-process async work (workload, harvesting, API calls) shown as a job with live logs.
export function startTask(kind: string, title: string, fn: (api: TaskApi) => Promise<unknown>): Job {
  const job = newJob(kind, title);
  const state = { last: "" };
  const p = (async () => {
    try {
      const result = await fn({ log: (l) => appendLog(job, l, state), job });
      finish(job, "succeeded", { result });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      appendLog(job, `ERROR: ${msg}`, state);
      finish(job, "failed", { error: msg });
    }
    return job;
  })();
  done.set(job.id, p);
  return job;
}

export interface CommandOptions {
  cwd: string;
  env?: Record<string, string>;
  parse?: (job: Job) => unknown;
}

const IS_WIN = process.platform === "win32";

function quote(a: string): string {
  return /[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a;
}

export function runCommand(kind: string, title: string, cmd: string, args: string[], opts: CommandOptions): Job {
  const shown = [cmd, ...args].map(quote).join(" ");
  const job = newJob(kind, title, shown);
  const state = { last: "" };
  appendLog(job, `$ ${shown}`, state);
  const p = new Promise<Job>((resolve) => {
    // On Windows az is a .cmd shim, so a shell is required; azd.exe works either way.
    const child = IS_WIN
      ? spawn([cmd, ...args].map(quote).join(" "), { cwd: opts.cwd, env: { ...process.env, ...opts.env }, shell: true })
      : spawn(cmd, args, { cwd: opts.cwd, env: { ...process.env, ...opts.env } });
    if (child.pid) children.set(job.id, child.pid);
    child.stdout?.on("data", (d: Buffer) => appendLog(job, d.toString("utf8"), state));
    child.stderr?.on("data", (d: Buffer) => appendLog(job, d.toString("utf8"), state));
    child.on("error", (e) => {
      appendLog(job, `ERROR: ${e.message}`, state);
      finish(job, "failed", { error: e.message, exitCode: -1 });
      resolve(job);
    });
    child.on("close", (code) => {
      children.delete(job.id);
      if (job.status === "cancelled") return resolve(job);
      let result: unknown;
      try {
        result = opts.parse?.(job);
      } catch (e) {
        appendLog(job, `WARN: could not parse output: ${(e as Error).message}`, state);
      }
      if (code === 0) finish(job, "succeeded", { exitCode: code, result });
      else finish(job, "failed", { exitCode: code, result, error: `Command exited with code ${code}` });
      resolve(job);
    });
  });
  done.set(job.id, p);
  return job;
}

export function cancelJob(id: string): boolean {
  const job = jobs.get(id);
  const pid = children.get(id);
  if (!job || job.status !== "running") return false;
  job.status = "cancelled";
  if (pid) {
    if (IS_WIN) spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"]);
    else process.kill(pid, "SIGTERM");
  }
  finish(job, "cancelled");
  return true;
}
