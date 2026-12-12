import fs from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "./paths.js";

// Environment-specific values (subscription, resource names, ids) are committed as __PLACEHOLDER__ tokens.
// config/demo-values.local.json (git-ignored) maps each token to the real value; config/demo-values.example.json is the generic template.
export const VALUES_FILE = path.join(REPO_ROOT, "config", "demo-values.local.json");
export const EXAMPLE_FILE = path.join(REPO_ROOT, "config", "demo-values.example.json");

const TOKEN = /^__[A-Z][A-Z0-9_]*__$/;
export const UNRESOLVED = /__[A-Z][A-Z0-9_]*__/;

export type Values = Record<string, string>;

export function loadValues(file = VALUES_FILE): Values {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(raw).filter(([k, v]) => TOKEN.test(k) && typeof v === "string" && v.length > 0)) as Values;
  } catch {
    return {};
  }
}

// placeholder -> real value
export function restore(text: string, values: Values = loadValues()): string {
  let out = text;
  for (const [token, value] of Object.entries(values)) out = out.split(token).join(value);
  return out;
}

const ZERO_GUID = "00000000-0000-0000-0000-000000000000";

// Values that are not worth a placeholder: replaced for good with generic ones.
function replaceFixed(text: string): string {
  return text
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "user@example.com")
    .replace(/(x-ms-client-request-id=)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, (_match, prefix: string) => `${prefix}${ZERO_GUID}`);
}

// real value -> placeholder (longest values first so a value that contains another is replaced whole)
export function anonymize(text: string, values: Values = loadValues()): string {
  let out = replaceFixed(text);
  const entries = Object.entries(values).sort((a, b) => b[1].length - a[1].length);
  for (const [token, value] of entries) out = out.split(value).join(token);
  return out;
}
