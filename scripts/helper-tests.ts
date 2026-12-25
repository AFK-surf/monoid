// still.fail Helper's own Swift tests (station/native/helper), on a Mac: one at a time, each with a limit of its own, so
// a test that stands still is named with where it stands, not cut with the whole job.
//
// One at a time: they wait on threads (a pipe read to its end, a semaphore). Side by side they hold every thread Swift
// has for tasks (one a core: three on GitHub's Macs), and what they wait for gets none.
//
// Which test is under way is read from Swift Testing's events, written as they come: what `swift test` prints comes only
// at its end where nobody looks on (a pipe).
// Usage: node scripts/helper-tests.ts
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** For one test. The longest takes 13 to 22 s on GitHub's Macs. */
const LIMIT_S = 60;
/** With no test under way: before the first, between two, after the last. */
const IDLE_S = 60;
const helper = fileURLToPath(new URL("../station/native/helper", import.meta.url));

/** What is told of the tests, a line of events at a time. */
export class Told {
  /** The test under way, and since when (ms). */
  open: { name: string; since: number } | undefined;
  /** When something was last told. */
  last: number;
  readonly ended: { name: string; seconds: number }[] = [];
  readonly #tests = new Set<string>();

  constructor(now: number) {
    this.last = now;
  }

  line(line: string) {
    const { kind, payload } = JSON.parse(line) as { kind: string; payload: { kind: string; id?: string; testID?: string; instant?: { since1970: number } } };
    // (a suite begins and ends around its tests: no test)
    if (kind === "test" && payload.kind === "function") this.#tests.add(payload.id!);
    if (kind !== "event" || !payload.instant) return;
    const at = payload.instant.since1970 * 1000;
    this.last = at;
    if (!payload.testID || !this.#tests.has(payload.testID)) return;
    // <target>.[<suite>/]<name>/<file>:<line>:<column>
    const name = payload.testID.replace(/^[^.]*\./, "").replace(/\/[^/]*$/, "");
    if (payload.kind === "testStarted") this.open = { name, since: at };
    if (payload.kind === "testEnded" && this.open) {
      this.ended.push({ name, seconds: (at - this.open.since) / 1000 });
      this.open = undefined;
    }
  }

  /** What has stood still too long at `now`, in words; undefined while nothing has. */
  stuck(now: number): string | undefined {
    if (this.open) return now - this.open.since > LIMIT_S * 1000 ? `${this.open.name} has run for ${LIMIT_S} s` : undefined;
    return now - this.last > IDLE_S * 1000 ? `No test has begun for ${IDLE_S} s` : undefined;
  }
}

/** `root` and every process below it, the lowest first. */
function below(root: number): { pid: number; command: string }[] {
  const rows = execFileSync("ps", ["-axo", "pid=,ppid=,comm="], { encoding: "utf8" }).split("\n").map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter((m) => m !== null);
  const found = [{ pid: root, command: "" }];
  for (const at of found) for (const m of rows) if (Number(m[2]) === at.pid) found.push({ pid: Number(m[1]), command: m[3]! });
  return found.reverse();
}

/** The calls of ours that `pid`'s threads stand in. */
function stands(pid: number): string {
  let said = "";
  for (const how of [["sample"], ["sudo", "-n", "sample"]]) if (!said) said = spawnSync(how[0]!, [...how.slice(1), String(pid), "1", "-mayDie"], { encoding: "utf8" }).stdout ?? "";
  return said.split("\n").filter((l) => /Thread_|\.swift:\d/.test(l)).slice(0, 80).join("\n");
}

function main() {
  const flags = ["--disable-index-store"];
  const from = Date.now();
  if (spawnSync("swift", ["build", "--build-tests", ...flags], { cwd: helper, stdio: "inherit" }).status !== 0) process.exit(1);
  const built = Date.now();
  const dir = mkdtempSync(join(tmpdir(), "helper-tests-"));
  const events = join(dir, "events.jsonl");
  const file = openSync(events, "a+");
  const tests = spawn("swift", ["test", "--skip-build", "--no-parallel", ...flags, "--event-stream-output-path", events, "--event-stream-version", "0"], { cwd: helper, stdio: "inherit" });
  const told = new Told(built);
  const bytes = Buffer.alloc(1 << 20);
  let at = 0, rest = "", stuck: string | undefined;
  const read = () => {
    for (let n; (n = readSync(file, bytes, 0, bytes.length, at)) > 0; ) {
      at += n;
      const lines = (rest + bytes.toString("latin1", 0, n)).split("\n");
      rest = lines.pop()!;
      for (const line of lines) if (line) told.line(line);
    }
  };
  const looks = setInterval(() => {
    read();
    if (stuck || !(stuck = told.stuck(Date.now()))) return;
    console.log(`\n✘ ${stuck}: ended here. Where it stands:`);
    const all = below(tests.pid!);
    const runner = all.find((p) => /swiftpm-testing-helper|xctest/.test(p.command));
    if (runner) console.log(stands(runner.pid));
    for (const p of all) if (p.pid > 1) try { process.kill(p.pid, "SIGKILL"); } catch {}
  }, 250);
  tests.on("close", (code) => {
    clearInterval(looks);
    read();
    closeSync(file);
    rmSync(dir, { recursive: true });
    const s = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
    const slowest = told.ended.sort((a, b) => b.seconds - a.seconds).slice(0, 3).map((e) => `${e.name} ${e.seconds.toFixed(1)}`).join(", ");
    console.log(told.ended.length ? `Helper tests: ${told.ended.length} ended in ${s(Date.now() - built)}, built in ${s(built - from)}; slowest ${slowest}` : "✘ No test ran.");
    process.exit(code === 0 && !stuck && told.ended.length ? 0 : 1);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
