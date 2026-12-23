// Standalone Linux check. Run with the pinned PIONC and MONOID_MESH_SHELL_DIR
// pointing at a baseline Rust cdylib for the Pion experiment.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../../..");
const fixture = join(import.meta.dirname, "mesh-transport-experiment");
const backend = process.env.STILLFAIL_MESH_BACKEND ?? "";
if (!["", "rust", "pion"].includes(backend)) {
  throw new Error("STILLFAIL_MESH_BACKEND must be empty, rust, or pion");
}
const congestion = process.env.MONOID_MESH_CONGESTION ?? "";
if (!["", "bbr", "cubic"].includes(congestion)) {
  throw new Error("MONOID_MESH_CONGESTION must be empty, bbr, or cubic");
}
const scratch = mkdtempSync(join(tmpdir(), "monoid-mesh-contract-"));

const env = {
  HOME: process.env.HOME,
  PATH: process.env.PATH,
  LANG: "C.UTF-8",
  TMPDIR: scratch,
  STILLFAIL_DATA: join(scratch, "decoy"),
};
for (const key of ["CARGO_TARGET_DIR", "CARGO_BUILD_JOBS", "PION_CACHE_DIR", "PION_QBE", "PION_RT_DIR"]) {
  if (process.env[key]) env[key] = process.env[key];
}

function run(command, args, extra = {}) {
  const child = spawnSync(command, args, {
    cwd: root,
    env: { ...env, ...extra },
    encoding: "utf8",
    timeout: 590_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (child.stderr) process.stderr.write(child.stderr);
  if (child.error || child.status !== 0) {
    if (child.stdout) process.stdout.write(child.stdout);
    throw child.error ?? new Error(`${command} exited with ${child.signal ?? child.status}`);
  }
  return child.stdout;
}

function sha(text) {
  return createHash("sha256").update(text).digest("hex");
}

function rustBaseline() {
  process.stdout.write(run(process.execPath, [
    "--test", "pion/client-core/test/shell-contract-parity.test.mjs",
  ]));
  process.stdout.write(run("cargo", [
    "test", "--locked", "--manifest-path", "client/Cargo.toml", "-p", "stillfail-shell",
    "--features", "station", "--test", "iroh_transport_contract", "--", "--test-threads=1",
  ]));
  console.log(JSON.stringify({ backend: "rust", binds: 0, connects: 0, accepts: 0, bytes: 0 }));
}

function pionExperiment() {
  const shellDir = process.env.MONOID_MESH_SHELL_DIR;
  assert(shellDir, "set MONOID_MESH_SHELL_DIR to the locked Rust shell build directory");
  const compiler = process.env.PIONC || "pionc";
  const binary = join(scratch, "mesh-transport-experiment");
  const libraryEnv = { LIBRARY_PATH: resolve(shellDir), LD_LIBRARY_PATH: resolve(shellDir) };
  process.stdout.write(run(compiler, ["build", "--locked", "--release", "-o", binary, fixture], libraryEnv));
  for (const pair of ["pion-pion", "pion-rust", "rust-pion"]) {
    const output = run(binary, [], {
      ...libraryEnv,
      MONOID_MESH_PAIR: pair,
      MONOID_MESH_CONGESTION: congestion,
      MONOID_MESH_RUST_DATA: join(scratch, pair),
    });
    const receipt = JSON.parse(output.trim());
    assert.equal(receipt.pair, pair);
    assert.equal(receipt.binds, pair === "pion-pion" ? 2 : 1);
    assert.equal(receipt.connects, pair === "rust-pion" ? 0 : 1);
    assert.equal(receipt.accepts, pair === "pion-rust" ? 0 : 1);
    assert(receipt.bytes > 0, "the Pion transport did not receive stream data");
    assert(receipt.datagrams > 0, "the Pion endpoint did not receive the one-byte datagram");
    assert.equal(receipt.request, sha("client payload\0first half"));
    assert.equal(receipt.reply, sha("server payload\0second half"));
    console.log(JSON.stringify(receipt));
  }
}

try {
  mkdirSync(env.STILLFAIL_DATA);
  if (backend === "pion") pionExperiment();
  else rustBaseline();
} finally {
  rmSync(scratch, { recursive: true });
}
