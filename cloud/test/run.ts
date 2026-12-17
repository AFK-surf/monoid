// `pnpm test`: the cloud's tests, with the Workers bundled once for all of them (test/bundles.ts) rather than by
// each file's process. Arguments go to `node --test`; any not starting with "-" are the files to run instead of all.
// The tests stay on tsx: the sources import each other without extensions (some 250 imports), which Node's own
// TypeScript does not resolve. This file and test/bundles.ts import none, so Node runs them itself.
import { spawn } from "node:child_process";
import { accessSync, constants, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "node:test";
import { spec } from "node:test/reporters";
import { BUNDLES_ENV, writeBundles } from "./bundles.ts";

// Files taking at least 15 s with six at a time on four Linux x64 vCPUs (2026-12-17, 87 files).
// Start them first so a late start does not leave the other workers idle.
const SLOW_FIRST = [
  "test/install-move.test.ts",
  "test/org-oracle.test.ts",
  "test/feedback.test.ts",
  "test/install-rollback.test.ts",
  "test/workspaces.test.ts",
  "test/push.test.ts",
  "test/lifecycle.test.ts",
  "test/lock-coordination.test.ts",
  "test/admin-scale.test.ts",
  "test/telemetry.test.ts",
  "test/relay-rollup.test.ts",
  "test/memberships.test.ts",
  "test/admin-scale-last-seen.test.ts",
  "test/admin.test.ts",
  "test/sockets.test.ts",
  "test/revoked-events.test.ts",
  "test/events.test.ts",
  "test/org-security.test.ts",
  "test/rigs.test.ts",
  "test/install.test.ts",
  "test/afk-login.test.ts",
  "test/added-mail.test.ts",
  "test/relay.test.ts",
  "test/admin-hardening.test.ts",
  "test/hub-load.test.ts",
  "test/provision-keys.test.ts",
  "test/email-login.test.ts",
  "test/key-revocation.test.ts",
];

const args = process.argv.slice(2);
const flags = args.filter((a) => a.startsWith("-"));
const named = args.filter((a) => !a.startsWith("-"));
// Each file by name, never a glob: a process naming one test file is taken for that file's by scripts/check.sh
// (`open_tests`), which signals it to say what hung.
const files = (() => {
  if (named.length > 0) return named;
  const all = new Set(readdirSync("test").filter((f) => f.endsWith(".test.ts")).sort().map((f) => `test/${f}`));
  const ordered: string[] = [];
  for (const f of SLOW_FIRST) if (all.delete(f)) ordered.push(f);
  for (const f of all) ordered.push(f);
  return ordered;
})();

// Each harness's Miniflare keeps its Durable Objects' SQLite in a directory of its own under the temporary directory,
// and SQLite syncs every write it commits: on a Linux disk (CI's, a btrfs one) that was half of a test's time
// (revoked-events.test.ts: 25 s, 12 s on tmpfs). On Linux the run's temporary directory is in memory, where a sync
// costs nothing; what is written and read is the same. (A Mac's sync does not wait for the disk.)
const memory = (() => {
  if (process.platform !== "linux") return null;
  try {
    accessSync("/dev/shm", constants.W_OK);
    return "/dev/shm";
  } catch {
    return null;
  }
})();
const dir = mkdtempSync(join(memory ?? tmpdir(), "stillfail-cloud-tests-"));
const bundles = join(dir, "bundles"), temporary = join(dir, "tmp");
let code = 1;
try {
  mkdirSync(bundles);
  mkdirSync(temporary);
  await writeBundles(bundles);
  if (flags.length === 0) {
    // Node's --test CLI sorts positional files alphabetically; run() preserves our longest-first order.
    process.env[BUNDLES_ENV] = bundles;
    if (memory) process.env.TMPDIR = temporary;
    const parsedJobs = Number(process.env.STILLFAIL_NODE_TEST_JOBS);
    const concurrency = Number.isInteger(parsedJobs) && parsedJobs > 0 ? parsedJobs : true;
    const controller = new AbortController();
    const active = new Map<string, number>();
    let completed = 0;
    let signalled = false;
    const onSignal = () => {
      if (signalled) return;
      signalled = true;
      const now = performance.now();
      const running = Array.from(active, ([file, start]) => `${file} ${((now - start) / 1000).toFixed(1)}s`);
      console.error(`Cloud tests: ${completed}/${files.length} files complete, running: ${running.join(", ") || "none"}`);
      controller.abort();
    };
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, onSignal);
    let failed = false;
    try {
      const stream = run({
        files,
        concurrency,
        timeout: 60000,
        execArgv: ["--import", "tsx"],
        signal: controller.signal,
      });
      // File wrappers carry the path as their name. start/pass wait for earlier files to report.
      const paths = new Set(files);
      stream.on("test:dequeue", ({ name }) => {
        if (paths.has(name)) active.set(name, performance.now());
      });
      stream.on("test:complete", ({ name }) => {
        if (active.delete(name)) completed++;
      });
      stream.on("test:fail", () => { failed = true; });
      stream.on("error", (error) => {
        if (!signalled) console.error(error);
        failed = true;
      });
      const out = stream.compose(spec);
      out.pipe(process.stdout);
      await new Promise<void>((resolve) => {
        out.on("end", resolve);
        out.on("close", resolve);
        out.on("error", () => { failed = true; resolve(); });
      });
    } finally {
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.off(signal, onSignal);
    }
    code = signalled ? 128 : failed ? 1 : 0;
  } else {
    const child = spawn(process.execPath, ["--import", "tsx", "--test", "--test-timeout=60000", ...flags, ...files], {
      stdio: "inherit",
      env: { ...process.env, [BUNDLES_ENV]: bundles, ...(memory ? { TMPDIR: temporary } : {}) },
    });
    // ^C and a runner's stop reach the tests too (one process group); this waits for them to end before cleaning up.
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
    code = await new Promise<number>((resolve) => child.on("exit", (exit, signal) => resolve(exit ?? (signal ? 128 : 1))));
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.exitCode = code;
