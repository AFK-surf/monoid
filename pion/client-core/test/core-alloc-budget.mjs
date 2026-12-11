// `core-alloc-gate`'s budgets (`core-alloc-budget.txt`): one `<work>.<count> <n>` line a budget, sorted by key, so two
// changes that move different budgets never touch one line and a conflict on one is solved by taking main's file and
// writing that budget again (`scripts/alloc-budget.mjs --write --keys …`).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const BUDGET_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "core-alloc-budget.txt");
export const WORKS = ["json", "present", "shape", "share"];
export const COUNTS = ["backing", "bytes", "count", "rc"];
export const KEYS = WORKS.flatMap((w) => COUNTS.map((c) => `${w}.${c}`)).sort();
const HEAD = "# core-alloc-gate's budgets (test/core-alloc-gate.test.mjs): one `<work>.<count> <n>` line each, sorted by key.\n"
  + "# Written by `node pion/client-core/scripts/alloc-budget.mjs --write [--keys k,...]`, never by hand.\n";

/// The file read as `{ work: { count, bytes, backing, rc } }`, refused unless it is exactly what `write` makes.
export function parseBudget(text) {
  const lines = text.split("\n").filter((l) => l !== "" && !l.startsWith("#"));
  const keys = lines.map((l) => l.split(" ")[0]);
  if (keys.join("\n") !== KEYS.join("\n")) throw new Error(`core-alloc-budget.txt: its keys must be ${KEYS.join(", ")}, once each, in that order: ${keys.join(", ")}`);
  const out = Object.fromEntries(WORKS.map((w) => [w, {}]));
  for (const l of lines) {
    const m = /^(\w+)\.(\w+) (\d+)$/.exec(l);
    const n = m ? Number(m[3]) : NaN;
    if (!m || !Number.isSafeInteger(n)) throw new Error(`core-alloc-budget.txt: not a \`<work>.<count> <n>\` line: ${l}`);
    out[m[1]][m[2]] = n;
  }
  return out;
}

export function formatBudget(budget) {
  return HEAD + KEYS.map((k) => { const [w, c] = k.split("."); return `${k} ${budget[w][c]}\n`; }).join("");
}

export const readBudget = () => parseBudget(fs.readFileSync(BUDGET_FILE, "utf8"));

/// What was counted written over the budgets `keys` names (every budget when none), the rest left as they are.
export function writeBudget(seen, keys = KEYS) {
  const unknown = keys.filter((k) => !KEYS.includes(k));
  if (unknown.length) throw new Error(`core-alloc-budget.txt has no ${unknown.join(", ")}`);
  const budget = readBudget();
  for (const k of keys) { const [w, c] = k.split("."); budget[w][c] = seen[w][c]; }
  fs.writeFileSync(BUDGET_FILE, formatBudget(budget));
}
