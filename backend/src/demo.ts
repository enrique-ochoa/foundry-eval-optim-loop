import fs from "node:fs";
import path from "node:path";
import type { NextFunction, Request, Response } from "express";
import { DEMO_DIR, DEMO_MODE, DEMO_SNAPSHOTS, dirs, readJson } from "./paths.js";
import { loadValues, restore } from "./placeholders.js";

export interface DemoMeta {
  recordedAt: string;
  agent?: string;
  agentVersion?: string;
  notes?: string[];
}

export const DEMO_META_FILE = path.join(DEMO_DIR, "meta.json");

// Endpoints that read live Azure services. In demo mode they are answered from recorded snapshots.
const LIVE_GETS = [/^\/context$/, /^\/steps$/, /^\/alert\/status$/, /^\/evals\/options$/, /^\/monitoring$/, /^\/traces\/overview$/, /^\/traces\/turns$/, /^\/traces\/turns\/[^/]+$/];

// Recorded trace snapshots use one wide window, so every look-back selection maps to it.
export function snapshotKey(urlPath: string, query: Record<string, unknown>): string {
  const q = { ...query };
  if (urlPath.startsWith("/traces/")) {
    delete q.hours;
    delete q.limit;
  }
  const qs = Object.keys(q)
    .sort()
    .map((k) => `${k}=${String(q[k])}`)
    .join("&");
  const raw = qs ? `${urlPath}?${qs}` : urlPath;
  return raw.replace(/^\//, "").replace(/[^a-zA-Z0-9._=&-]+/g, "_");
}

export function snapshotFile(key: string): string {
  return path.join(DEMO_SNAPSHOTS, `${key}.json`);
}

export function demoMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (!DEMO_MODE) return next();

  // Recorded data carries __PLACEHOLDER__ tokens; fill them from the local (git-ignored) values file when it exists.
  const values = loadValues();
  if (Object.keys(values).length) {
    const send = res.send.bind(res);
    res.send = ((body?: unknown) => send(typeof body === "string" ? restore(body, values) : body)) as typeof res.send;
  }

  if (req.path === "/demo") {
    res.json({ demo: true, ...readJson<DemoMeta>(DEMO_META_FILE, { recordedAt: "" }) });
    return;
  }

  if (req.method !== "GET") {
    res.status(403).json({ demo: true, error: "Demo mode shows pre-run results only. Nothing is executed live." });
    return;
  }

  const analysis = /^\/evals\/runs\/([^/]+)\/analysis$/.exec(req.path);
  if (analysis) {
    const cached = readJson<unknown>(path.join(dirs.results, `${analysis[1]}.analysis.json`), null);
    if (cached) res.json(cached);
    else res.status(404).json({ demo: true, error: "No recorded failure analysis for this run." });
    return;
  }

  if (LIVE_GETS.some((r) => r.test(req.path))) {
    const file = snapshotFile(snapshotKey(req.path, req.query as Record<string, unknown>));
    if (fs.existsSync(file)) {
      res.type("application/json").send(fs.readFileSync(file, "utf8"));
    } else if (req.path === "/traces/turns") {
      res.json([]);
    } else {
      res.status(404).json({ demo: true, error: "Not part of the recorded results." });
    }
    return;
  }

  next();
}
