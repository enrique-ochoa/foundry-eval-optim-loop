import { spawn, spawnSync } from "node:child_process";
import { AGENT_DIR, INFRA_DIR } from "./paths.js";
import { runCommand, type Job } from "./jobs.js";
import { getCtx } from "./env.js";
import path from "node:path";

// Required by the Foundry azd guidance; set inline for child processes only, never persisted.
const AZD_ENV = {
  AZURE_DEV_USER_AGENT: "microsoft_foundry_skill",
  AZD_SKIP_UPDATE_CHECK: "true",
  NO_COLOR: "1",
};

export function azdJob(kind: string, title: string, args: string[], parse?: (job: Job) => unknown): Job {
  return runCommand(kind, title, "azd", args, { cwd: AGENT_DIR, env: AZD_ENV, parse });
}

export function azJob(kind: string, title: string, args: string[], parse?: (job: Job) => unknown): Job {
  return runCommand(kind, title, "az", args, { cwd: AGENT_DIR, env: { NO_COLOR: "1" }, parse });
}

const IS_WIN = process.platform === "win32";
const q = (a: string) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);

// Same as execStep but without echoing output; used for status polling.
export function execQuiet(cmd: string, args: string[], cwd = AGENT_DIR): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const env = { ...process.env, ...AZD_ENV };
    const child = IS_WIN
      ? spawn([cmd, ...args].map(q).join(" "), { cwd, env, shell: true })
      : spawn(cmd, args, { cwd, env });
    let out = "";
    child.stdout?.on("data", (d: Buffer) => (out += d.toString("utf8")));
    child.stderr?.on("data", (d: Buffer) => (out += d.toString("utf8")));
    child.on("error", () => resolve({ code: -1, out }));
    child.on("close", (code) => resolve({ code, out }));
  });
}

// Runs a command as one step of a multi-step task, streaming output into the task log.
export function execStep(
  api: { log: (line: string) => void },
  cmd: string,
  args: string[],
  opts: { cwd?: string; allowFail?: boolean } = {}
): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    api.log(`$ ${[cmd, ...args].map(q).join(" ")}`);
    const env = { ...process.env, ...AZD_ENV };
    const child = IS_WIN
      ? spawn([cmd, ...args].map(q).join(" "), { cwd: opts.cwd ?? AGENT_DIR, env, shell: true })
      : spawn(cmd, args, { cwd: opts.cwd ?? AGENT_DIR, env });
    let out = "";
    const onData = (d: Buffer) => {
      const s = d.toString("utf8");
      out += s;
      api.log(s);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0 && !opts.allowFail) reject(new Error(`${cmd} ${args.slice(0, 4).join(" ")} exited with code ${code}`));
      else resolve({ code, out });
    });
  });
}

// Synchronous capture for short, read-only commands (versions, env checks).
export function capture(cmd: string, args: string[], timeoutMs = 30000): { code: number | null; out: string } {
  const isWin = process.platform === "win32";
  const r = spawnSync(isWin ? [cmd, ...args].join(" ") : cmd, isWin ? [] : args, {
    cwd: AGENT_DIR,
    env: { ...process.env, ...AZD_ENV },
    encoding: "utf8",
    shell: isWin,
    timeout: timeoutMs,
  });
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

export function deployAppInsights(): Job {
  const c = getCtx();
  return azJob("setup.appinsights", "Create Application Insights and connect it to the Foundry project", [
    "deployment",
    "group",
    "create",
    "-g",
    c.resourceGroup,
    "-n",
    "evalloop-appinsights",
    "-f",
    path.join(INFRA_DIR, "appinsights.bicep"),
    "-p",
    `accountName=${c.accountName}`,
    `projectName=${c.projectName}`,
    "--query",
    "properties.outputs",
    "-o",
    "json",
  ]);
}
