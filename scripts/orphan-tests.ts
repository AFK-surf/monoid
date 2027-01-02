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
import { basename, dirname, join, posix } from "node:path";

/// A test file by its name (vendor/ has its own upstream's).
export const TEST = /\.(?:test|spec)\.(?:[cm]?[jt]s|tsx|py)$|(?:^|\/)test_[^/]+\.py$|[-_]e2e\.(?:[cm]?[jt]s|py)$|(?:^|\/)contract\.py$/;
const WORKFLOWS = /^\.github\/.+\.ya?ml$/;

/// Source extensions scanned by scripts/test-sleeps.ts.
export const TEST_SLEEPS_SOURCE = /\.(ts|mts|cts|js|mjs|cjs|rs|pion|c)$/;
export const PION_UNIT_SOURCE = "^pion/.+_test\\.(pion|c)$";
export const PION_UNIT = new RegExp(PION_UNIT_SOURCE);
/// Formal blocking CI test files outside the default directory scopes or TEST filename pattern.
/// Single SSOT shared by scripts/test-sleeps.ts (MAIN_SCOPE_SOURCE + formalCiFiles) and scripts/orphan-tests.ts.
export const EXTRA_FORMAL_CI_SOURCES: readonly string[] = [
  "^pion/station-host/host_mesh/integration/.+\\.pion$",
  "^pion/station-test-harness/packages/.+\\.(pion|c)$",
  "^pion/app/scripts/(test-stillfail-web|cold-start-web|test-pdf-web|trace_test)\\.mjs$",
  "^pion/station/scripts/smoke-stdio(-test)?\\.mjs$",
  "^station/side/(claude-token-e2e\\.ts|login-peer-e2e\\.ts|pion-station-sessions-host-e2e\\.test\\.ts)$",
  "^pion/station-main/scripts/verify-native-diff\\.test\\.ts$",
  "^scripts/native-download-test\\.mjs$",
];
export const EXTRA_FORMAL_CI_RE = new RegExp(EXTRA_FORMAL_CI_SOURCES.join("|"));
export const MAIN_SCOPE_SOURCE =
  `^(station/test|cloud/test|test|e2e)/|^pion/(.+/)?tests?/|^client/(shell|iroh-wasm)/src/.+\\.rs$|^client/shell/tests/.+\\.rs$|^libs/mesh-transport/(src|tests)/.+\\.rs$|^station/native/(mesh|rescue|screen|screen-linux)/src/.+\\.rs$|^station/native/rescue/tests/.+\\.rs$|${EXTRA_FORMAL_CI_SOURCES.join("|")}|^scripts/[^/]+\\.test\\.[cm]?[jt]s$|^web/test/prefs\\.test\\.mjs$`;
export const META_TRIGGER_SOURCE =
  "^scripts/(test-sleeps\\.(ts|allow\\.json)|side\\.sh|lex\\.ts|orphan-tests\\.ts|pion-station-e2e-gate\\.mjs|windows-checks\\.ts|check\\.sh)$|^pion/station-host/tests/ci-tap-suites\\.json$";
export const SCOPE = new RegExp(`(?:${MAIN_SCOPE_SOURCE})|(?:${PION_UNIT_SOURCE})`);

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
export type RunStep = { command: string; workdir: string; matrix: Readonly<Record<string, readonly string[]>> };
export type ReachableOptions = {
  excludeWorkflows?: ReadonlySet<string> | undefined;
  excludeScripts?: ReadonlySet<string> | undefined;
  skipMissing?: boolean | undefined;
};

/// Checks whether the command prefix opening a heredoc is a pure shell interpreter reading commands from stdin
/// (e.g. `bash <<'SH'`, `sh -euo pipefail <<'SH'`), as opposed to a data consumer (`cat`, `python3 -`, `sh file.sh`).
function isPureShellHeredocOpener(beforeHeredoc: string): boolean {
  // Take only the last simple command segment before the heredoc redirection.
  let segStart = 0;
  let sq = false;
  let dq = false;
  for (let i = 0; i < beforeHeredoc.length; i++) {
    const ch = beforeHeredoc[i]!;
    if (ch === "\\" && !sq) {
      i++;
      continue;
    }
    if (ch === "'" && !dq) sq = !sq;
    else if (ch === '"' && !sq) dq = !dq;
    else if (!sq && !dq && (ch === ";" || ch === "|" || ch === "&" || ch === "(")) segStart = i + 1;
  }
  const tokens = tokenizeShell(beforeHeredoc.slice(segStart));
  const idx = skipShellCommandPrefixes(tokens, 0);
  if (idx >= tokens.length) return false;
  const tok = tokens[idx]!;
  if (tok !== "sh" && tok !== "bash" && !tok.endsWith("/sh") && !tok.endsWith("/bash")) return false;
  for (let j = idx + 1; j < tokens.length; j++) {
    const t = tokens[j]!;
    if (t === "-c" || /^-[a-zA-Z]*c$/.test(t)) return false;
    if (/^[-+][a-zA-Z]*[oO]$/.test(t)) {
      j++;
      continue;
    }
    if (t === "--" || t === "-s") return true;
    if (t.startsWith("-") || t.startsWith("+")) continue;
    return false;
  }
  return true;
}

/// Strips POSIX heredoc bodies (`<<TAG`, `<<'TAG'`, `<<"TAG"`, `<<-TAG`) while preserving the command line
/// that opens each heredoc (and keeping the body when opened by a pure `sh`/`bash` interpreter),
/// ignoring `<<<` here-strings, quoted `<<`, and comments.
export function stripShellHeredocs(text: string): string {
  const lines = text.split("\n");
  // YAML `run: |` blocks preserve uniform leading indentation across lines; strip it only when matching delimiters.
  let baseIndent = Infinity;
  for (const l of lines) {
    if (l.trim().length === 0) continue;
    let n = 0;
    while (n < l.length && l[n] === " ") n++;
    if (n < baseIndent) baseIndent = n;
  }
  const dedent = Number.isFinite(baseIndent) ? baseIndent : 0;
  const out: string[] = [];
  const pending: Array<{ tag: string; stripTabs: boolean; keepBody: boolean }> = [];
  for (const line of lines) {
    if (pending.length > 0) {
      const cur = pending[0]!;
      const shifted = dedent > 0 && line.startsWith(" ".repeat(dedent)) ? line.slice(dedent) : line;
      const cmp = cur.stripTabs ? shifted.replace(/^\t+/, "") : shifted;
      if (cmp === cur.tag) {
        pending.shift();
        out.push("");
      } else {
        out.push(cur.keepBody ? line : "");
      }
      continue;
    }
    let outLine = line;
    const removals: Array<[number, number]> = [];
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
      else if (ch === "#" && !sq && !dq && (i === 0 || /\s/.test(line[i - 1]!))) break;
      else if (!sq && !dq && ch === "<" && line[i + 1] === "<") {
        if (line[i + 2] === "<") {
          i += 2;
          continue;
        }
        let j = i + 2;
        let stripTabs = false;
        if (line[j] === "-") {
          stripTabs = true;
          j++;
        }
        while (j < line.length && (line[j] === " " || line[j] === "\t")) j++;
        let tag = "";
        let tsq = false;
        let tdq = false;
        while (j < line.length) {
          const c = line[j]!;
          if (c === "\\" && !tsq && j + 1 < line.length) {
            tag += line[j + 1]!;
            j += 2;
            continue;
          }
          if (c === "'" && !tdq) {
            tsq = !tsq;
            j++;
            continue;
          }
          if (c === '"' && !tsq) {
            tdq = !tdq;
            j++;
            continue;
          }
          if (!tsq && !tdq && /[\s;&|<>()]/.test(c)) break;
          tag += c;
          j++;
        }
        if (tag) {
          pending.push({ tag, stripTabs, keepBody: isPureShellHeredocOpener(line.slice(0, i)) });
          removals.push([i, j]);
        }
        i = j - 1;
      }
    }
    if (removals.length > 0) {
      for (let k = removals.length - 1; k >= 0; k--) {
        const [s, e] = removals[k]!;
        outLine = outLine.slice(0, s) + " " + outLine.slice(e);
      }
    }
    out.push(outLine);
  }
  return out.join("\n");
}

/// Strips `#` comments from shell lines (ignoring `#` inside single/double quotes and stripping heredoc bodies first).
export function stripShellComments(text: string): string {
  return stripShellHeredocs(text)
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
          cmd = rest;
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
        out.push({ command: cmd, workdir: stepWorkdir ?? jobWorkdir, matrix: matrixCopy });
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

/// Extracts `file: "..."` entries from an array declaration `export const <name> = [ ... ]` in JS/TS source.
export function extractSuiteArrayFiles(cleanJs: string, constName: string): string[] {
  const startRe = new RegExp(`\\bexport\\s+const\\s+${constName}\\s*=\\s*\\[`);
  const m = startRe.exec(cleanJs);
  if (!m) return [];
  let depth = 1;
  let i = m.index + m[0].length;
  const start = i;
  while (i < cleanJs.length && depth > 0) {
    const ch = cleanJs[i]!;
    if (ch === "[") depth++;
    else if (ch === "]") depth--;
    i++;
  }
  const slice = cleanJs.slice(start, i - 1);
  return [...slice.matchAll(/\bfile\s*:\s*["']([^"']+)["']/g)].map((x) => x[1]!);
}

/// Extracts `String.raw\`...\`` script bodies from `scripts/windows-checks.ts`.
function extractRawTemplateCommands(cleanJs: string): string[] {
  return [...cleanJs.matchAll(/String\.raw`([\s\S]*?)`/g)].map((m) => m[1]!);
}

type WorkItem = { file: string; base: string; command: string; matrix: Readonly<Record<string, readonly string[]>> };

const NODE_TEST_VALUE_FLAGS = new Set([
  "--test-name-pattern",
  "--test-reporter",
  "--test-reporter-destination",
  "--test-concurrency",
  "--test-shard",
  "--test-timeout",
  "--test-skip-pattern",
  "--import",
  "--loader",
  "--require",
  "--conditions",
  "--env-file",
  "--env-file-if-exists",
  "--watch-path",
  "-r",
  "-C",
]);

/// Splits a shell snippet into simple commands on unquoted newlines, `;`, `&&`, `||`, `|`, `(`, `)`.
function splitShellCommands(text: string): string[] {
  const joined = stripShellHeredocs(text).replace(/\\\r?\n/g, " ");
  const out: string[] = [];
  let cur = "";
  let sq = false;
  let dq = false;
  for (let i = 0; i < joined.length; i++) {
    const ch = joined[i]!;
    if (ch === "\\" && !sq && i + 1 < joined.length) {
      cur += ch + joined[i + 1]!;
      i++;
      continue;
    }
    if (ch === "'" && !dq) sq = !sq;
    else if (ch === '"' && !sq) dq = !dq;
    else if (!sq && !dq) {
      if (ch === "\n" || ch === ";" || ch === "(" || ch === ")") {
        if (cur.trim()) out.push(cur);
        cur = "";
        continue;
      }
      if ((ch === "&" && joined[i + 1] === "&") || (ch === "|" && joined[i + 1] === "|")) {
        if (cur.trim()) out.push(cur);
        cur = "";
        i++;
        continue;
      }
      if (ch === "|") {
        if (cur.trim()) out.push(cur);
        cur = "";
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

/// Tokenizes a simple shell command respecting single/double quotes and backslash escapes.
function tokenizeShell(cmd: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let hasToken = false;
  let sq = false;
  let dq = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (ch === "\\" && !sq && i + 1 < cmd.length) {
      cur += cmd[i + 1]!;
      hasToken = true;
      i++;
      continue;
    }
    if (ch === "'" && !dq) {
      sq = !sq;
      hasToken = true;
      continue;
    }
    if (ch === '"' && !sq) {
      dq = !dq;
      hasToken = true;
      continue;
    }
    if (!sq && !dq && /\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = "";
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(cur);
  return tokens;
}

const SHELL_PREFIX_KEYWORDS = new Set(["if", "then", "do", "else", "elif", "while", "until", "!", "{", "time", "exec", "command", "nohup"]);

/// Advances past leading env assignments, `${...}` expansions, shell keywords, and known wrappers
/// (`nice`, `env`, `timeout`, `with-timeout.sh`, `check.sh`'s `step`/`parsed`/`remembered`).
function skipShellCommandPrefixes(tokens: readonly string[], startIdx: number): number {
  let idx = startIdx;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (
      /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok) ||
      (tok.startsWith("${") && tok.endsWith("}")) ||
      SHELL_PREFIX_KEYWORDS.has(tok)
    ) {
      idx++;
      continue;
    }
    if (tok === "nice") {
      idx++;
      if (idx < tokens.length && (tokens[idx] === "-n" || tokens[idx] === "--adjustment")) idx += 2;
      else if (idx < tokens.length && tokens[idx]!.startsWith("--adjustment=")) idx++;
      continue;
    }
    if (tok === "env") {
      idx++;
      while (idx < tokens.length) {
        const t = tokens[idx]!;
        if (t === "-u" || t === "-C" || t === "-S" || t === "--unset" || t === "--chdir" || t === "--split-string") {
          idx += 2;
          continue;
        }
        if (t.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
          idx++;
          continue;
        }
        break;
      }
      continue;
    }
    if (tok === "timeout" || tok.endsWith("/timeout")) {
      idx++;
      while (idx < tokens.length) {
        const t = tokens[idx]!;
        if (t === "-k" || t === "-s" || t === "--kill-after" || t === "--signal") {
          idx += 2;
          continue;
        }
        if (t.startsWith("-")) {
          idx++;
          continue;
        }
        // Skip the duration argument.
        idx++;
        break;
      }
      continue;
    }
    if (tok === "scripts/with-timeout.sh" || tok.endsWith("/with-timeout.sh")) {
      idx += 2;
      continue;
    }
    if (tok === "step") {
      idx++;
      while (idx < tokens.length && tokens[idx]!.startsWith("-")) idx++;
      // Title.
      if (idx < tokens.length) idx++;
      while (idx < tokens.length) {
        if (tokens[idx] === "index") idx++;
        else if (tokens[idx] === "after" && idx + 1 < tokens.length) idx += 2;
        else break;
      }
      continue;
    }
    if (tok === "parsed") {
      idx++;
      // Title.
      if (idx < tokens.length) idx++;
      if (idx < tokens.length && tokens[idx] === "index") idx++;
      continue;
    }
    if (tok === "remembered") {
      idx++;
      // Title and inputs.
      idx += 2;
      while (idx < tokens.length && tokens[idx] === "after" && idx + 1 < tokens.length) idx += 2;
      continue;
    }
    break;
  }
  return idx;
}

/// Filters out simple shell commands whose main command (after skipping assignments/keywords/wrappers) is `echo` or `printf`,
/// so non-executing log lines cannot contribute files to `run` path scanning.
export function stripOutputCommands(command: string): string {
  const kept: string[] = [];
  for (const part of splitShellCommands(command)) {
    const tokens = tokenizeShell(part);
    const idx = skipShellCommandPrefixes(tokens, 0);
    const cmd = tokens[idx];
    if (cmd && (cmd === "echo" || cmd === "printf" || cmd.endsWith("/echo") || cmd.endsWith("/printf"))) continue;
    kept.push(part);
  }
  return kept.join("\n");
}

/// Extracts explicit file/glob arguments passed to `node ... --test <args>` from command position only
/// (through known wrappers: `env`, `timeout`, `with-timeout.sh`, `sh`/`bash -c`, `check.sh`'s `step`/`parsed`/`remembered`,
/// and `node <script> ... -- node --test ...`), never matching arguments to commands like `echo`/`printf`.
function extractExplicitNodeTests(command: string): string[] {
  const args: string[] = [];
  const collectArgs = (tokens: readonly string[], startIdx: number) => {
    for (let idx = startIdx; idx < tokens.length; idx++) {
      const tok = tokens[idx]!;
      if (/^(?:\d*[<>]|&>)/.test(tok)) break;
      if (NODE_TEST_VALUE_FLAGS.has(tok)) {
        idx++;
        continue;
      }
      if (tok.startsWith("-") || tok.includes("$")) continue;
      args.push(tok);
    }
  };
  const scanCommand = (tokens: readonly string[], startIdx: number) => {
    let idx = startIdx;
    while (idx < tokens.length) {
      idx = skipShellCommandPrefixes(tokens, idx);
      if (idx >= tokens.length) return;
      const tok = tokens[idx]!;
      if (tok === "sh" || tok === "bash" || tok.endsWith("/sh") || tok.endsWith("/bash")) {
        let j = idx + 1;
        let isInlineCmd = false;
        while (j < tokens.length) {
          const t = tokens[j]!;
          if (t === "-c" || /^-[a-zA-Z]*c$/.test(t)) {
            isInlineCmd = true;
            j++;
            break;
          }
          if (/^[-+][a-zA-Z]*[oO]$/.test(t)) {
            j += 2;
            continue;
          }
          if (t.startsWith("-") || t.startsWith("+")) {
            j++;
            continue;
          }
          break;
        }
        if (isInlineCmd && j < tokens.length) {
          for (const inner of splitShellCommands(tokens[j]!)) {
            scanCommand(tokenizeShell(inner), 0);
          }
          return;
        }
        if (j + 1 < tokens.length && (tokens[j] === "scripts/with-timeout.sh" || tokens[j]!.endsWith("/with-timeout.sh"))) {
          idx = j + 2;
          continue;
        }
        return;
      }
      if (tok === "node" || tok.endsWith("/node")) {
        let j = idx + 1;
        while (j < tokens.length) {
          const t = tokens[j]!;
          if (t === "--test") {
            collectArgs(tokens, j + 1);
            return;
          }
          if (t === "--") {
            scanCommand(tokens, j + 1);
            return;
          }
          if (NODE_TEST_VALUE_FLAGS.has(t)) {
            j += 2;
            continue;
          }
          if (t.startsWith("-")) {
            j++;
            continue;
          }
          // Non-flag positional script path: only follow an inner command after `--`.
          const dashDash = tokens.indexOf("--", j + 1);
          if (dashDash >= 0) scanCommand(tokens, dashDash + 1);
          return;
        }
        return;
      }
      return;
    }
  };
  for (const part of splitShellCommands(command)) {
    scanCommand(tokenizeShell(part), 0);
  }
  return args;
}

/// Collects all test files reachable from CI workflows through called `.sh` scripts, `package.json` scripts, LISTS, and PICKS.
/// Also returns `explicitTests`: tracked TEST_SLEEPS_SOURCE files passed directly to `node ... --test <args>`, regardless of TEST naming.
export function collectReachableTests(
  tracked: readonly string[],
  read: (file: string) => string | undefined,
  rules: { lists: readonly string[]; picks: readonly Pick[] },
  opts: ReachableOptions = {},
): { run: Set<string>; explicitTests: Set<string>; deps: Set<string>; issues: string[] } {
  const norm = (p: string) => posix.normalize(p.replace(/\\/g, "/"));
  const tests = tracked.filter((f) => TEST.test(f) && !f.startsWith("vendor/"));
  const sourceFiles = tracked.filter((f) => TEST_SLEEPS_SOURCE.test(f) && !f.startsWith("vendor/"));
  const known = new Set(tests);
  const sourceSet = new Set(sourceFiles);
  const has = new Set(tracked);
  const run = new Set<string>();
  const explicitTests = new Set<string>();
  const deps = new Set<string>();
  const issues: string[] = [];

  const readText = (file: string): string | undefined => {
    try {
      return read(file);
    } catch (err) {
      if (opts.skipMissing && (err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
      throw err;
    }
  };

  const take = (pattern: string) => {
    if (!pattern || pattern.includes("$")) return;
    if (!/[*{]/.test(pattern)) {
      const p = norm(pattern);
      if (known.has(p)) run.add(p);
      return;
    }
    const re = patternOf(pattern);
    for (const t of tests) if (re.test(t)) run.add(t);
  };

  const takeExplicit = (pattern: string) => {
    if (!pattern || pattern.includes("$")) return;
    if (!/[*{]/.test(pattern)) {
      const p = norm(pattern);
      if (sourceSet.has(p)) explicitTests.add(p);
      return;
    }
    const re = patternOf(pattern);
    for (const f of sourceFiles) if (re.test(f)) explicitTests.add(f);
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

  const workflows = tracked.filter((f) => WORKFLOWS.test(f) && !f.startsWith("vendor/") && !opts.excludeWorkflows?.has(f));
  for (const wf of workflows) {
    deps.add(wf);
    const text = readText(wf);
    if (text === undefined) continue;
    for (const step of stepsOf(text)) {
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
        const text = readText(pkgPath);
        s = text ? ((JSON.parse(text) as { scripts?: Record<string, string> }).scripts ?? {}) : {};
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
      if (!shPath || opts.excludeScripts?.has(shPath)) continue;
      deps.add(shPath);
      const shText = readText(shPath);
      if (shText === undefined) continue;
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
        deps.add(pkgPath);
        const scriptCmd = readPkgScripts(pkgPath)[scriptName];
        if (scriptCmd) {
          enqueue({ file: pkgPath, base: posix.dirname(pkgPath), command: stripShellComments(scriptCmd), matrix: item.matrix });
        }
      }
    }

    // 3. Extract test file paths and globs directly executed by this command (ignoring output-only echo/printf and unknown `$VAR`).
    const execOnly = stripOutputCommands(t);
    const paths: string[] = [];
    for (const m of execOnly.matchAll(/(?:^|[\s"'=,(])((?:[\w@.*/-]|\{[\w,.*-]+\})+\.(?:[cm]?[jt]s|tsx|py))\b/g)) {
      paths.push(m[1]!);
    }
    for (const m of execOnly.matchAll(/unittest discover -s (\S+) -p ['"]([^'"]+)['"]/g)) {
      paths.push(`${m[1]}/${m[2]}`);
    }
    for (const p of new Set(paths)) {
      if (p.includes("$")) continue;
      const rel = p.replace(/^\/+/, "");
      for (const b of bases) take(norm(posix.join(b, rel)));
    }

    // 4. Collect explicit `node ... --test <args>` targets regardless of TEST filename regex.
    for (const arg of new Set(extractExplicitNodeTests(t))) {
      const rel = arg.replace(/^\/+/, "");
      for (const b of bases) takeExplicit(norm(posix.join(b, rel)));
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
      issues.push(`${file}: a LISTS entry with no such file: take it out`);
      continue;
    }
    deps.add(file);
    if (file.endsWith(".json")) {
      const helper = file.replace(/\.json$/, ".mjs");
      // Check if helper is invoked directly or via `load_suite` (when workflow defines helper in TAP_SUITES).
      const helperReached = isReached(helper) || reachedCommands.some((c) => /\bload_suite\b/.test(c.command));
      if (!helperReached) {
        issues.push(`${file}: a LISTS entry no command reads: take it out, or run it`);
        continue;
      }
      const listText = readText(file);
      if (listText === undefined) continue;
      const suites = JSON.parse(listText) as Record<string, { files?: string[] }>;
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
        for (const f of def.files ?? []) take(norm(f));
      }
    } else if (file.endsWith("pion-station-e2e-gate.mjs")) {
      if (!isReached(file)) {
        issues.push(`${file}: a LISTS entry no command reads: take it out, or run it`);
        continue;
      }
      const gateText = readText(file);
      if (gateText === undefined) continue;
      const cleanJs = stripJsComments(gateText);
      for (const f of extractSuiteArrayFiles(cleanJs, "SUITES")) take(norm(f));
      const includesQuarantined = reachedCommands.some((c) => c.command.includes("pion-station-e2e-gate.mjs") && c.command.includes("--include-quarantined"));
      if (includesQuarantined) {
        for (const f of extractSuiteArrayFiles(cleanJs, "QUARANTINED_SUITES")) take(norm(f));
      }
    } else if (file.endsWith("windows-checks.ts")) {
      if (!isReached(file)) {
        issues.push(`${file}: a LISTS entry no command reads: take it out, or run it`);
        continue;
      }
      const winText = readText(file);
      if (winText === undefined) continue;
      const cleanJs = stripJsComments(winText);
      for (const cmd of extractRawTemplateCommands(cleanJs)) {
        enqueue({ file, base: ".", command: stripShellComments(cmd), matrix: {} });
      }
      while (queue.length > 0) processCommand(queue.shift()!);
    } else {
      if (!isReached(file)) {
        issues.push(`${file}: a LISTS entry no command reads: take it out, or run it`);
        continue;
      }
      const listText = readText(file);
      if (listText === undefined) continue;
      const cleanJs = stripJsComments(listText);
      enqueue({ file, base: posix.dirname(file), command: cleanJs, matrix: {} });
      while (queue.length > 0) processCommand(queue.shift()!);
    }
  }

  // Process PICKS strictly against reached commands.
  for (const { by, takes, says } of rules.picks) {
    if (!has.has(by)) issues.push(`${by}: a PICKS entry with no such file: take it out`);
    else if (!isReached(by)) issues.push(`${by}: a PICKS entry no command runs: take it out, or run it`);
    else {
      deps.add(by);
      const byText = readText(by);
      if (byText === undefined) continue;
      if (!stripJsComments(byText).includes(says)) issues.push(`${by}: no longer says ${JSON.stringify(says)}: correct what PICKS has it take`);
      else take(takes);
    }
  }

  return { run, explicitTests, deps, issues };
}

/// A shell script's commands: each line up to a `#` that begins a word outside quotes (a comment), the rest gone.
export const shellCommands = stripShellComments;

/// The files `scripts/side.sh` runs: the path globs its commands name (`e2e/rigs.ts`,
/// `pion/station-host/tests/steady/*.test.ts`), never one a comment names.
export function sideFiles(sideSh: string, tracked: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const m of shellCommands(sideSh).matchAll(/(?:^|[\s"'=]|["']#)(?:\.\.\/)*((?:e2e|pion|station|test)\/[\w./*-]+\.(?:ts|mjs|rs|c))(?=$|[\s"';)|&>])/g)) {
    const re = new RegExp(`^${m[1]!.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`);
    for (const f of tracked) if (re.test(f)) out.add(f);
  }
  return out;
}

/// Reads multiple git object specs (e.g. `:path` or `<rev>:path`) in one `git cat-file --batch` call.
function catFileBatch(root: string, specs: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  if (specs.length === 0) return out;
  const buf = execFileSync("git", ["cat-file", "--batch"], {
    cwd: root,
    input: `${specs.join("\n")}\n`,
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: 1 << 28,
  });
  let offset = 0;
  for (const spec of specs) {
    const nl = buf.indexOf(10, offset);
    if (nl < 0) break;
    const header = buf.toString("utf8", offset, nl);
    offset = nl + 1;
    if (header.endsWith(" missing")) continue;
    const sp1 = header.indexOf(" ");
    const sp2 = header.indexOf(" ", sp1 + 1);
    const size = sp2 >= 0 ? Number(header.slice(sp2 + 1)) : Number.NaN;
    if (!Number.isFinite(size) || size < 0) continue;
    out.set(spec, buf.toString("utf8", offset, offset + size));
    offset += size + 1;
  }
  return out;
}

const SPARSE_READ_CANDIDATE = new Set<string>([
  "scripts/check.sh",
  "scripts/plan.sh",
  "scripts/side.sh",
  ...LISTS,
  ...PICKS.map((p) => p.by),
]);

function isSparseReadCandidate(path: string): boolean {
  if (path.startsWith("vendor/")) return false;
  return SPARSE_READ_CANDIDATE.has(path) || WORKFLOWS.test(path) || path.endsWith(".sh") || path.endsWith("package.json");
}

/// In partial clones (promisor remote), batch-fetches any missing object IDs in one `git fetch`
/// so `git cat-file --batch` avoids one network round-trip per object.
function prefetchMissingPromisorObjects(root: string, paths: readonly string[]): void {
  if (paths.length === 0) return;
  let isPromisor = false;
  try {
    const out = execFileSync("git", ["config", "--get-regexp", "^remote\\..*\\.promisor$"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    isPromisor = out.trim().length > 0;
  } catch {
    return;
  }
  if (!isPromisor) return;
  try {
    const lsOut = execFileSync("git", ["ls-files", "-s", "-z", "--", ...paths], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 1 << 28,
    });
    const oids = new Set<string>();
    for (const entry of lsOut.split("\0")) {
      if (!entry) continue;
      const oid = entry.split(/\s+/)[1];
      if (oid && /^[0-9a-f]{40}$/.test(oid)) oids.add(oid);
    }
    if (oids.size === 0) return;
    const checkBuf = execFileSync("git", ["cat-file", "--batch-check"], {
      cwd: root,
      input: `${[...oids].join("\n")}\n`,
      stdio: ["pipe", "pipe", "ignore"],
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
      maxBuffer: 1 << 28,
    });
    const missing: string[] = [];
    for (const line of checkBuf.toString("utf8").split("\n")) {
      if (line.endsWith(" missing")) {
        const oid = line.slice(0, line.indexOf(" "));
        if (/^[0-9a-f]{40}$/.test(oid)) missing.push(oid);
      }
    }
    if (missing.length > 0) {
      execFileSync("git", ["fetch", "--no-tags", "--no-write-fetch-head", "origin", ...missing], {
        cwd: root,
        stdio: "ignore",
      });
    }
  } catch {
    // Smoothly fall back to `cat-file --batch` lazy fetch if prefetch fails.
  }
}

/// Reads a tracked file from the worktree, falling back to the git index with an in-memory cache
/// when sparse checkout has not materialized it on disk (batch-loading skip-worktree candidates once).
export function createTrackedReader(root: string): (file: string) => string {
  const indexCache = new Map<string, string>();
  let skipLoaded = false;
  const loadSkipWorktreeBatch = () => {
    if (skipLoaded) return;
    skipLoaded = true;
    const entries = execFileSync("git", ["ls-files", "-v", "-z"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 1 << 28,
    }).split("\0");
    const specs: string[] = [];
    const paths: string[] = [];
    for (const entry of entries) {
      if (entry.length < 3 || (entry[0] !== "S" && entry[0] !== "s") || entry[1] !== " ") continue;
      const p = posix.normalize(entry.slice(2).replace(/\\/g, "/"));
      if (!isSparseReadCandidate(p) || indexCache.has(p)) continue;
      specs.push(`:${p}`);
      paths.push(p);
    }
    if (specs.length === 0) return;
    prefetchMissingPromisorObjects(root, paths);
    const loaded = catFileBatch(root, specs);
    for (let i = 0; i < paths.length; i++) {
      const text = loaded.get(specs[i]!);
      if (text !== undefined) indexCache.set(paths[i]!, text);
    }
  };
  return (file: string): string => {
    const key = posix.normalize(file.replace(/\\/g, "/"));
    try {
      return readFileSync(join(root, key), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      const cached = indexCache.get(key);
      if (cached !== undefined) return cached;
      loadSkipWorktreeBatch();
      const batched = indexCache.get(key);
      if (batched !== undefined) return batched;
      const text = execFileSync("git", ["show", `:${key}`], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 1 << 28,
      });
      indexCache.set(key, text);
      return text;
    }
  };
}

/// Formal blocking CI test files declared in manifests outside default directory scopes or TEST pattern,
/// combined with all tests reachable from non-`side.yml` workflows (excluding `side.sh` and `host-sessions-made-with.sh`)
/// plus every tracked file matching EXTRA_FORMAL_CI_RE.
/// Collects formal CI files along with the exact set of entry/config files read to compute them.
function collectFormalCiWithDeps(
  read: (file: string) => string | undefined,
  tracked: readonly string[] = [],
  opts: { skipMissing?: boolean | undefined; rules?: { lists: readonly string[]; picks: readonly Pick[] } } = {},
): { formal: Set<string>; deps: Set<string> } {
  const norm = (p: string) => posix.normalize(p.replace(/\\/g, "/"));
  const readText = (file: string): string | undefined => {
    try {
      return read(file);
    } catch (err) {
      if (opts.skipMissing && (err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
      throw err;
    }
  };
  const out = new Set<string>();
  const deps = new Set<string>();
  const tapText = readText("pion/station-host/tests/ci-tap-suites.json");
  if (tapText !== undefined) deps.add("pion/station-host/tests/ci-tap-suites.json");
  if (tapText !== undefined && tapText !== "") {
    const tap = JSON.parse(tapText) as Record<string, { files?: string[] }>;
    for (const def of Object.values(tap)) {
      for (const f of def.files ?? []) out.add(norm(f));
    }
  }
  const gateText = readText("scripts/pion-station-e2e-gate.mjs");
  if (gateText !== undefined) deps.add("scripts/pion-station-e2e-gate.mjs");
  if (gateText !== undefined && gateText !== "") {
    const gate = stripJsComments(gateText);
    for (const f of extractSuiteArrayFiles(gate, "SUITES")) out.add(norm(f));
  }
  const checkSh = readText("scripts/check.sh");
  if (checkSh !== undefined) deps.add("scripts/check.sh");
  if (checkSh !== undefined && checkSh !== "") {
    const g3Line = checkSh.split("\n").find((l) => l.includes('remembered "tests: Pion station sessions host (G3)"'));
    if (g3Line) {
      const base = /\bcd station\b/.test(g3Line) ? "station" : ".";
      for (const arg of extractExplicitNodeTests(g3Line)) {
        const rel = norm(arg.replace(/^\/+/, ""));
        out.add(rel.startsWith("station/") ? rel : norm(posix.join(base, rel)));
      }
    }
  }
  if (tracked.length > 0) {
    const rules = opts.rules ?? { lists: LISTS, picks: PICKS };
    const { run, explicitTests, deps: reachDeps } = collectReachableTests(tracked, readText, rules, {
      excludeWorkflows: new Set([".github/workflows/side.yml"]),
      excludeScripts: new Set(["scripts/side.sh", "scripts/host-sessions-made-with.sh"]),
      skipMissing: opts.skipMissing,
    });
    for (const d of reachDeps) deps.add(d);
    for (const f of run) out.add(norm(f));
    for (const f of explicitTests) out.add(norm(f));
    for (const f of tracked) {
      const fn = norm(f);
      if (TEST_SLEEPS_SOURCE.test(fn) && EXTRA_FORMAL_CI_RE.test(fn)) out.add(fn);
    }
  }
  return { formal: out, deps };
}

export function collectFormalCiFiles(
  read: (file: string) => string | undefined,
  tracked: readonly string[] = [],
  opts: { skipMissing?: boolean | undefined; rules?: { lists: readonly string[]; picks: readonly Pick[] } } = {},
): Set<string> {
  return collectFormalCiWithDeps(read, tracked, opts).formal;
}

/// Parses `pure_safe`, `pure_excl`, `base_safe`, `linux_safe`, and `linux_excl` from `scripts/plan.sh`.
export function parsePlanRules(planSh: string): {
  pureSafe: RegExp;
  pureExcl: RegExp;
  baseSafe: RegExp;
  linuxSafe: RegExp;
  linuxExcl: RegExp;
} {
  const get = (name: string, quote: "'" | '"'): string => {
    const re = new RegExp(`^\\s*local\\s+${name}=${quote}([^${quote}]+)${quote}$`, "m");
    const m = re.exec(planSh);
    if (!m) throw new Error(`scripts/plan.sh: missing local ${name}`);
    return m[1]!;
  };
  const pureSafeSrc = get("pure_safe", "'");
  const pureExclSrc = get("pure_excl", "'");
  const expand = (s: string) => s.replace(/\$\{pure_safe\}/g, pureSafeSrc).replace(/\$\{pure_excl\}/g, pureExclSrc);
  const baseSafeSrc = expand(get("base_safe", '"'));
  const linuxSafeSrc = expand(get("linux_safe", '"'));
  const linuxExclSrc = expand(get("linux_excl", '"'));
  return {
    pureSafe: new RegExp(pureSafeSrc),
    pureExcl: new RegExp(pureExclSrc),
    baseSafe: new RegExp(baseSafeSrc),
    linuxSafe: new RegExp(linuxSafeSrc),
    linuxExcl: new RegExp(linuxExclSrc),
  };
}

/// Compiles a no-cone sparse-checkout rule matcher for `&check-base-sparse` in `.github/workflows/pipeline.yml`.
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
      if (body.startsWith("/**/", i)) {
        re += "/(?:.*/)?";
        i += 3;
      } else if (body.startsWith("**/", i)) {
        re += "(?:.*/)?";
        i += 2;
      } else if (body.startsWith("/**", i) && i + 3 === body.length) {
        re += "/.+";
        i += 2;
      } else if (body.startsWith("**", i)) {
        re += ".*";
        i += 1;
      } else if (body[i] === "*") {
        re += "[^/]*";
      } else if (body[i] === "?") {
        re += "[^/]";
      } else {
        re += body[i]!.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      }
    }
    rules.push({ negate, re: new RegExp(`^${re}$`) });
  }
  return (path: string) => {
    const p = posix.normalize(path.replace(/\\/g, "/")).replace(/^\/+/, "");
    let included = false;
    for (const r of rules) {
      if (r.re.test(p)) included = !r.negate;
    }
    return included;
  };
}

/// Deterministic zero-dependency guard ensuring every formal blocking CI test source is covered by
/// test-sleeps SCOPE (never exempted by side.sh), sleeps_main (or PION_UNIT), plan.sh, and &check-base-sparse.
export function formalCoverageIssues(
  tracked: readonly string[],
  read: (file: string) => string | undefined,
  rules: { lists: readonly string[]; picks: readonly Pick[] },
  opts: { skipMissing?: boolean | undefined } = {},
): string[] {
  const issues: string[] = [];
  const checkSh = read("scripts/check.sh");
  const planSh = read("scripts/plan.sh");
  const pipelineYml = read(".github/workflows/pipeline.yml");
  if (!checkSh || !planSh || !pipelineYml) return issues;

  const sleepsMainMatch = checkSh.match(/^sleeps_main='([^']+)'$/m);
  if (!sleepsMainMatch) return ["scripts/check.sh: missing sleeps_main"];
  const sleepsMain = new RegExp(sleepsMainMatch[1]!);
  const metaTrigger = new RegExp(META_TRIGGER_SOURCE);
  for (const listFile of rules.lists) {
    if (!metaTrigger.test(listFile)) {
      issues.push(`${listFile}: LISTS entry is not matched by META_TRIGGER_SOURCE`);
    }
    if (!sleepsMain.test(listFile)) {
      issues.push(`${listFile}: LISTS entry is not matched by scripts/check.sh sleeps_main`);
    }
  }

  let planRules: ReturnType<typeof parsePlanRules>;
  let sparseIncludes: (path: string) => boolean;
  try {
    planRules = parsePlanRules(planSh);
    sparseIncludes = parseSparseRules(pipelineYml);
  } catch (err) {
    return [err instanceof Error ? err.message : String(err)];
  }

  const sideSh = read("scripts/side.sh") ?? "";
  const side = sideFiles(sideSh, tracked);
  const formal = collectFormalCiFiles(read, tracked, { skipMissing: opts.skipMissing, rules });

  for (const f of [...formal].sort()) {
    if (!TEST_SLEEPS_SOURCE.test(f)) continue;
    const exempt = side.has(f) && !formal.has(f);
    if (!SCOPE.test(f) || exempt) {
      issues.push(`${f}: formal CI test is not covered by test-sleeps SCOPE (or is wrongly exempted by scripts/side.sh)`);
    }
    if (!PION_UNIT.test(f) && !sleepsMain.test(f)) {
      issues.push(`${f}: formal CI test is not matched by scripts/check.sh sleeps_main`);
    }
    const baseSkipped = planRules.baseSafe.test(f) && !planRules.pureExcl.test(f);
    const linuxSkipped = planRules.linuxSafe.test(f) && !planRules.linuxExcl.test(f);
    if (baseSkipped && linuxSkipped) {
      issues.push(`${f}: formal CI test is skipped by both check_base and check_linux in scripts/plan.sh`);
    }
    if (!PION_UNIT.test(f) && !sparseIncludes(f)) {
      issues.push(`${f}: formal CI test is excluded from &check-base-sparse`);
    }
  }
  return issues;
}

/// What is wrong, a line each: tests nothing runs in CI, and rules gone stale.
export function orphans(tracked: readonly string[], read: (file: string) => string, rules: Rules): string[] {
  const tests = tracked.filter((f) => TEST.test(f) && !f.startsWith("vendor/"));
  const known = new Set(tests);
  const has = new Set(tracked);
  const { run, issues } = collectReachableTests(tracked, read, rules);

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
  if (has.has("scripts/check.sh") && has.has("scripts/plan.sh") && has.has(".github/workflows/pipeline.yml")) {
    issues.push(...formalCoverageIssues(tracked, read, rules));
  }
  return issues;
}

if (import.meta.main) main();

function main() {
  const args = process.argv.slice(2);
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  if (args[0] === "--formal-added") {
    const baseRef = args[1];
    if (!baseRef || baseRef.startsWith("-") || args.length !== 2) {
      console.error("usage: node scripts/orphan-tests.ts --formal-added <baseRef>");
      process.exit(2);
    }
    execFileSync("git", ["cat-file", "-e", `${baseRef}^{commit}`], {
      cwd: root,
      stdio: "ignore",
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
    });
    const changed = execFileSync("git", ["diff", "--no-renames", "--name-only", "-z", baseRef], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 1 << 28,
    }).split("\0").filter((f) => f !== "");
    if (changed.length === 0) return;
    const changedSet = new Set(changed.map((f) => posix.normalize(f.replace(/\\/g, "/"))));
    const curTracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter((f) => f !== "");
    const rawCurRead = createTrackedReader(root);
    const curCache = new Map<string, string>();
    const curRead = (file: string): string => {
      const key = posix.normalize(file.replace(/\\/g, "/"));
      const cached = curCache.get(key);
      if (cached !== undefined) return cached;
      const text = rawCurRead(key);
      curCache.set(key, text);
      return text;
    };
    const { formal: curFormal, deps: curDeps } = collectFormalCiWithDeps(curRead, curTracked);
    const touchesDep = [...changedSet].some((f) => curDeps.has(f) || WORKFLOWS.test(f) || EXTRA_FORMAL_CI_RE.test(f));
    if (!touchesDep) return;
    const baseTracked = execFileSync("git", ["ls-tree", "-r", "--name-only", "-z", baseRef], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter((f) => f !== "");
    const baseHas = new Set(baseTracked);
    const baseSpecs = [...changedSet].filter((f) => baseHas.has(f)).map((f) => `${baseRef}:${f}`);
    const baseBatch = catFileBatch(root, baseSpecs);
    const baseRead = (file: string): string | undefined => {
      const key = posix.normalize(file.replace(/\\/g, "/"));
      if (!baseHas.has(key)) return undefined;
      if (changedSet.has(key)) return baseBatch.get(`${baseRef}:${key}`);
      return curRead(key);
    };
    const baseFormal = collectFormalCiFiles(baseRead, baseTracked, { skipMissing: true });
    const added = [...curFormal].filter((f) => TEST_SLEEPS_SOURCE.test(f) && !baseFormal.has(f)).sort();
    for (const f of added) console.log(f);
    return;
  }
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter((f) => f !== "");
  const issues = orphans(tracked, createTrackedReader(root), { lists: LISTS, picks: PICKS, without: WITHOUT });
  for (const i of issues) console.error(i);
  if (issues.length > 0) process.exit(1);
}
