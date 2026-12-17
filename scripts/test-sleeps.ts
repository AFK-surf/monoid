// Tests wait on nothing real (the root AGENTS.md, Checks and compatibility: "Never add sleeps, retries, or longer
// deadlines"): they run on test clocks and simulated networks. What waits on the wall's time in the tests now is
// counted file by file and held in scripts/test-sleeps.allow.json, whose counts only fall: a file waiting more, or a
// file not in the list waiting at all, fails; one waiting less fails too until the list says so (`--write`, which only
// lowers and drops). Given the commit the change starts from (`--base <ref>`: the commit before for a commit, the
// range's start for a push or a full check), the list itself may not hold more than it held there, nor a file it did
// not: a change raising a file's waits and its allowance together fails. Where the list is not there yet, no base is
// given (`check.sh all`), or the change is to how waits are counted (this file, scripts/lex.ts), the counts are held to
// the list alone.
// A call counted: setTimeout, setInterval, usleep, nanosleep, waitFor, until (a method of those names too), and a
// sleep, sleep_ms or sleep_us that is not a method (Rust's thread::sleep and tokio's time::sleep among them; Effect's
// sleep is its clock's). The code is read as code: TypeScript and JavaScript by TypeScript's parser, Rust, Pion and C
// by their tokens (scripts/lex.ts), so a call in a string or a comment is none and `f (x)` is a call. A line that only
// advances a test clock (a sleep on a paused tokio runtime) says so with `test-clock:`. The tests `scripts/side.sh`
// runs (not the same every run, by design) are not counted.
//   node scripts/test-sleeps.ts [--base <ref>]   (prints each file off its count, and fails then)
//   node scripts/test-sleeps.ts --write          (lowers the list to what the files hold; never raises or adds)
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { Node } from "typescript";
import { type Lang, lex } from "./lex.ts";

export const SCOPE = /^(station\/test\/|test\/|e2e\/|pion\/(.+\/)?tests\/|client\/shell\/src\/tests\.rs$)/;
const SOURCE = /\.(ts|mts|cts|js|mjs|cjs|rs|pion|c)$/;
const WAITS = new Set(["setTimeout", "setInterval", "usleep", "nanosleep", "waitFor", "until"]);
const SLEEPS = new Set(["sleep", "sleep_ms", "sleep_us"]);

type Ts = typeof import("typescript");
let tsLoaded: Ts | undefined;
const typescript = (): Ts => (tsLoaded ??= createRequire(import.meta.url)("typescript") as Ts);

const langOf = (file: string): Lang | "ts" => (file.endsWith(".rs") ? "rust" : file.endsWith(".pion") ? "pion" : file.endsWith(".c") ? "c" : "ts");

/// How many real waits a source holds (`file` says its language), a line saying `test-clock:` aside.
export function waits(text: string, file = "x.ts"): number {
  if (!/setTimeout|setInterval|usleep|nanosleep|waitFor|until|sleep/.test(text)) return 0;
  const lines = text.split("\n");
  const clocked = (line: number) => (lines[line - 1] ?? "").includes("test-clock:");
  const lang = langOf(file);
  let n = 0;
  if (lang === "ts") {
    const ts = typescript();
    const kind = /\.(js|mjs|cjs)$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, kind);
    const visit = (node: Node): void => {
      if (ts.isCallExpression(node)) {
        const e = node.expression;
        const name = ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : undefined;
        const counted = name !== undefined && (WAITS.has(name) || (ts.isIdentifier(e) && SLEEPS.has(name)));
        if (counted && !clocked(sf.getLineAndCharacterOfPosition(e.getEnd()).line + 1)) n++;
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return n;
  }
  const toks = lex(text, lang);
  toks.forEach((t, k) => {
    if (t.kind !== "word" || toks[k + 1]?.text !== "(" || clocked(t.line)) return;
    if (WAITS.has(t.text) || (SLEEPS.has(t.text) && toks[k - 1]?.text !== ".")) n++;
  });
  return n;
}

/// The files `scripts/side.sh` runs: its path globs (`e2e/rigs.ts`, `pion/station-host/tests/steady/*.test.ts`).
export function sideFiles(sideSh: string, tracked: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const m of sideSh.matchAll(/(?:e2e|pion|station|test)\/[\w./*-]+\.(?:ts|mjs|rs)/g)) {
    const re = new RegExp(`^${m[0].replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`);
    for (const f of tracked) if (re.test(f)) out.add(f);
  }
  return out;
}

export type Off = { file: string; now: number; allowed: number | undefined };
export type Raised = { file: string; allowed: number; was: number | undefined };

/// The files whose count is not what the list holds, the list as it would be lowered, and, against the list as the
/// base held it (where there was one), each allowance it raised or added.
export function judge(
  counts: ReadonlyMap<string, number>,
  allow: Readonly<Record<string, number>>,
  base?: Readonly<Record<string, number>>,
): { off: Off[]; lowered: Record<string, number>; raised: Raised[] } {
  const off: Off[] = [];
  const lowered: Record<string, number> = {};
  const raised: Raised[] = [];
  const files = new Set([...counts.keys(), ...Object.keys(allow)]);
  for (const file of [...files].sort()) {
    const now = counts.get(file) ?? 0;
    const allowed = allow[file];
    if (now !== (allowed ?? 0)) off.push({ file, now, allowed });
    const kept = Math.min(now, allowed ?? 0);
    if (kept > 0) lowered[file] = kept;
    if (base && allowed !== undefined && allowed > (base[file] ?? 0)) raised.push({ file, allowed, was: base[file] });
  }
  return { off, lowered, raised };
}

if (import.meta.main) {
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter((f) => f !== "");
  const side = sideFiles(readFileSync(join(root, "scripts/side.sh"), "utf8"), tracked);
  const counts = new Map<string, number>();
  for (const f of tracked) {
    if (!SCOPE.test(f) || !SOURCE.test(f) || side.has(f)) continue;
    const n = waits(readFileSync(join(root, f), "utf8"), f);
    if (n > 0) counts.set(f, n);
  }
  const listFile = join(root, "scripts/test-sleeps.allow.json");
  const allow = JSON.parse(readFileSync(listFile, "utf8")) as Record<string, number>;
  const at = process.argv.indexOf("--base");
  const baseRef = at >= 0 ? process.argv[at + 1] : undefined;
  let base: Record<string, number> | undefined;
  if (baseRef) {
    try {
      base = JSON.parse(execFileSync("git", ["show", `${baseRef}:scripts/test-sleeps.allow.json`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })) as Record<string, number>;
    } catch {
      base = undefined; // (the list is not there yet at the base: this change brings it)
    }
    // A change to how waits are counted counts them again: what it finds anew was there before it.
    const recount = execFileSync("git", ["diff", "--name-only", baseRef, "--", "scripts/test-sleeps.ts", "scripts/lex.ts"], { cwd: root, encoding: "utf8" }).trim();
    if (base && recount !== "") {
      console.log(`(${recount.split("\n").join(", ")} changed since ${baseRef}: the list is held to the counts alone)`);
      base = undefined;
    }
  }
  const { off, lowered, raised } = judge(counts, allow, base);
  if (process.argv.includes("--write")) {
    writeFileSync(listFile, `${JSON.stringify(lowered, null, 2)}\n`);
    const up = off.filter((o) => o.now > (o.allowed ?? 0));
    for (const o of up) console.log(`${o.file}: ${o.now} real waits, ${o.allowed ?? "none"} allowed: not raised`);
    process.exit(up.length > 0 ? 1 : 0);
  }
  for (const o of off) {
    if (o.now > (o.allowed ?? 0)) console.log(`${o.file}: ${o.now} real waits in the tests, ${o.allowed ?? "none"} allowed: wait on a test clock or an event (the root AGENTS.md), never the wall`);
    else console.log(`${o.file}: ${o.now} real waits, ${o.allowed} listed: lower the list (node scripts/test-sleeps.ts --write)`);
  }
  for (const r of raised) console.log(`${r.file}: the list allows ${r.allowed}, ${r.was ?? "none"} at ${baseRef}: it only falls`);
  process.exit(off.length + raised.length > 0 ? 1 : 0);
}
