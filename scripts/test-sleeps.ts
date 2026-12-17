// Tests wait on nothing real (the root AGENTS.md, Checks and compatibility: "Never add sleeps, retries, or longer
// deadlines"): they run on test clocks and simulated networks. What waits on the wall's time in the tests now is
// counted file by file and held in scripts/test-sleeps.allow.json, whose counts only fall: a file waiting more, or a
// file not in the list waiting at all, fails; one waiting less fails too until the list says so (`--write`, which only
// lowers and drops). A call counted: setTimeout(, setInterval(, sleep( (Rust's thread::sleep, tokio's time::sleep and
// Pion's sleep_ms among them), usleep(, nanosleep(, waitFor(, until(. A line that only advances a test clock (a sleep on
// a paused tokio runtime) says so with `test-clock:`; Effect.sleep is the Effect clock's and not counted. The tests
// `scripts/side.sh` runs (not the same every run, by design) are not counted. The tests of the wait and timer gates
// hold such calls as strings to check them: there a string's calls are fixtures (`FIXTURES`), the rest counted.
//   node scripts/test-sleeps.ts            (prints each file off its count, and fails then)
//   node scripts/test-sleeps.ts --write    (lowers the list to what the files hold; never raises or adds)
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const SCOPE = /^(station\/test\/|test\/|e2e\/|pion\/(.+\/)?tests\/|client\/shell\/src\/tests\.rs$)/;
const SOURCE = /\.(ts|mts|cts|js|mjs|cjs|rs|pion|c)$/;
export const WAIT = /\b(setTimeout|setInterval|usleep|nanosleep|waitFor|until)\(|(?<![.\w$])(?:[\w:]*::)?sleep(?:_ms|_us)?\(/g;

/// The gates' own tests, whose strings are the calls they check.
export const FIXTURES = new Set(["test/test-sleeps.test.ts", "test/timers.test.ts"]);
const STRING = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g;

/// How many real waits a source holds: calls counted outside line comments (and strings, where they are fixtures), a
/// line saying `test-clock:` aside.
export function waits(text: string, fixtures = false): number {
  let n = 0;
  for (const raw of text.split("\n")) {
    if (raw.includes("test-clock:")) continue;
    const line = (fixtures ? raw.replace(STRING, '""') : raw).replace(/^\s*(\/\/|\*|#).*$/, "").replace(/\s\/\/.*$/, "");
    n += line.match(WAIT)?.length ?? 0;
  }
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

/// The files whose count is not what the list holds, and the list as it would be lowered.
export function judge(counts: ReadonlyMap<string, number>, allow: Readonly<Record<string, number>>): { off: Off[]; lowered: Record<string, number> } {
  const off: Off[] = [];
  const lowered: Record<string, number> = {};
  const files = new Set([...counts.keys(), ...Object.keys(allow)]);
  for (const file of [...files].sort()) {
    const now = counts.get(file) ?? 0;
    const allowed = allow[file];
    if (now !== (allowed ?? 0)) off.push({ file, now, allowed });
    const kept = Math.min(now, allowed ?? 0);
    if (kept > 0) lowered[file] = kept;
  }
  return { off, lowered };
}

if (import.meta.main) {
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter((f) => f !== "");
  const side = sideFiles(readFileSync(join(root, "scripts/side.sh"), "utf8"), tracked);
  const counts = new Map<string, number>();
  for (const f of tracked) {
    if (!SCOPE.test(f) || !SOURCE.test(f) || side.has(f)) continue;
    const n = waits(readFileSync(join(root, f), "utf8"), FIXTURES.has(f));
    if (n > 0) counts.set(f, n);
  }
  const listFile = join(root, "scripts/test-sleeps.allow.json");
  const allow = JSON.parse(readFileSync(listFile, "utf8")) as Record<string, number>;
  const { off, lowered } = judge(counts, allow);
  if (process.argv.includes("--write")) {
    writeFileSync(listFile, `${JSON.stringify(lowered, null, 2)}\n`);
    const raised = off.filter((o) => o.now > (o.allowed ?? 0));
    for (const o of raised) console.log(`${o.file}: ${o.now} real waits, ${o.allowed ?? "none"} allowed: not raised`);
    process.exit(raised.length > 0 ? 1 : 0);
  }
  for (const o of off) {
    if (o.now > (o.allowed ?? 0)) console.log(`${o.file}: ${o.now} real waits in the tests, ${o.allowed ?? "none"} allowed: wait on a test clock or an event (the root AGENTS.md), never the wall`);
    else console.log(`${o.file}: ${o.now} real waits, ${o.allowed} listed: lower the list (node scripts/test-sleeps.ts --write)`);
  }
  process.exit(off.length > 0 ? 1 : 0);
}
