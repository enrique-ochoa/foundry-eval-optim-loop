// Replaces the real environment values in the recorded demo data and the eval datasets with __PLACEHOLDER__ tokens.
// Run it after `demo:export`, or any time real values slip into those files:  npm run demo:sanitize --prefix backend
// It needs config/demo-values.local.json (the real values). It never touches config/ or agent/azure.yaml.
import fs from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "./paths.js";
import { anonymize, loadValues, VALUES_FILE } from "./placeholders.js";

const ROOTS = ["demo-data", path.join("agent", "evals")];
const TEXT = /\.(json|jsonl|md|yaml|yml|txt)$/i;

function walk(dir: string, out: string[]): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (TEXT.test(e.name)) out.push(p);
  }
  return out;
}

const values = loadValues();
if (!Object.keys(values).length) {
  console.error(`No values found in ${VALUES_FILE}. Create it from config/demo-values.example.json first.`);
  process.exit(1);
}

let changed = 0;
let scanned = 0;
for (const file of ROOTS.flatMap((r) => walk(path.join(REPO_ROOT, r), []))) {
  const text = fs.readFileSync(file, "utf8");
  const next = anonymize(text, values);
  scanned++;
  if (next !== text) {
    fs.writeFileSync(file, next, "utf8");
    changed++;
  }
}
console.log(`Scanned ${scanned} files, updated ${changed}.`);
