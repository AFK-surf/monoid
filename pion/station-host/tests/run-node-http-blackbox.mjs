#!/usr/bin/env node
// Deterministic black-box HTTP/member-door runner against a compiled `stillfail-station-pion` binary.
// Resolves STILLFAIL_MB_STATION_BIN, STILLFAIL_MESH_NATIVE and STILLFAIL_RUNNER, runs the black-box
// HTTP suites under `pion/station-host/tests/e2e/blackbox-http-*.test.ts`, and prints a PASS/FAIL summary.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const e2eDir = join(here, "e2e");

function parseArgs(argv) {
  let bin = process.env.STILLFAIL_MB_STATION_BIN || "";
  let filter = "";
  let jsonOut = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--bin" && i + 1 < argv.length) bin = argv[++i];
    else if (a === "--filter" && i + 1 < argv.length) filter = argv[++i];
    else if (a === "--json") jsonOut = true;
    else if (a === "-h" || a === "--help") {
      console.log("Usage: node pion/station-host/tests/run-node-http-blackbox.mjs [--bin <path>] [--filter <substr>] [--json]");
      process.exit(0);
    }
  }
  return { bin, filter, jsonOut };
}

function resolveNativePath(part, file) {
  const platform = process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "win32" : "linux";
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const out = execFileSync(process.execPath, [join(repoRoot, "scripts/native.ts"), "path", part, `${platform}-${arch}`], {
    cwd: repoRoot,
    encoding: "utf8",
  }).trim();
  return join(out, file);
}

const { bin, filter, jsonOut } = parseArgs(process.argv.slice(2));
const stationBin = resolve(bin || join(repoRoot, "../stillfail-station-pion"));
if (!existsSync(stationBin)) {
  console.error(`stillfail-station-pion binary not found at ${stationBin} (pass --bin <path> or set STILLFAIL_MB_STATION_BIN)`);
  process.exit(2);
}

const meshNative = process.env.STILLFAIL_MESH_NATIVE || resolveNativePath("mesh", "mesh.node");
const runnerBin = process.env.STILLFAIL_RUNNER || resolveNativePath("runner", "stillfail-runner");
let pionReaderBin = process.env.STILLFAIL_PION_READER || "";
if (!pionReaderBin) {
  try {
    const candidate = resolveNativePath("pion-reader", process.platform === "win32" ? "stillfail-pion.exe" : "stillfail-pion");
    if (existsSync(candidate)) pionReaderBin = candidate;
  } catch {}
}

const suites = readdirSync(e2eDir)
  .filter((f) => f.startsWith("blackbox-http-") && f.endsWith(".test.ts"))
  .filter((f) => !filter || f.includes(filter))
  .sort()
  .map((f) => join(e2eDir, f));

if (suites.length === 0) {
  console.error("No blackbox-http-*.test.ts suites matched.");
  process.exit(2);
}

const results = [];
let anyFail = false;

for (const suite of suites) {
  const started = Date.now();
  const proc = spawnSync(
    process.execPath,
    ["--import", join(repoRoot, "station/test/setup-env.mjs"), "--test", "--test-reporter=tap", suite],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        STILLFAIL_MB_STATION_BIN: stationBin,
        STILLFAIL_MESH_NATIVE: meshNative,
        STILLFAIL_RUNNER: runnerBin,
        ...(pionReaderBin ? { STILLFAIL_PION_READER: pionReaderBin } : {}),
      },
      encoding: "utf8",
      timeout: 180_000,
    },
  );
  const elapsedMs = Date.now() - started;
  const tap = (proc.stdout || "") + (proc.stderr || "");
  const passed = [];
  const failed = [];
  for (const line of tap.split("\n")) {
    const okM = /^ok \d+ - (.+)$/.exec(line);
    if (okM && !line.includes("# SKIP")) passed.push(okM[1]);
    const notOkM = /^not ok \d+ - (.+)$/.exec(line);
    if (notOkM) failed.push(notOkM[1]);
  }
  const ok = proc.status === 0 && failed.length === 0;
  if (!ok) anyFail = true;
  results.push({
    suite: suite.slice(repoRoot.length + 1),
    ok,
    exitCode: proc.status,
    elapsedMs,
    passed,
    failed,
    output: ok ? "" : tap,
  });
}

if (jsonOut) {
  console.log(JSON.stringify({ binary: stationBin, ok: !anyFail, results }, null, 2));
} else {
  let totalPass = 0;
  let totalFail = 0;
  for (const r of results) {
    totalPass += r.passed.length;
    totalFail += r.failed.length;
    console.log(`${r.ok ? "PASS" : "FAIL"} ${r.suite} (${r.passed.length} pass, ${r.failed.length} fail, ${r.elapsedMs}ms)`);
    for (const f of r.failed) console.log(`  FAIL: ${f}`);
    if (!r.ok && r.output) {
      for (const line of r.output.split("\n").filter((l) => l.includes("error:") || l.includes("AssertionError") || l.includes("expected") || l.includes("actual")).slice(0, 20)) {
        console.log(`    ${line}`);
      }
    }
  }
  console.log(`\nSummary: ${totalPass} passed, ${totalFail} failed across ${results.length} suite(s).`);
}

process.exit(anyFail ? 1 : 0);
