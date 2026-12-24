// Every test file has something that runs it: a test nobody runs shows green for a behavior nothing guards (four
// security behaviors of the station were found so). A test file (TEST: by its name) is run where a command names it, by
// its path or a pattern: a workflow's `run:`, a tracked shell script, a package.json script, or a LISTS file those
// read their tests from; or where a program that picks its files itself (PICKS) takes it. A trigger's `paths:`, a
// regular expression, a planner's table and a comment run nothing and do not count.
// A file nothing runs fails unless WITHOUT gives the reason it stands. An entry whose file is gone, or that something
// runs now, fails too, and so does a LISTS or PICKS entry no command names any more.
// A test under a name TEST does not take is not seen.
// It reads what commands say, not whether a workflow comes to the command: a part of a script no workflow asks for, or
// a job whose condition never holds, still counts as running its tests.
//   node scripts/orphan-tests.ts
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, dirname, join, normalize } from "node:path";

/// A test file by its name (vendor/ has its own upstream's).
export const TEST = /\.(?:test|spec)\.(?:[cm]?[jt]s|tsx|py)$|(?:^|\/)test_[^/]+\.py$|[-_]e2e\.(?:[cm]?[jt]s|py)$|(?:^|\/)contract\.py$/;
const COMMANDS = /^\.github\/.+\.ya?ml$|\.sh$|(?:^|\/)package\.json$/;

/// Files a runner reads its tests' paths from.
export const LISTS = ["pion/station-host/tests/ci-tap-suites.json", "scripts/pion-station-e2e-gate.mjs", "scripts/windows-checks.ts"];
/// Programs that take every file of a pattern (`says`: what of the pattern the program's own source must still have).
export const PICKS: readonly Pick[] = [
  { by: "cloud/test/run.ts", takes: "cloud/test/*.test.ts", says: ".test.ts" },
  { by: "pion/station-host/tests/run-node-http-blackbox.mjs", takes: "pion/station-host/tests/e2e/blackbox-http-*.test.ts", says: "blackbox-http-" },
];

const BY_HAND = "by hand, as its head says: ";
/// The test files nothing runs, each with why it stands. Rather have something run a test, or delete it, than add one.
const WITHOUT: Record<string, string> = {
  "pion/client-core/test/electron-data-dir.test.mjs": "needs macOS and pionc, which no job has beside the core's tests",
  "pion/client-core/test/sfreplay-core-traces.test.mjs": "needs pionc and the native core built with its shell; no job builds that driver for it",
  "pion/client-core/test/wasm-browser.test.mjs": "needs Chromium, esbuild and both wasm builds of the core in PION_CORE_WASM_DIR",
  "pion/client-core/test/wasm-worker-e2e.test.mjs": "needs Chromium, esbuild and both wasm builds of the core in PION_CORE_WASM_DIR",
  "pion/station-host/host_vault/tests/contract.py": "needs pionc on Linux; CI runs the same package's admin-cli contract alone",
  "pion/station-host/tests/e2e/mar-handover.test.ts": "needs the mar binary (STILLFAIL_MAR_BIN), which no Pion station job is given",
  "pion/station-host/tests/e2e/weixin-worker.test.ts": "fails: it expects a WeChat thread to keep a home workspace, which the host leaves null",
  "pion/station-host/tests/e2e/x11-screen-lifecycle.test.ts": "needs Xvfb, and fails: it expects older words of a refusal",
  "pion/station-host/tests/peer_multistation_e2e.mjs": "needs the built host and mesh addon; run by hand with STILLFAIL_MB_STATION_BIN",
  "pion/station-host/tests/r5-astra-regressions.test.mjs": "needs the built host; passes, and waits for a place in ci-tap-suites.json",
  "station/side/cursor-e2e.ts": BY_HAND + "a signed-in Cursor",
  "station/side/devin-e2e.ts": BY_HAND + "a signed-in Devin",
  "station/side/drive-e2e.ts": BY_HAND + "a person at a Mac to grant Documents",
  "station/side/lock-e2e.ts": BY_HAND + "a dev cloud and the iroh dev relay",
  "station/side/multi-workspace-e2e.ts": BY_HAND + "a dev cloud and the iroh dev relay",
  "station/side/peer-forward-e2e.ts": BY_HAND + "a dev cloud and the iroh dev relay",
  "station/side/permissions-e2e.ts": BY_HAND + "a Mac's GUI session and the Helper",
  "station/side/places-e2e.ts": BY_HAND + "a Mac's GUI session and the Helper",
  "station/side/screen-e2e.ts": BY_HAND + "a person at a Mac to grant the screen",
  "station/side/vault-e2e.ts": BY_HAND + "a dev cloud and the iroh dev relay",
  "test/e2e-local-cleanup.test.mjs": "macOS alone (it skips elsewhere), and no Mac job runs the root's tests",
  "web/test/connect.test.mjs": BY_HAND + "Chromium at CHROMIUM_PATH",
};

export type Pick = { by: string; takes: string; says: string };
export type Rules = { lists: readonly string[]; picks: readonly Pick[]; without: Readonly<Record<string, string>> };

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

const withoutComments = (text: string, mark: "#" | "//") =>
  text.split("\n").map((l) => l.replace(mark === "#" ? /(^|\s)#.*$/ : /(^|\s)\/\/.*$/, "$1")).join("\n");

/// The commands `file` holds, comments left out.
function textsOf(file: string, text: string): string[] {
  if (file.endsWith(".json")) {
    const json = JSON.parse(text) as { scripts?: Record<string, string> };
    return basename(file) === "package.json" ? Object.values(json.scripts ?? {}) : [text];
  }
  if (/\.ya?ml$/.test(file)) return runsOf(text).map((t) => withoutComments(t, "#"));
  return [withoutComments(text, file.endsWith(".sh") ? "#" : "//")];
}

/// What is wrong, a line each: tests nothing runs, and rules gone stale.
export function orphans(tracked: readonly string[], read: (file: string) => string, rules: Rules): string[] {
  const tests = tracked.filter((f) => TEST.test(f) && !f.startsWith("vendor/"));
  const known = new Set(tests);
  const has = new Set(tracked);
  const run = new Set<string>();
  const issues: string[] = [];
  const take = (pattern: string) => {
    if (!/[*{]/.test(pattern)) {
      if (known.has(pattern)) run.add(pattern);
      return;
    }
    const re = patternOf(pattern);
    for (const t of tests) if (re.test(t)) run.add(t);
  };
  const commands = tracked.filter((f) => COMMANDS.test(f) && !f.startsWith("vendor/"));
  const said = new Map(commands.map((f) => [f, read(f)]));
  const named = (file: string) => {
    const name = `${basename(dirname(file))}/${basename(file)}`;
    for (const text of said.values()) if (text.includes(name)) return true;
    return false;
  };
  for (const file of rules.lists) {
    if (!has.has(file)) issues.push(`${file}: a LISTS entry with no such file: take it out`);
    else if (!named(file.replace(/\.json$/, ".mjs"))) issues.push(`${file}: a LISTS entry no command reads: take it out, or run it`);
    else said.set(file, read(file));
  }
  for (const { by, takes, says } of rules.picks) {
    if (!has.has(by)) issues.push(`${by}: a PICKS entry with no such file: take it out`);
    else if (!named(by)) issues.push(`${by}: a PICKS entry no command runs: take it out, or run it`);
    else if (!read(by).includes(says)) issues.push(`${by}: no longer says ${JSON.stringify(says)}: correct what PICKS has it take`);
    else take(takes);
  }
  for (const [file, text] of said) {
    // (a path is read from the root, the file's own directory and each directory its commands go to)
    const places = [...text.matchAll(/working-directory:\s*['"]?([\w./-]+)/g)].map((m) => m[1]!);
    for (const command of textsOf(file, text)) {
      // (`$PWD/a/b.test.ts` is read as `/a/b.test.ts`, from each of the places)
      const t = command.replace(/\$(?:\w+|\{\w+\})/g, "");
      const to = [...t.matchAll(/(?:\bcd|--dir|\s-C)\s+["']?([\w./-]+)/g)].flatMap((m) => [m[1]!, join(dirname(file), m[1]!)]);
      const bases = new Set([".", dirname(file), ...places, ...to]);
      const paths = [...t.matchAll(/(?:[\w@.*/-]|\{[\w,.*-]+\})+\.(?:[cm]?[jt]s|tsx|py)\b/g)].map((m) => m[0]);
      for (const m of t.matchAll(/unittest discover -s (\S+) -p ['"]([^'"]+)['"]/g)) paths.push(`${m[1]}/${m[2]}`);
      for (const p of new Set(paths)) for (const b of bases) take(normalize(join(b, p)));
    }
  }
  for (const [file, why] of Object.entries(rules.without)) {
    if (why.trim() === "") issues.push(`${file}: in WITHOUT with no reason`);
    if (!known.has(file)) issues.push(`${file}: in WITHOUT, and no such test file: take it out`);
    else if (run.has(file)) issues.push(`${file}: in WITHOUT, and something runs it now: take it out`);
  }
  for (const t of tests) {
    if (!run.has(t) && !Object.hasOwn(rules.without, t)) issues.push(`${t}: no workflow or script runs this test: have one run it, or delete it (scripts/orphan-tests.ts says what counts)`);
  }
  return issues;
}

if (import.meta.main) main();

function main() {
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter((f) => f !== "");
  const issues = orphans(tracked, (f) => readFileSync(join(root, f), "utf8"), { lists: LISTS, picks: PICKS, without: WITHOUT });
  for (const i of issues) console.error(i);
  if (issues.length > 0) process.exit(1);
}
