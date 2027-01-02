// Every test file must have an active CI runner: a test nobody runs shows green for a behavior nothing guards (four
// security behaviors of the station were found so). A test file (TEST: by its name) is run only when a workflow or
// action under `.github/` reaches a command that names it (directly, through a called `.sh` script or `case` branch,
// through a called `package.json` script, through an active LISTS entry, or through a reached PICKS program).
// A trigger's `paths:`, workflow `env:`, a comment (`#`, `//`, `/* ... */`), a shell `case` exclusion arm, an uncalled
// script/branch, a quarantined suite, or a cross-job `working-directory:` do not count.
// A file nothing runs fails unless WITHOUT gives the reason it stands. An entry whose file is gone, or that something
// runs now, fails too, and so does a LISTS or PICKS entry no reachable command invokes any more.
//   node scripts/orphan-tests.ts
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { MAIN_SCOPE_SOURCE, META_TRIGGER_SOURCE, PION_UNIT, SCOPE, SOURCE, sideFiles } from "./test-sleeps.ts";

/// A test file by its name (vendor/ has its own upstream's).
export const TEST = /\.(?:test|spec)\.(?:[cm]?[jt]s|tsx|py)$|(?:^|\/)test_[^/]+\.py$|[-_]e2e\.(?:[cm]?[jt]s|py)$|(?:^|\/)contract\.py$|(?:^|\/)test-[^/]+\.[cm]?js$|[-_]test\.[cm]?js$|^pion\/app\/scripts\/cold-start-[^/]+\.mjs$|^pion\/station\/scripts\/smoke-[^/]+\.mjs$/;
const WORKFLOWS = /^\.github\/.+\.ya?ml$/;

/// Files a runner reads its tests' paths from.
export const LISTS = ["pion/station-host/tests/ci-tap-suites.json", "scripts/pion-station-e2e-gate.mjs", "scripts/windows-checks.ts"];
/// Programs that take every file of a pattern (`says`: what of the pattern the program's own source must still have).
export const PICKS: readonly Pick[] = [
  { by: "cloud/test/run.ts", takes: "cloud/test/*.test.ts", says: ".test.ts" },
  { by: "pion/station-host/tests/run-node-http-blackbox.mjs", takes: "pion/station-host/tests/e2e/blackbox-http-*.test.ts", says: "blackbox-http-" },
];

const BY_HAND = "by hand, as its head says: ";
/// The test files nothing runs in CI, each with why it stands. Rather have CI run a test, or delete it, than add one.
const WITHOUT: Record<string, string> = {
  "pion/client-core/test/electron-data-dir.test.mjs": "needs macOS and pionc, which no job has beside the core's tests",
  "pion/client-core/test/sfreplay-core-traces.test.mjs": "needs pionc and the native core built with its shell; no job builds that driver for it",
  "pion/client-core/test/wasm-browser.test.mjs": "needs Chromium, esbuild and both wasm builds of the core in PION_CORE_WASM_DIR",
  "pion/client-core/test/wasm-worker-e2e.test.mjs": "needs Chromium, esbuild and both wasm builds of the core in PION_CORE_WASM_DIR",
  "pion/station-host/tests/e2e/mar-handover.test.ts": "needs the mar binary (STILLFAIL_MAR_BIN), which no workflow builds or passes",
  "pion/station-host/tests/steady/handover.test.ts": "only in manual scripts/side.sh pion-steady (isolated Linux machine benchmark, not in side.yml matrix)",
  "pion/station-host/tests/steady/incoming.test.ts": "only in manual scripts/side.sh pion-steady (isolated Linux machine benchmark, not in side.yml matrix)",
  "pion/station-host/tests/steady/load.test.ts": "only in manual scripts/side.sh pion-steady (isolated Linux machine benchmark, not in side.yml matrix)",
  "pion/station-host/tests/steady/throughput.test.ts": "only in manual scripts/side.sh pion-steady (isolated Linux machine benchmark, not in side.yml matrix)",
  "station/side/cursor-e2e.ts": BY_HAND + "a signed-in Cursor",
  "station/side/devin-e2e.ts": BY_HAND + "a signed-in Devin",
  "station/side/drive-e2e.ts": BY_HAND + "a person at a Mac to grant Documents",
  "station/side/lock-e2e.ts": BY_HAND + "a dev cloud and the iroh dev relay",
  "station/side/multi-workspace-lock-e2e.ts": "quarantined in scripts/pion-station-e2e-gate.mjs QUARANTINED_SUITES (~2/7 joined-lock sync race; CI does not pass --include-quarantined)",
  "station/side/permissions-e2e.ts": BY_HAND + "a Mac's GUI session and the Helper",
  "station/side/places-e2e.ts": BY_HAND + "a Mac's GUI session and the Helper",
  "station/side/screen-e2e.ts": BY_HAND + "a person at a Mac to grant the screen",
  "station/side/vault-e2e.ts": BY_HAND + "a dev cloud and the iroh dev relay",
  "test/e2e-local-cleanup.test.mjs": "macOS alone (it skips elsewhere), and no Mac job runs the root's tests",
  "web/test/connect.test.mjs": BY_HAND + "Chromium at CHROMIUM_PATH",
};

export type Pick = { by: string; takes: string; says: string };
export type Rules = { lists: readonly string[]; picks: readonly Pick[]; without: Readonly<Record<string, string>> };
export type RunStep = { job?: string; command: string; workdir: string; matrix: Readonly<Record<string, readonly string[]>> };

/// Strips `#` comments from shell lines (ignoring `#` inside single/double quotes).
export function stripShellComments(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      let sq = false;
      let dq = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i]!;
        if (ch === "\\" && !sq) {
          i++;
          continue;
        }
        if (ch === "'" && !dq) sq = !sq;
        else if (ch === '"' && !sq) dq = !dq;
        else if (ch === "#" && !sq && !dq && (i === 0 || /\s/.test(line[i - 1]!))) return line.slice(0, i);
      }
      return line;
    })
    .join("\n");
}

/// Strips `//` and `/* ... */` comments from JS/TS source while preserving string literals.
export function stripJsComments(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      out += ch;
      i++;
      while (i < text.length) {
        const c = text[i]!;
        out += c;
        if (c === "\\" && i + 1 < text.length) {
          out += text[i + 1]!;
          i += 2;
          continue;
        }
        i++;
        if (c === q) break;
      }
    } else if (ch === "/" && next === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i++;
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

/// Strips empty-body shell `case` arms (e.g. `case $f in skip-*.test.ts) ;; ... esac`) so excluded patterns are not counted.
export function stripCaseExclusions(shell: string): string {
  return shell.replace(/\bcase\b[\s\S]*?\besac\b/g, (block) =>
    block.replace(/(^|[;\n]|in\s+)([^;\n()]+?\))\s*;;/g, "$1 ;;"),
  );
}

const indentOf = (line: string) => /^ */.exec(line)![0].length;
const unquote = (s: string) => s.trim().replace(/^(['"])(.*)\1$/, "$2");

function unquoteYamlScalar(raw: string): string {
  const s = raw.trim();
  if (s.startsWith("'")) {
    let out = "";
    for (let i = 1; i < s.length; i++) {
      if (s[i] === "'") {
        if (s[i + 1] === "'") {
          out += "'";
          i++;
          continue;
        }
        return out;
      }
      out += s[i]!;
    }
    return out;
  }
  if (s.startsWith('"')) {
    let out = "";
    for (let i = 1; i < s.length; i++) {
      if (s[i] === "\\" && i + 1 < s.length) {
        const n = s[i + 1]!;
        out += n === "n" ? "\n" : n === "t" ? "\t" : n;
        i++;
        continue;
      }
      if (s[i] === '"') return out;
      out += s[i]!;
    }
    return out;
  }
  return raw.replace(/(^|\s)#.*$/, "").trim();
}

function parseYamlArray(raw: string): string[] {
  const inner = raw.trim().replace(/^\[/, "").replace(/\]$/, "");
  if (!inner.trim()) return [];
  return inner.split(",").map(unquote).filter(Boolean);
}

/// Extracts executable `run:` steps of a workflow or composite action, each scoped to its own step/job `working-directory:`
/// and its job's `strategy.matrix` values (never crossing jobs, and never reading `paths:`, `env:`, or comments).
export function stepsOf(yml: string): RunStep[] {
  const out: RunStep[] = [];
  const lines = yml.split("\n");
  let inJobs = false;
  let jobsIndent = -1;
  let jobIndent = -1;
  let currentJob = "";
  let jobWorkdir = ".";
  let jobMatrix: Record<string, string[]> = {};
  let inDefaults = false;
  let defaultsIndent = -1;
  let inDefaultsRun = false;
  let defaultsRunIndent = -1;
  let inMatrix = false;
  let matrixIndent = -1;
  let matrixListKey: string | null = null;
  let matrixListIndent = -1;
  let inSteps = false;
  let stepsIndent = -1;
  let stepIndent = -1;
  let stepWorkdir: string | null = null;
  let pendingRunIdx = -1;

  const addMatrix = (key: string, val: string) => {
    if (!val) return;
    const arr = (jobMatrix[key] ??= []);
    if (!arr.includes(val)) arr.push(val);
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const stripped = raw.replace(/(^|\s)#.*$/, "");
    const trimmed = stripped.trim();
    if (!trimmed) continue;
    const ind = indentOf(raw);

    // Top-level sections
    if (ind === 0) {
      inJobs = /^jobs:\s*$/.test(trimmed);
      jobsIndent = inJobs ? 0 : -1;
      jobIndent = -1;
      currentJob = "";
      jobWorkdir = ".";
      jobMatrix = {};
      inDefaults = inDefaultsRun = inMatrix = inSteps = false;
      stepWorkdir = null;
      pendingRunIdx = -1;
      if (/^runs:\s*$/.test(trimmed)) {
        // Composite action (`runs:\n  steps:`)
        inJobs = false;
        jobIndent = 0;
      }
      continue;
    }

    // Track exiting nested sections by indentation
    if (inDefaultsRun && ind <= defaultsRunIndent) inDefaultsRun = false;
    if (inDefaults && ind <= defaultsIndent) inDefaults = false;
    if (matrixListKey !== null && ind <= matrixListIndent) matrixListKey = null;
    if (inMatrix && ind <= matrixIndent) {
      inMatrix = false;
      matrixListKey = null;
    }
    if (inSteps && ind <= stepsIndent) {
      inSteps = false;
      stepIndent = -1;
      stepWorkdir = null;
      pendingRunIdx = -1;
    }

    // New job under `jobs:`
    if (inJobs && (jobIndent === -1 || ind === jobIndent) && /^[\w-]+:\s*$/.test(trimmed)) {
      jobIndent = ind;
      currentJob = trimmed.slice(0, -1);
      jobWorkdir = ".";
      jobMatrix = {};
      inDefaults = inDefaultsRun = inMatrix = inSteps = false;
      stepWorkdir = null;
      pendingRunIdx = -1;
      continue;
    }

    // Job-level `defaults:` -> `run:` -> `working-directory:`
    if (!inSteps && /^defaults:\s*$/.test(trimmed)) {
      inDefaults = true;
      defaultsIndent = ind;
      continue;
    }
    if (inDefaults && !inDefaultsRun && /^run:\s*$/.test(trimmed)) {
      inDefaultsRun = true;
      defaultsRunIndent = ind;
      continue;
    }
    if (inDefaultsRun) {
      const m = /^working-directory:\s*(.+)$/.exec(trimmed);
      if (m) jobWorkdir = unquote(m[1]!);
      continue;
    }

    // Job-level `matrix:`
    if (!inSteps && /^matrix:\s*$/.test(trimmed)) {
      inMatrix = true;
      matrixIndent = ind;
      matrixListKey = null;
      continue;
    }
    if (inMatrix) {
      const inlineArr = /^([\w-]+):\s*(\[.*\])$/.exec(trimmed);
      if (inlineArr) {
        for (const v of parseYamlArray(inlineArr[2]!)) addMatrix(inlineArr[1]!, v);
        continue;
      }
      const fromJsonFallback = /^([\w-]+):\s*\$\{\{\s*fromJSON\(.*\|\|\s*'(\[[^']*\])'\s*\)\s*\}\}$/.exec(trimmed);
      if (fromJsonFallback) {
        try {
          const parsed = JSON.parse(fromJsonFallback[2]!);
          if (Array.isArray(parsed)) {
            for (const v of parsed) if (typeof v === "string") addMatrix(fromJsonFallback[1]!, v);
          }
        } catch {
          // Leave matrix empty when the fallback literal is not valid JSON.
        }
        continue;
      }
      const listStart = /^([\w-]+):\s*$/.exec(trimmed);
      if (listStart) {
        matrixListKey = listStart[1]!;
        matrixListIndent = ind;
        continue;
      }
      if (matrixListKey === "include") {
        const kv = /^-?\s*([\w-]+):\s*([^\s[{].*)$/.exec(trimmed);
        if (kv) addMatrix(kv[1]!, unquote(kv[2]!));
        continue;
      }
      if (matrixListKey !== null) {
        const item = /^-\s*(.+)$/.exec(trimmed);
        if (item) addMatrix(matrixListKey, unquote(item[1]!));
        continue;
      }
      continue;
    }

    // `steps:` section (in workflow job or composite action)
    if (!inSteps && /^steps:\s*$/.test(trimmed)) {
      inSteps = true;
      stepsIndent = ind;
      stepIndent = -1;
      stepWorkdir = null;
      pendingRunIdx = -1;
      continue;
    }

    if (inSteps) {
      if (trimmed.startsWith("- ") && (stepIndent === -1 || ind <= stepIndent)) {
        stepIndent = ind;
        stepWorkdir = null;
        pendingRunIdx = -1;
      }
      const wdMatch = /^(?:-\s+)?working-directory:\s*(.+)$/.exec(trimmed);
      if (wdMatch) {
        stepWorkdir = unquote(wdMatch[1]!);
        if (pendingRunIdx >= 0) out[pendingRunIdx]!.workdir = stepWorkdir;
        continue;
      }
      const runMatch = /^(\s*(?:- )?)run:\s*(.*)$/.exec(raw);
      if (runMatch) {
        const prefixLen = runMatch[1]!.length;
        const rest = runMatch[2]!;
        let cmd: string;
        if (!/^[|>][+-]?\d*[+-]?\s*(?:#.*)?$/.test(rest)) {
          cmd = unquoteYamlScalar(rest);
        } else {
          const block: string[] = [];
          for (; i + 1 < lines.length && (lines[i + 1]!.trim() === "" || indentOf(lines[i + 1]!) > prefixLen); i++) {
            block.push(lines[i + 1]!);
          }
          cmd = block.join("\n");
        }
        const matrixCopy: Record<string, string[]> = {};
        for (const [k, v] of Object.entries(jobMatrix)) matrixCopy[k] = [...v];
        pendingRunIdx = out.length;
        out.push({ job: currentJob, command: cmd, workdir: stepWorkdir ?? jobWorkdir, matrix: matrixCopy });
      }
    }
  }
  return out;
}

/// The commands of a workflow or an action: what each `run:` says, on its line or in its block.
export function runsOf(yml: string): string[] {
  const out: string[] = [];
  const lines = yml.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*(?:- )?)run:\s*(.*)$/.exec(lines[i]!);
    if (!m) continue;
    if (!/^[|>][+-]?\d*[+-]?\s*(?:#.*)?$/.test(m[2]!)) {
      out.push(m[2]!);
      continue;
    }
    const block: string[] = [];
    for (; i + 1 < lines.length && (lines[i + 1]!.trim() === "" || /^\s*/.exec(lines[i + 1]!)![0].length > m[1]!.length); i++) block.push(lines[i + 1]!);
    out.push(block.join("\n"));
  }
  return out;
}

/// A path pattern as a shell reads it: `*` within a name, `**/` any directories, `{a,b}` either.
export function patternOf(glob: string): RegExp {
  let re = "";
  let open = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (glob.startsWith("**/", i)) {
      re += "(?:.+/)?";
      i += 2;
    } else if (c === "*") re += "[^/]*";
    else if (c === "{") {
      re += "(?:";
      open++;
    } else if (c === "}" && open > 0) {
      re += ")";
      open--;
    } else if (c === "," && open > 0) re += "|";
    else re += c.replace(/[.+?^$()|[\]\\{}]/g, "\\$&");
  }
  return new RegExp(`^${re}${")".repeat(open)}$`);
}

/// Extracts named `case` arms from a dispatcher shell script (such as `scripts/side.sh`).
function parseShellCaseDispatch(script: string): { defaults: string[]; arms: Map<string, string> } | null {
  const clean = stripShellComments(script);
  const partsDef = /\bparts=\$\{\*:-(.*?)\}/.exec(clean);
  const caseMatch = /\bcase\s+\$(?:part|\{part\}|1)\s+in\b([\s\S]*)\besac\b/.exec(clean);
  if (!caseMatch) return null;
  const body = caseMatch[1]!;
  const arms = new Map<string, string>();
  // Split top-level arms of the `case $part in ... esac` by tracking nested `case ... esac` depth.
  let depth = 0;
  let armStart = 0;
  let curLabels: string[] | null = null;
  const lines = body.split("\n");
  let buf: string[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (curLabels === null) {
      const m = /^([a-zA-Z0-9_.*|-]+)\)\s*(.*)$/.exec(t);
      if (m) {
        curLabels = m[1]!.split("|").map((s) => s.trim());
        buf = [];
        const rest = m[2]!;
        if (rest) {
          if (/\bcase\b/.test(rest)) depth++;
          if (/\besac\b/.test(rest)) depth = Math.max(0, depth - 1);
          if (depth === 0 && rest.endsWith(";;")) {
            buf.push(rest.slice(0, -2));
            for (const lbl of curLabels) arms.set(lbl, buf.join("\n"));
            curLabels = null;
            armStart++;
          } else {
            buf.push(rest);
          }
        }
      }
    } else {
      if (/\bcase\b/.test(t) && !/\besac\b/.test(t)) depth++;
      if (depth > 0 && /\besac\b/.test(t)) {
        depth = Math.max(0, depth - 1);
        buf.push(line);
        continue;
      }
      if (depth === 0 && /;;\s*$/.test(t)) {
        buf.push(line.replace(/;;\s*$/, ""));
        for (const lbl of curLabels) arms.set(lbl, buf.join("\n"));
        curLabels = null;
        armStart++;
      } else {
        buf.push(line);
      }
    }
  }
  void armStart;
  const defaults = partsDef ? partsDef[1]!.trim().split(/\s+/).filter(Boolean) : [];
  return arms.size > 0 ? { defaults, arms } : null;
}

/// Expands `${{ matrix.<key> }}` placeholders inside a command line into concrete values.
function expandMatrixExpr(token: string, matrix: Readonly<Record<string, readonly string[]>>): string[] {
  const m = /^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/.exec(token.trim());
  if (!m) return [token];
  return [...(matrix[m[1]!] ?? [])];
}

/// Reads a JS/TS quoted string (`"..."`, `'...'`), static template literal (`` `...` ``), or raw template literal (`` String.raw`...` ``).
function readJsStringLiteral(
  cleanJs: string,
  start: number,
): { value: string; end: number; isStatic: boolean } | null {
  let i = start;
  let isRaw = false;
  if (cleanJs.startsWith("String.raw`", i)) {
    isRaw = true;
    i += "String.raw".length;
  }
  const quote = cleanJs[i];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;
  i++;
  let value = "";
  let isStatic = true;
  while (i < cleanJs.length) {
    const ch = cleanJs[i]!;
    if (ch === "\\") {
      if (isRaw) {
        if (i + 1 >= cleanJs.length) return null;
        value += ch + cleanJs[i + 1]!;
        i += 2;
        continue;
      }
      const next = cleanJs[i + 1];
      if (next === undefined) return null;
      if (next === "n") value += "\n";
      else if (next === "r") value += "\r";
      else if (next === "t") value += "\t";
      else if (next === "b") value += "\b";
      else if (next === "f") value += "\f";
      else if (next === "v") value += "\v";
      else if (next === "0") value += "\0";
      else if (next === "x" && /^[0-9a-fA-F]{2}$/.test(cleanJs.slice(i + 2, i + 4))) {
        value += String.fromCharCode(parseInt(cleanJs.slice(i + 2, i + 4), 16));
        i += 4;
        continue;
      } else if (next === "u" && /^[0-9a-fA-F]{4}$/.test(cleanJs.slice(i + 2, i + 6))) {
        value += String.fromCharCode(parseInt(cleanJs.slice(i + 2, i + 6), 16));
        i += 6;
        continue;
      } else if (next === "\n") {
        // Line continuation
      } else {
        value += next;
      }
      i += 2;
      continue;
    }
    if (quote === "`" && ch === "$" && cleanJs[i + 1] === "{") {
      isStatic = false;
      let brace = 1;
      i += 2;
      while (i < cleanJs.length && brace > 0) {
        const inner = cleanJs[i]!;
        if (inner === '"' || inner === "'" || inner === "`" || cleanJs.startsWith("String.raw`", i)) {
          const lit = readJsStringLiteral(cleanJs, i);
          if (!lit) return null;
          i = lit.end;
          continue;
        }
        if (inner === "{") brace++;
        else if (inner === "}") brace--;
        i++;
      }
      continue;
    }
    if (ch === quote) return { value, end: i + 1, isStatic };
    value += ch;
    i++;
  }
  return null;
}

/// Splits top-level comma-separated entries inside a balanced `[...]` or `{...}` literal starting at `openIdx`.
function readTopLevelDelimited(cleanJs: string, openIdx: number, open: "[" | "{", close: "]" | "}"): string[] | null {
  if (cleanJs[openIdx] !== open) return null;
  const entries: string[] = [];
  let i = openIdx + 1;
  let start = i;
  let depth = 0;
  while (i < cleanJs.length) {
    const ch = cleanJs[i]!;
    if (ch === '"' || ch === "'" || ch === "`" || cleanJs.startsWith("String.raw`", i)) {
      const lit = readJsStringLiteral(cleanJs, i);
      if (!lit) return null;
      i = lit.end;
      continue;
    }
    if (ch === "[" || ch === "{" || ch === "(") {
      depth++;
      i++;
      continue;
    }
    if (ch === "]" || ch === "}" || ch === ")") {
      if (depth === 0) {
        if (ch !== close) return null;
        const tail = cleanJs.slice(start, i).trim();
        if (tail) entries.push(tail);
        return entries;
      }
      depth--;
      i++;
      continue;
    }
    if (ch === "," && depth === 0) {
      const part = cleanJs.slice(start, i).trim();
      if (part) entries.push(part);
      start = i + 1;
    }
    i++;
  }
  return null;
}

/// Extracts top-level `file` string literals (bare or quoted key) from `export const <name> = [ ... ]`.
export function extractSuiteArrayFiles(cleanJs: string, constName: string): { files: string[]; unrecognized: number } {
  const m = new RegExp(`\\bexport\\s+const\\s+${constName}\\s*(?::[^=]+)?=\\s*\\[`).exec(cleanJs);
  if (!m) return { files: [], unrecognized: 1 };
  const items = readTopLevelDelimited(cleanJs, m.index + m[0].length - 1, "[", "]");
  if (!items) return { files: [], unrecognized: 1 };
  const files: string[] = [];
  let unrecognized = 0;
  for (const item of items) {
    const props = readTopLevelDelimited(item, 0, "{", "}");
    if (!props) {
      unrecognized++;
      continue;
    }
    let found: string | null = null;
    let invalid = false;
    for (const prop of props) {
      if (prop.startsWith("...")) {
        invalid = true;
        break;
      }
      const km = /^(?:file|"file"|'file')\s*:\s*/.exec(prop);
      if (!km) continue;
      if (found !== null) {
        invalid = true;
        break;
      }
      const val = prop.slice(km[0].length).trim();
      const lit = readJsStringLiteral(val, 0);
      if (lit && lit.isStatic && lit.end === val.length) found = lit.value;
      else {
        invalid = true;
        break;
      }
    }
    if (!invalid && found !== null) files.push(found);
    else unrecognized++;
  }
  return { files, unrecognized };
}

const NODE_TEST_VALUE_FLAGS = new Set([
  "--import", "--require", "-r", "--conditions", "-C", "--loader",
  "--test-name-pattern", "--test-reporter", "--test-reporter-destination",
  "--test-concurrency", "--test-shard", "--test-timeout",
]);

function parseStaticStringArray(cleanJs: string, val: string): string[] | null {
  const arr = readTopLevelDelimited(val, 0, "[", "]");
  if (!arr) return null;
  const out: string[] = [];
  for (const elem of arr) {
    const lit = readJsStringLiteral(elem, 0);
    if (!lit || !lit.isStatic || lit.end !== elem.length) return null;
    out.push(lit.value);
  }
  return out;
}

function validateNodeTestArgs(args: readonly string[]): string | null {
  let expectValue = false;
  for (const arg of args) {
    if (/\s/.test(arg) && !/^--[a-zA-Z0-9-]+=(?:'[^']*'|"[^"]*")$/.test(arg)) {
      return "node --test args must not contain whitespace outside quoted --flag=value";
    }
    if (expectValue) {
      expectValue = false;
      continue;
    }
    if (arg === "--" || !arg.startsWith("-")) {
      return "node --test args must not contain positional paths";
    }
    if (NODE_TEST_VALUE_FLAGS.has(arg)) expectValue = true;
  }
  return expectValue ? "node --test args ends with flag missing its value" : null;
}

/// Extracts declarative entries from `export const CHECK_SPECS = [ ... ]` in `scripts/windows-checks.ts`.
export type WindowsCheckSpec =
  | { files: string[]; command: string }
  | { files: string[]; prefix?: string; nodeArgs?: string[]; testArgs?: string[] };

export function extractWindowsCheckSpecs(cleanJs: string): { specs: WindowsCheckSpec[]; unrecognized: number; issues: string[] } {
  const m = /\bexport\s+const\s+CHECK_SPECS\s*(?::[^=]+)?=\s*\[/.exec(cleanJs);
  if (!m) return { specs: [], unrecognized: 1, issues: [] };
  const items = readTopLevelDelimited(cleanJs, m.index + m[0].length - 1, "[", "]");
  if (!items) return { specs: [], unrecognized: 1, issues: [] };
  const specs: WindowsCheckSpec[] = [];
  const issues: string[] = [];
  let unrecognized = 0;
  for (const item of items) {
    const props = readTopLevelDelimited(item, 0, "{", "}");
    if (!props) {
      unrecognized++;
      continue;
    }
    const seen = new Set<string>();
    let command: string | null = null;
    let prefix: string | undefined;
    let nodeArgs: string[] | undefined;
    let testArgs: string[] | undefined;
    let files: string[] | null = null;
    let invalid = false;
    for (const prop of props) {
      if (prop.startsWith("...")) {
        invalid = true;
        break;
      }
      const km = /^([A-Za-z_$][\w$]*|"[^"]+"|'[^']+')\s*:\s*/.exec(prop);
      if (!km) {
        invalid = true;
        break;
      }
      const rawKey = km[1]!;
      const key = (rawKey.startsWith('"') || rawKey.startsWith("'")) ? rawKey.slice(1, -1) : rawKey;
      if (seen.has(key)) {
        invalid = true;
        break;
      }
      seen.add(key);
      const val = prop.slice(km[0].length).trim();
      if (key === "command" || key === "prefix") {
        const lit = readJsStringLiteral(val, 0);
        if (!lit || !lit.isStatic || lit.end !== val.length) {
          invalid = true;
          break;
        }
        if (key === "command") command = lit.value;
        else prefix = lit.value;
      } else if (key === "files" || key === "nodeArgs" || key === "testArgs") {
        const parsed = parseStaticStringArray(cleanJs, val);
        if (!parsed) {
          invalid = true;
          break;
        }
        if (key === "files") files = parsed;
        else if (key === "nodeArgs") nodeArgs = parsed;
        else testArgs = parsed;
      }
    }
    if (invalid || files === null || (command !== null && (prefix !== undefined || nodeArgs !== undefined || testArgs !== undefined))) {
      unrecognized++;
      continue;
    }
    for (const f of files) {
      if (/\s/.test(f)) issues.push("files entry must not contain whitespace");
    }
    if (command !== null) {
      if (/(?:^|\s)--test(?:\s|$)/.test(command)) {
        issues.push("command must not invoke --test directly; use structured nodeArgs/testArgs/files");
      }
      specs.push({ files, command });
    } else {
      if (files.length === 0) {
        issues.push("node --test entry requires non-empty files");
      }
      if (prefix !== undefined && /(?:^|\s)--test(?:\s|$)/.test(prefix)) {
        issues.push("prefix must not contain --test");
      }
      for (const arr of [nodeArgs, testArgs]) {
        if (!arr) continue;
        const err = validateNodeTestArgs(arr);
        if (err) issues.push(err);
      }
      const spec: { files: string[]; prefix?: string; nodeArgs?: string[]; testArgs?: string[] } = { files };
      if (prefix !== undefined) spec.prefix = prefix;
      if (nodeArgs !== undefined) spec.nodeArgs = nodeArgs;
      if (testArgs !== undefined) spec.testArgs = testArgs;
      specs.push(spec);
    }
  }
  return { specs, unrecognized, issues };
}

type WorkItem = { file: string; base: string; command: string; matrix: Readonly<Record<string, readonly string[]>> };

const SIDE_WORKFLOW = ".github/workflows/side.yml";
const NON_BLOCKING_JOBS = new Map<string, ReadonlySet<string>>([
  [".github/workflows/pipeline.yml", new Set(["check-side-core"])],
]);
const CACHE_HELPER_SCRIPTS = new Set(["scripts/host-sessions-made-with.sh"]);

/// Collects test files reachable from `.github/` workflows (skipping `side.yml`, non-blocking jobs, and cache helper scripts when `formalOnly`).
export function collectReachable(
  tracked: readonly string[],
  read: (file: string) => string,
  rules: { lists: readonly string[]; picks: readonly Pick[] },
  opts: { formalOnly?: boolean; extraKnown?: ReadonlySet<string> } = {},
): { run: Set<string>; issues: string[] } {
  const norm = (p: string) => posix.normalize(p.replace(/\\/g, "/"));
  const tests = tracked.filter((f) => TEST.test(f) && !f.startsWith("vendor/"));
  const known = new Set(tests);
  const has = new Set(tracked);
  const run = new Set<string>();
  const issues: string[] = [];

  const take = (pattern: string, allowAnySource = false) => {
    if (!pattern || pattern.includes("$")) return;
    if (!/[*{]/.test(pattern)) {
      const p = norm(pattern);
      if (known.has(p) || (opts.extraKnown?.has(p) ?? false) || (allowAnySource && has.has(p) && SOURCE.test(p))) run.add(p);
      return;
    }
    const re = patternOf(pattern);
    for (const t of tests) if (re.test(t)) run.add(t);
    if (opts.extraKnown) {
      for (const f of opts.extraKnown) if (re.test(f)) run.add(f);
    }
    if (allowAnySource) {
      for (const f of tracked) if (SOURCE.test(f) && re.test(f)) run.add(f);
    }
  };

  // Seed worklist strictly from `.github/**/*.yml` executable `run:` steps.
  const queue: WorkItem[] = [];
  const visited = new Set<string>();
  const enqueue = (item: WorkItem) => {
    const key = `${item.file}\0${item.base}\0${item.command}`;
    if (visited.has(key)) return;
    visited.add(key);
    queue.push(item);
  };

  const workflows = tracked.filter((f) => WORKFLOWS.test(f) && !f.startsWith("vendor/") && (!opts.formalOnly || f !== SIDE_WORKFLOW));
  for (const wf of workflows) {
    const skipJobs = opts.formalOnly ? NON_BLOCKING_JOBS.get(wf) : undefined;
    for (const step of stepsOf(read(wf))) {
      if (skipJobs && step.job && skipJobs.has(step.job)) continue;
      enqueue({ file: wf, base: step.workdir, command: stripShellComments(step.command), matrix: step.matrix });
    }
  }

  // Track all reachable executable commands so LISTS and PICKS are checked ONLY against reached commands.
  const reachedCommands: WorkItem[] = [];
  const pkgCache = new Map<string, Record<string, string>>();
  const readPkgScripts = (pkgPath: string): Record<string, string> => {
    let s = pkgCache.get(pkgPath);
    if (!s) {
      try {
        s = (JSON.parse(read(pkgPath)) as { scripts?: Record<string, string> }).scripts ?? {};
      } catch {
        s = {};
      }
      pkgCache.set(pkgPath, s);
    }
    return s;
  };

  const resolveIn = (bases: Iterable<string>, rel: string): string | null => {
    if (!rel || rel.includes("$")) return null;
    for (const b of bases) {
      const candidate = norm(posix.join(b, rel));
      if (has.has(candidate)) return candidate;
    }
    return null;
  };

  const processCommand = (item: WorkItem) => {
    reachedCommands.push(item);
    const cleaned = stripCaseExclusions(item.command);
    // Only strip known repo-root/cwd variables (`$PWD`, `$GITHUB_WORKSPACE`, `$ROOT`, `$root`), and drop `touches` regex predicates.
    const t = cleaned
      .replace(/\btouches\s+(?:'[^']*'|"[^"]*")/g, "touches ''")
      .replace(/\$(?:PWD|GITHUB_WORKSPACE|ROOT|root)\b|\$\{(?:PWD|GITHUB_WORKSPACE|ROOT|root)\}/g, "");
    const bases = new Set<string>([norm(item.base)]);
    for (const m of t.matchAll(/(?:\bcd|--dir|\s-C)\s+["']?([\w./-]+)/g)) {
      const dir = m[1]!;
      if (dir.includes("$")) continue;
      bases.add(norm(posix.join(item.base, dir)));
    }

    // 1. Follow `.sh` script invocations.
    for (const m of cleaned.matchAll(/(?:^|[;&|(\s])(?:(?:sh|bash)\s+(?:-[a-zA-Z]+\s+)*)?["']?([\w./-]+\.sh)["']?([^\n;&|]*)/g)) {
      const shPath = resolveIn(bases, m[1]!);
      if (!shPath || (opts.formalOnly && CACHE_HELPER_SCRIPTS.has(shPath))) continue;
      if (opts.formalOnly && shPath === "scripts/side.sh") {
        issues.push(`${item.file}: formal CI invokes side-only scripts/side.sh`);
      }
      const shText = read(shPath);
      const argsRaw = (m[2] ?? "").trim();
      const dispatch = parseShellCaseDispatch(shText);
      if (dispatch) {
        const tokens = (argsRaw.match(/\$\{\{[^}]+\}\}|[^\s]+/g) ?? []).filter((x) => x && !x.startsWith("-") && !x.includes("="));
        const parts = tokens.length === 0
          ? dispatch.defaults
          : tokens.flatMap((tok) => expandMatrixExpr(tok, item.matrix));
        for (const part of parts) {
          const arm = dispatch.arms.get(part);
          if (arm) enqueue({ file: shPath, base: ".", command: arm, matrix: item.matrix });
        }
      } else {
        enqueue({ file: shPath, base: ".", command: stripShellComments(shText), matrix: item.matrix });
      }
    }

    // 2. Follow `pnpm` / `npm` script invocations into only the called `package.json` scripts.
    for (const m of cleaned.matchAll(/\b(?:pnpm|npm)\s+(?:(?:--dir|-C|--prefix)\s+["']?([\w./-]+)["']?\s+)?(?:run\s+)?([a-zA-Z0-9:_-]+)/g)) {
      const dirArg = m[1];
      const scriptName = m[2]!;
      if (["install", "exec", "dlx", "add", "remove", "ci", "store", "fetch", "pack", "publish", "why", "ls"].includes(scriptName)) continue;
      const searchBases = dirArg ? [norm(posix.join(item.base, dirArg)), norm(dirArg)] : [...bases];
      for (const b of searchBases) {
        const pkgPath = norm(posix.join(b, "package.json"));
        if (!has.has(pkgPath)) continue;
        const scriptCmd = readPkgScripts(pkgPath)[scriptName];
        if (scriptCmd) {
          enqueue({ file: pkgPath, base: posix.dirname(pkgPath), command: stripShellComments(scriptCmd), matrix: item.matrix });
        }
      }
    }

    // 3. Extract test file paths and globs directly executed by this command (ignoring paths with unknown `$VAR`).
    const paths: string[] = [];
    for (const m of t.matchAll(/(?:^|[\s"'=,(])((?:[\w@.*/-]|\{[\w,.*-]+\})+\.(?:[cm]?[jt]s|tsx|py|c|rs))\b/g)) {
      paths.push(m[1]!);
    }
    for (const m of t.matchAll(/unittest discover -s (\S+) -p ['"]([^'"]+)['"]/g)) {
      paths.push(`${m[1]}/${m[2]}`);
    }
    for (const p of new Set(paths)) {
      if (p.includes("$")) continue;
      const rel = p.replace(/^\/+/, "");
      for (const b of bases) take(norm(posix.join(b, rel)));
    }
  };

  while (queue.length > 0) processCommand(queue.shift()!);

  // Helper: whether a runner file is invoked by at least one reachable command (never matching raw YAML/comments).
  const isReached = (file: string) => {
    const tail = `${posix.basename(posix.dirname(file))}/${posix.basename(file)}`;
    return reachedCommands.some((c) => c.command.includes(file) || c.command.includes(tail));
  };

  // Process LISTS structurally.
  for (const file of rules.lists) {
    if (!has.has(file)) {
      if (!opts.formalOnly) issues.push(`${file}: a LISTS entry with no such file: take it out`);
      continue;
    }
    if (file.endsWith(".json")) {
      const helper = file.replace(/\.json$/, ".mjs");
      // Check if helper is invoked directly or via `load_suite` (when workflow defines helper in TAP_SUITES).
      const helperReached = isReached(helper) || reachedCommands.some((c) => /\bload_suite\b/.test(c.command));
      if (!helperReached) {
        if (!opts.formalOnly) issues.push(`${file}: a LISTS entry no command reads: take it out, or run it`);
        continue;
      }
      const suites = JSON.parse(read(file)) as Record<string, { files?: string[] }>;
      // Collect every suite name or prefix actually invoked by reachable commands.
      const invokedExact = new Set<string>();
      const invokedPrefixes = new Set<string>();
      for (const c of reachedCommands) {
        // Explicit `node .../<helper> (node-args|files) <name>` or `load_suite <name>`
        for (const m of c.command.matchAll(/\bload_suite\s+["']?([^\s"']+)["']?/g)) {
          const arg = m[1]!;
          if (arg.includes("$")) {
            const pref = /^([a-zA-Z0-9_-]+:)\$/.exec(arg);
            if (pref) {
              // Expand against job matrix `suites` / `shard` values (skipping non-TAP modes like `blackbox-*`).
              const vals = [...(c.matrix.suites ?? []), ...(c.matrix.shard ?? [])];
              for (const v of vals) {
                for (const tok of v.split(/\s+/)) if (tok) invokedExact.add(pref[1]! + tok);
              }
            }
          } else {
            invokedExact.add(arg);
          }
        }
        const helperBase = posix.basename(helper);
        for (const m of c.command.matchAll(new RegExp(`${helperBase.replace(/\./g, "\\.")}["']?\\s+(?:node-args|files)\\s+["']?([^\\s"']+)["']?`, "g"))) {
          invokedExact.add(m[1]!);
        }
        for (const m of c.command.matchAll(new RegExp(`(?:${helperBase.replace(/\./g, "\\.")}|\\$helper)["']?\\s+list\\s+["']?([^\\s"']+)["']?`, "g"))) {
          invokedPrefixes.add(m[1]!);
        }
      }
      for (const [suiteKey, def] of Object.entries(suites)) {
        const active = invokedExact.has(suiteKey) || [...invokedPrefixes].some((p) => suiteKey.startsWith(p));
        if (!active) continue;
        for (const f of def.files ?? []) take(norm(f), Boolean(opts.formalOnly));
      }
    } else if (file.endsWith("pion-station-e2e-gate.mjs")) {
      if (!isReached(file)) {
        if (!opts.formalOnly) issues.push(`${file}: a LISTS entry no command reads: take it out, or run it`);
        continue;
      }
      const cleanJs = stripJsComments(read(file));
      const suites = extractSuiteArrayFiles(cleanJs, "SUITES");
      if (suites.unrecognized > 0) issues.push(`${file}: ${suites.unrecognized} unrecognized entry in SUITES`);
      for (const f of suites.files) take(norm(f), Boolean(opts.formalOnly));
      const includesQuarantined = reachedCommands.some((c) => c.command.includes("pion-station-e2e-gate.mjs") && c.command.includes("--include-quarantined"));
      if (includesQuarantined) {
        const quarantined = extractSuiteArrayFiles(cleanJs, "QUARANTINED_SUITES");
        if (quarantined.unrecognized > 0) issues.push(`${file}: ${quarantined.unrecognized} unrecognized entry in QUARANTINED_SUITES`);
        for (const f of quarantined.files) take(norm(f), Boolean(opts.formalOnly));
      }
    } else if (file.endsWith("windows-checks.ts")) {
      if (!isReached(file)) {
        if (!opts.formalOnly) issues.push(`${file}: a LISTS entry no command reads: take it out, or run it`);
        continue;
      }
      const cleanJs = stripJsComments(read(file));
      const parsed = extractWindowsCheckSpecs(cleanJs);
      if (parsed.unrecognized > 0) issues.push(`${file}: ${parsed.unrecognized} unrecognized entry in CHECK_SPECS`);
      for (const msg of parsed.issues) issues.push(`${file}: ${msg}`);
      for (const spec of parsed.specs) {
        for (const f of spec.files) {
          const p = norm(f);
          let matched: boolean;
          if (/[*{]/.test(p)) {
            const re = patternOf(p);
            matched = tracked.some((t) => re.test(t));
          } else {
            matched = has.has(p);
          }
          if (!matched) issues.push(`${file}: files entry ${JSON.stringify(f)} matches no tracked file`);
          take(p, Boolean(opts.formalOnly));
        }
        const shellCmd = "command" in spec ? spec.command : (spec.prefix ?? "");
        if (shellCmd) enqueue({ file, base: ".", command: stripShellComments(shellCmd), matrix: {} });
      }
      while (queue.length > 0) processCommand(queue.shift()!);
    } else {
      if (!isReached(file)) {
        if (!opts.formalOnly) issues.push(`${file}: a LISTS entry no command reads: take it out, or run it`);
        continue;
      }
      const cleanJs = stripJsComments(read(file));
      enqueue({ file, base: posix.dirname(file), command: cleanJs, matrix: {} });
      while (queue.length > 0) processCommand(queue.shift()!);
    }
  }

  // Process PICKS strictly against reached commands.
  for (const { by, takes, says } of rules.picks) {
    if (!has.has(by)) {
      if (!opts.formalOnly) issues.push(`${by}: a PICKS entry with no such file: take it out`);
    } else if (!isReached(by)) {
      if (!opts.formalOnly) issues.push(`${by}: a PICKS entry no command runs: take it out, or run it`);
    } else if (!stripJsComments(read(by)).includes(says)) {
      if (!opts.formalOnly) issues.push(`${by}: no longer says ${JSON.stringify(says)}: correct what PICKS has it take`);
    } else {
      take(takes);
    }
  }

  return { run, issues };
}

function parsePlanRules(planSh: string): { baseSafe: RegExp; pureExcl: RegExp; linuxSafe: RegExp; linuxExcl: RegExp } {
  const get = (name: string, quote: "'" | '"'): string => {
    const m = new RegExp(`^\\s*local\\s+${name}=${quote}([^${quote}]+)${quote}$`, "m").exec(planSh);
    if (!m) throw new Error(`scripts/plan.sh: missing local ${name}`);
    return m[1]!;
  };
  const pureSafe = get("pure_safe", "'");
  const pureExcl = get("pure_excl", "'");
  const expand = (s: string) => s.replace(/\$\{pure_safe\}/g, pureSafe).replace(/\$\{pure_excl\}/g, pureExcl);
  return {
    baseSafe: new RegExp(expand(get("base_safe", '"'))),
    pureExcl: new RegExp(pureExcl),
    linuxSafe: new RegExp(expand(get("linux_safe", '"'))),
    linuxExcl: new RegExp(expand(get("linux_excl", '"'))),
  };
}

/// Compiles a no-cone sparse-checkout rule matcher matching `&check-base-sparse` in `.github/workflows/pipeline.yml`.
export function parseSparseRules(pipelineYml: string): (path: string) => boolean {
  const m = pipelineYml.match(/INPUT_SPARSE_CHECKOUT: &check-base-sparse \|\n((?:            .*\n)+)/);
  if (!m) throw new Error(".github/workflows/pipeline.yml: missing &check-base-sparse");
  const rules: Array<{ negate: boolean; re: RegExp }> = [];
  for (const raw of m[1]!.split("\n")) {
    const line = raw.replace(/^            /, "").trim();
    if (!line || line.startsWith("#")) continue;
    const negate = line.startsWith("!");
    const body = (negate ? line.slice(1) : line).replace(/^\/+/, "");
    let re = "";
    for (let i = 0; i < body.length; i++) {
      if (body.startsWith("/**/", i)) { re += "/(?:.*/)?"; i += 3; }
      else if (body.startsWith("**/", i)) { re += "(?:.*/)?"; i += 2; }
      else if (body.startsWith("/**", i) && i + 3 === body.length) { re += "/.+"; i += 2; }
      else if (body.startsWith("**", i)) { re += ".*"; i += 1; }
      else if (body[i] === "*") re += "[^/]*";
      else if (body[i] === "?") re += "[^/]";
      else re += body[i]!.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
    rules.push({ negate, re: new RegExp(`^${re}$`) });
  }
  return (path: string) => {
    const p = posix.normalize(path.replace(/\\/g, "/")).replace(/^\/+/, "");
    let included = false;
    for (const r of rules) if (r.re.test(p)) included = !r.negate;
    return included;
  };
}

/// Enforces 5 declarative invariants linking formal CI tests, `scripts/side.sh`, `test-sleeps.ts`, `check.sh`, `plan.sh`, and `&check-base-sparse`.
export function formalCoverageIssues(
  tracked: readonly string[],
  read: (file: string) => string,
  rules: { lists: readonly string[]; picks: readonly Pick[] },
): string[] {
  const issues: string[] = [];
  const checkSh = read("scripts/check.sh");
  const planSh = read("scripts/plan.sh");
  const pipelineYml = read(".github/workflows/pipeline.yml");
  const sideSh = read("scripts/side.sh");
  const sleepsMainMatch = /^sleeps_main='([^']+)'$/m.exec(checkSh);
  if (!sleepsMainMatch) return ["scripts/check.sh: missing sleeps_main"];
  const sleepsMain = new RegExp(sleepsMainMatch[1]!);
  const metaTrigger = new RegExp(META_TRIGGER_SOURCE);
  for (const listFile of rules.lists) {
    if (!metaTrigger.test(listFile)) issues.push(`${listFile}: LISTS entry is not matched by META_TRIGGER_SOURCE`);
    if (!sleepsMain.test(listFile)) issues.push(`${listFile}: LISTS entry is not matched by scripts/check.sh sleeps_main`);
  }
  let plan: ReturnType<typeof parsePlanRules>;
  let sparseIncludes: (path: string) => boolean;
  try {
    plan = parsePlanRules(planSh);
    sparseIncludes = parseSparseRules(pipelineYml);
  } catch (err) {
    return [err instanceof Error ? err.message : String(err)];
  }
  const side = sideFiles(sideSh, tracked);
  const formalRes = collectReachable(tracked, read, rules, { formalOnly: true, extraKnown: side });
  const formal = formalRes.run;
  issues.push(...formalRes.issues);
  const g3Line = checkSh.split("\n").find((l) => l.includes('remembered "tests: Pion station sessions host (G3)"'));
  if (g3Line) {
    const base = /\bcd station\b/.test(g3Line) ? "station" : ".";
    const trackedSet = new Set(tracked);
    for (const m of g3Line.matchAll(/(?:^|[\s"'=])((?:\.\/)?(?:station\/)?side\/[\w./*-]+\.(?:[cm]?[jt]s))(?=$|[\s"';)|&>])/g)) {
      const rel = posix.normalize(m[1]!);
      const pat = rel.startsWith("station/") ? rel : posix.normalize(posix.join(base, rel));
      if (pat.includes("*")) {
        const re = patternOf(pat);
        for (const f of tracked) if (re.test(f)) formal.add(f);
      } else if (trackedSet.has(pat)) {
        formal.add(pat);
      }
    }
  }
  for (const f of [...formal].sort()) {
    if (!SOURCE.test(f)) continue;
    if (side.has(f)) issues.push(`${f}: formal CI test is also in scripts/side.sh: remove it from scripts/side.sh`);
    if (!SCOPE.test(f)) issues.push(`${f}: formal CI test is not covered by test-sleeps SCOPE`);
    if (!PION_UNIT.test(f) && !sleepsMain.test(f)) issues.push(`${f}: formal CI test is not matched by scripts/check.sh sleeps_main`);
    if (!PION_UNIT.test(f) && plan.baseSafe.test(f) && !plan.pureExcl.test(f) && plan.linuxSafe.test(f) && !plan.linuxExcl.test(f)) {
      issues.push(`${f}: formal CI test is skipped by both check_base and check_linux in scripts/plan.sh`);
    }
    if (!PION_UNIT.test(f) && !sparseIncludes(f)) issues.push(`${f}: formal CI test is excluded by &check-base-sparse in .github/workflows/pipeline.yml`);
  }
  for (const f of tracked) {
    if (SCOPE.test(f) && SOURCE.test(f) && !PION_UNIT.test(f) && !side.has(f) && !sparseIncludes(f)) {
      issues.push(`${f}: non-side SCOPE file is excluded by &check-base-sparse in .github/workflows/pipeline.yml`);
    }
  }
  return issues;
}

/// What is wrong, a line each: tests nothing runs in CI, rules gone stale, and formal CI wait-gate coverage gaps.
export function orphans(tracked: readonly string[], read: (file: string) => string, rules: Rules): string[] {
  const tests = tracked.filter((f) => TEST.test(f) && !f.startsWith("vendor/"));
  const known = new Set(tests);
  const has = new Set(tracked);
  const { run, issues } = collectReachable(tracked, read, rules);

  for (const [file, why] of Object.entries(rules.without)) {
    if (why.trim() === "") issues.push(`${file}: in WITHOUT with no reason`);
    if (!known.has(file)) issues.push(`${file}: in WITHOUT, and no such test file: take it out`);
    else if (run.has(file)) issues.push(`${file}: in WITHOUT, and something runs it now: take it out`);
  }
  for (const t of tests) {
    if (!run.has(t) && !Object.hasOwn(rules.without, t)) {
      issues.push(`${t}: no workflow or script runs this test: have one run it, or delete it (scripts/orphan-tests.ts says what counts)`);
    }
  }
  if (has.has("scripts/check.sh") && has.has("scripts/plan.sh") && has.has(".github/workflows/pipeline.yml") && has.has("scripts/side.sh")) {
    issues.push(...formalCoverageIssues(tracked, read, rules));
  }
  return issues;
}

if (import.meta.main) main();

/// Reads a tracked file from the worktree, falling back to the git index with an in-memory cache on sparse ENOENT.
export function createTrackedReader(root: string): (file: string) => string {
  const indexCache = new Map<string, string>();
  return (f: string): string => {
    try {
      return readFileSync(join(root, f), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      const hit = indexCache.get(f);
      if (hit !== undefined) return hit;
      const text = execFileSync("git", ["show", `:${f}`], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
      indexCache.set(f, text);
      return text;
    }
  };
}

function main() {
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter((f) => f !== "");
  const issues = orphans(tracked, createTrackedReader(root), { lists: LISTS, picks: PICKS, without: WITHOUT });
  for (const i of issues) console.error(i);
  if (issues.length > 0) process.exit(1);
}
