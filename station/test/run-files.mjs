// Node's --test CLI sorts positional files; run() keeps the slice's longest-first order.
import { run } from "node:test";
import { spec } from "node:test/reporters";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

function makeTestTmp() {
  if (process.env.STILLFAIL_TEST_TMP_BASE) return mkdtempSync(join(process.env.STILLFAIL_TEST_TMP_BASE, "sft-"));
  if (process.platform === "win32") return mkdtempSync(join(tmpdir(), "sft-"));
  // On Linux, prefer /dev/shm (tmpfs) when >= 1.5 GiB is free and executable to avoid ext4 fsync stalls in SQLite/git tests.
  if (process.platform === "linux") {
    try {
      const st = statfsSync("/dev/shm");
      if (Number(st.bavail) * Number(st.bsize) >= 1.5 * 1024 ** 3) {
        const dir = mkdtempSync("/dev/shm/sft-");
        const probe = join(dir, "exec-probe");
        try {
          writeFileSync(probe, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
          const r = spawnSync(probe, [], { stdio: "ignore" });
          rmSync(probe, { force: true });
          if (!r.error && r.status === 0) return dir;
        } catch {}
        rmSync(dir, { recursive: true, force: true });
      }
    } catch {}
  }
  return mkdtempSync("/tmp/sft-");
}

for (const key of ["SSL_CERT_FILE", "SSL_CERT_DIR", "CODEX_CA_CERTIFICATE"]) delete process.env[key];
if (!process.env.STILLFAIL_TEST_TMP) {
  const own = makeTestTmp();
  process.env.STILLFAIL_TEST_TMP = own;
  process.env.TMPDIR = process.env.TMP = process.env.TEMP = own;
  process.on("exit", () => rmSync(own, { recursive: true, force: true, maxRetries: 3 }));
}

// Node's compile cache for the run, beside the scratch (tmpfs) and gone with it: each file's process strips and compiles
// only what no process before it did (the store, the hub, setup-env: most of a short file's start), where each began
// from the source before. A module changed during the run is compiled again (Node keys it by its text).
if (!process.env.NODE_COMPILE_CACHE) {
  const cache = makeTestTmp();
  process.env.NODE_COMPILE_CACHE = cache;
  process.on("exit", () => rmSync(cache, { recursive: true, force: true, maxRetries: 3 }));
}

const concurrency = process.env.STILLFAIL_NODE_TEST_JOBS
  ? Number(process.env.STILLFAIL_NODE_TEST_JOBS)
  : true;
const stream = run({ files: process.argv.slice(2), concurrency, timeout: 600000, execArgv: ["--import", "./test/setup-env.mjs"] });
// Each file's seconds (its top-level tests' durations summed), as client/core-ts/test/run-files.mjs counts them: in CI
// (scripts/check.sh keeps a passed step's `[timing]` lines) the slice's long files, and those scripts/station-slice.sh
// deals at a weight off by more than twice what they took (or at its default 2 for one of 5 s or more), so the table
// is seen going stale on every run rather than found out when a slice runs out of time. It only reports.
const fileMs = new Map();
const record = (event) => {
  // A helper can register tests for several files. Node reports the call site in file and the file we ran in entryFile.
  const entry = event.entryFile ?? event.file;
  if (event.nesting !== 0 || typeof entry !== "string") return;
  const ms = event.details?.duration_ms;
  if (typeof ms !== "number" || !Number.isFinite(ms)) return;
  const rel = relative(process.cwd(), entry).replaceAll("\\", "/");
  fileMs.set(rel, (fileMs.get(rel) ?? 0) + ms);
};
stream.on("test:pass", record);
stream.on("test:fail", (event) => { record(event); process.exitCode = 1; });
stream.on("error", (error) => { console.error(error); process.exitCode = 1; });
const out = stream.compose(spec);
out.on("end", () => {
  if (process.env.GITHUB_ACTIONS !== "true" && process.env.STILLFAIL_TEST_TIMING !== "1") return;
  const listed = new Map();
  let coreWeighted = new Set();
  try {
    const table = readFileSync("../scripts/station-slice.sh", "utf8");
    for (const m of table.matchAll(/(test\/[\w.-]+):(\d+)/g)) listed.set(m[1], Number(m[2]));
    coreWeighted = new Set((table.match(/^core_weighted="([^"]*)"/m)?.[1] ?? "").split(/\s+/).filter(Boolean));
  } catch {}
  const rows = [...fileMs].map(([f, ms]) => [f, ms / 1000]).sort((a, b) => b[1] - a[1]);
  const slice = process.env.STATION_SLICE || process.env.STILLFAIL_STATION_SHARD || "all";
  const sum = Math.round(rows.reduce((a, [, s]) => a + s, 0));
  const long = rows.filter(([, s]) => s >= 5);
  process.stdout.write(`[timing] station ${slice}: ${rows.length} files, sum=${sum}s, >=5s (${long.length}):\n`);
  for (let i = 0; i < long.length; i += 8) {
    process.stdout.write(`[timing]   ${long.slice(i, i + 8).map(([f, s]) => `${f}:${Math.round(s)}`).join(" ")}\n`);
  }
  // Off both ways: a listed file that took more than twice or less than half its weight, whatever it took; an unlisted
  // one (dealt at 2) that took 5 s or more. The model files dealt at core-seconds are left out (their wall is not that).
  const stale = rows.filter(([f, s]) => {
    if (coreWeighted.has(f)) return false;
    const w = listed.get(f);
    return w === undefined ? s >= 5 : s > 2 * w || s < w / 2;
  });
  if (stale.length) {
    process.stdout.write(`[timing] station-slice.sh off by more than 2x (took / dealt at): ${stale.map(([f, s]) => `${f}:${Math.round(s)}/${listed.get(f) ?? 2}`).join(" ")}\n`);
  }
});
out.pipe(process.stdout);
