// Tests wait on nothing real (the root AGENTS.md, Checks and compatibility: "Never add sleeps, retries, or longer
// deadlines"): they run on test clocks and simulated networks. What waits on the wall's time in the tests now is
// counted file by file and held in scripts/test-sleeps.allow.json, whose counts only fall: a file waiting more, or a
// file not in the list waiting at all, fails; one waiting less fails too until the list says so (`--write`, which only
// lowers and drops). Given the commit the change starts from (`--base <ref>`: the commit before for a commit, the
// range's start for a push or a full check), each file the change touched is counted as the base had it, by this very
// counter, and may not wait more now: raising a file's waits and its allowance together fails, and so does a change to
// the counter (or scripts/lex.ts) beside a wait it adds. With no base (`check.sh all`) the counts are held to the list.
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
import { extname, join } from "node:path";
import type { Node } from "typescript";
import { type Lang, lex } from "./lex.ts";

export const SCOPE = /^(station\/test\/|test\/|e2e\/|pion\/(.+\/)?tests\/|pion\/.+_test\.pion$|client\/shell\/src\/tests\.rs$)/;
export const PION_UNIT = /^pion\/.+_test\.pion$/;
const SOURCE = /\.(ts|mts|cts|js|mjs|cjs|rs|pion|c)$/;
const WAITS = new Set(["setTimeout", "setInterval", "usleep", "nanosleep", "waitFor", "until"]);
const SLEEPS = new Set(["sleep", "sleep_ms", "sleep_us"]);

// An identifier can precede the arguments, type arguments, an optional chain or a comment.
// Let the parser handle Unicode escapes, non-ASCII trivia and merge conflict markers.
const callStart = new RegExp(String.raw`(?:${[...WAITS, ...SLEEPS].join("|")})\s*[(<?/\u0085\u200b]|\\u|=======|>>>>>>>|\|{7}`);

type Ts = typeof import("typescript");
let tsLoaded: Ts | undefined;
const typescript = (): Ts => (tsLoaded ??= createRequire(import.meta.url)("typescript") as Ts);

const langOf = (file: string): Lang | "ts" => (file.endsWith(".rs") ? "rust" : file.endsWith(".pion") ? "pion" : file.endsWith(".c") ? "c" : "ts");

/// How many real waits a source holds (`file` says its language), a line saying `test-clock:` aside.
export function waits(text: string, file = "x.ts"): number {
  if (!/setTimeout|setInterval|usleep|nanosleep|waitFor|until|sleep/.test(text)) return 0;
  const lang = langOf(file);
  if (lang === "ts" && !callStart.test(text)) return 0;
  const lines = text.split("\n");
  const clocked = (line: number) => (lines[line - 1] ?? "").includes("test-clock:");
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
    const prev = toks[k - 1]?.text;
    const isFnDecl = prev === "fn" || (prev === ":" && toks[k - 2]?.text === ":" && toks[k - 4]?.text === "fn");
    if (isFnDecl) return;
    if (WAITS.has(t.text) || (SLEEPS.has(t.text) && prev !== ".")) n++;
  });
  return n;
}

/// A shell script's commands: each line up to a `#` that begins a word outside quotes (a comment), the rest gone.
export function shellCommands(sh: string): string {
  return sh.split("\n").map((line) => {
    let quote = "";
    for (let i = 0; i < line.length; i++) {
      const c = line[i]!;
      if (quote) { if (c === "\\" && quote === '"') i++; else if (c === quote) quote = ""; continue; }
      if (c === "\\") { i++; continue; }
      if (c === '"' || c === "'") quote = c;
      else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]!))) return line.slice(0, i);
    }
    return line;
  }).join("\n");
}

/// The files `scripts/side.sh` runs: the path globs its commands name (`e2e/rigs.ts`,
/// `pion/station-host/tests/steady/*.test.ts`), never one a comment names.
export function sideFiles(sideSh: string, tracked: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const m of shellCommands(sideSh).matchAll(/(?:e2e|pion|station|test)\/[\w./*-]+\.(?:ts|mjs|rs)/g)) {
    const re = new RegExp(`^${m[0].replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`);
    for (const f of tracked) if (re.test(f)) out.add(f);
  }
  return out;
}

export type Off = { file: string; now: number; allowed: number | undefined };
export type Raised = { file: string; now: number; was: number };

/// Maps each changed path (`newPath`) to the path to read at `--base` (`oldPath` for renames `R...`,
/// `newPath` otherwise — copies `C...` stay mapped to `newPath` so copied waits still count as new).
export function parseDiffBaseMap(nulOutput: string): Map<string, string> {
  const out = new Map<string, string>();
  const toks = nulOutput.split("\0");
  let i = 0;
  while (i < toks.length) {
    const status = toks[i++];
    if (!status) continue;
    if (status.startsWith("R")) {
      const oldPath = toks[i++];
      const newPath = toks[i++];
      if (oldPath && newPath) {
        out.set(newPath, SOURCE.test(oldPath) && extname(oldPath) === extname(newPath) ? oldPath : newPath);
      }
    } else if (status.startsWith("C")) {
      i++;
      const newPath = toks[i++];
      if (newPath) out.set(newPath, newPath);
    } else {
      const path = toks[i++];
      if (path) out.set(path, path);
    }
  }
  return out;
}

/// What each file held at the base, counted by this counter (none where it was not there): `read` gives its text then.
export function baseCounts(files: readonly string[], read: (file: string) => string | undefined): Map<string, number> {
  const out = new Map<string, number>();
  for (const f of files) {
    const text = read(f);
    out.set(f, text === undefined ? 0 : waits(text, f));
  }
  return out;
}

/// The files whose count is not what the list holds, the list as it would be lowered, and, against what the files the
/// change touched held at its base (`base`, counted by this counter), each that waits more now.
export function judge(
  counts: ReadonlyMap<string, number>,
  allow: Readonly<Record<string, number>>,
  base?: ReadonlyMap<string, number>,
): { off: Off[]; lowered: Record<string, number>; raised: Raised[] } {
  const off: Off[] = [];
  const lowered: Record<string, number> = {};
  const raised: Raised[] = [];
  const files = new Set([...counts.keys(), ...Object.keys(allow), ...(base?.keys() ?? [])]);
  for (const file of [...files].sort()) {
    const now = counts.get(file) ?? 0;
    const allowed = allow[file];
    if (now !== (allowed ?? 0)) off.push({ file, now, allowed });
    const kept = Math.min(now, allowed ?? 0);
    if (kept > 0) lowered[file] = kept;
    const was = base?.get(file);
    if (was !== undefined && now > was) raised.push({ file, now, was });
  }
  return { off, lowered, raised };
}

export type RunFilter = {
  withoutPionUnit: boolean;
  onlyPionUnit: boolean;
};

export type CliOptions = RunFilter & {
  write: boolean;
  baseRef: string | undefined;
};

export function parseCliArgs(argv: readonly string[]): CliOptions {
  let withoutPionUnit = false;
  let onlyPionUnit = false;
  let write = false;
  let baseRef: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--without-pion-unit") {
      withoutPionUnit = true;
    } else if (a === "--only-pion-unit") {
      onlyPionUnit = true;
    } else if (a === "--write") {
      write = true;
    } else if (a === "--base") {
      const ref = argv[++i];
      if (!ref) throw new Error("--base requires a git ref");
      baseRef = ref;
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  if (withoutPionUnit && onlyPionUnit) {
    throw new Error("--without-pion-unit and --only-pion-unit cannot be combined");
  }
  if (write && (withoutPionUnit || onlyPionUnit)) {
    throw new Error("--write cannot be combined with --without-pion-unit or --only-pion-unit");
  }
  return { withoutPionUnit, onlyPionUnit, write, baseRef };
}

export function matchesFilter(file: string, filter: RunFilter): boolean {
  if (filter.withoutPionUnit && PION_UNIT.test(file)) return false;
  if (filter.onlyPionUnit && !PION_UNIT.test(file)) return false;
  return true;
}

if (import.meta.main) {
  let opts: CliOptions;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter((f) => f !== "");
  const side = sideFiles(readFileSync(join(root, "scripts/side.sh"), "utf8"), tracked);
  const counts = new Map<string, number>();
  for (const f of tracked) {
    if (!SCOPE.test(f) || !SOURCE.test(f) || side.has(f) || !matchesFilter(f, opts)) continue;
    const n = waits(readFileSync(join(root, f), "utf8"), f);
    if (n > 0) counts.set(f, n);
  }
  const listFile = join(root, "scripts/test-sleeps.allow.json");
  const fullAllow = JSON.parse(readFileSync(listFile, "utf8")) as Record<string, number>;
  const allow: Record<string, number> = {};
  for (const [k, v] of Object.entries(fullAllow)) {
    if (matchesFilter(k, opts)) allow[k] = v;
  }
  const baseRef = opts.baseRef;
  let base: Map<string, number> | undefined;
  if (baseRef) {
    // The files in scope the change touched, each counted again as the base had it, by this counter.
    // Follow high-similarity renames (-M90%) to their pre-rename path; never map copies (C), which add waits.
    const diffOut = execFileSync("git", ["diff", "--name-status", "-M90%", "-z", baseRef, "--"], { cwd: root, encoding: "utf8" });
    const diffMap = parseDiffBaseMap(diffOut);
    const touched = [...diffMap.keys()].filter((f) => f !== "" && SCOPE.test(f) && SOURCE.test(f) && !side.has(f) && matchesFilter(f, opts));
    base = baseCounts(touched, (f) => {
      const basePath = diffMap.get(f) ?? f;
      try {
        return execFileSync("git", ["show", `${baseRef}:${basePath}`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 28 });
      } catch {
        return undefined;
      }
    });
  }
  const { off, lowered, raised } = judge(counts, allow, base);
  if (opts.write) {
    writeFileSync(listFile, `${JSON.stringify(lowered, null, 2)}\n`);
    const up = off.filter((o) => o.now > (o.allowed ?? 0));
    for (const o of up) console.log(`${o.file}: ${o.now} real waits, ${o.allowed ?? "none"} allowed: not raised`);
    process.exit(up.length > 0 ? 1 : 0);
  }
  for (const o of off) {
    if (o.now > (o.allowed ?? 0)) console.log(`${o.file}: ${o.now} real waits in the tests, ${o.allowed ?? "none"} allowed: wait on a test clock or an event (the root AGENTS.md), never the wall`);
    else console.log(`${o.file}: ${o.now} real waits, ${o.allowed} listed: lower the list (node scripts/test-sleeps.ts --write)`);
  }
  for (const r of raised) console.log(`${r.file}: ${r.now} real waits, ${r.was} at ${baseRef} (counted alike): wait on a test clock or an event (the root AGENTS.md), never the wall`);
  process.exit(off.length + raised.length > 0 ? 1 : 0);
}
