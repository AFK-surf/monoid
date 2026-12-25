// station/test/setup-env.mjs: what the machine running the tests sets for its own station (a Monoid Machine's
// STILLFAIL_MESH_DSCP, its site instructions, its data directory) reaches no test.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const setup = fileURLToPath(new URL("./setup-env.mjs", import.meta.url));

test("a host station's own variables are gone before any test reads them", () => {
  const host = {
    STILLFAIL_MESH_DSCP: "43",
    STILLFAIL_SITE_INSTRUCTIONS: "/run/monoid/instructions.md",
    STILLFAIL_SITE_SKILLS: "/run/monoid/skills",
    STILLFAIL_DATA: "/data/station",
    STILLFAIL_MESH_FRONT: "/data/station/run/front.sock",
  };
  // (what the process saw, written to a file: its stdout is the test runner's too)
  const dir = mkdtempSync(join(tmpdir(), "setup-env-host-"));
  const out = join(dir, "seen.json");
  let seen: Record<string, string | null>;
  try {
    const keys = JSON.stringify(Object.keys(host));
    execFileSync(process.execPath, ["--import", setup, "-e", `require("node:fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify(Object.fromEntries(${keys}.map((k) => [k, process.env[k] ?? null]))))`], {
      env: { ...process.env, ...host },
      stdio: "ignore",
    });
    seen = JSON.parse(readFileSync(out, "utf8")) as Record<string, string | null>;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const key of Object.keys(host)) assert.equal(seen[key], null, `${key} reached the test`);
});

test("a restrictive host umask (077) is reset to 022 before tests create files and worker threads still start", { skip: process.platform === "win32" ? "no POSIX umask" : false }, () => {
  const dir = mkdtempSync(join(tmpdir(), "setup-env-umask-"));
  const out = join(dir, "probe.txt");
  const workerOut = join(dir, "worker-probe.txt");
  try {
    const script = [
      `const fs = require("node:fs");`,
      `const { Worker } = require("node:worker_threads");`,
      `fs.writeFileSync(process.argv[1], "ok");`,
      `const w = new Worker('require("node:fs").writeFileSync(require("node:worker_threads").workerData, "ok")', { eval: true, workerData: process.argv[2] });`,
      `w.on("error", (e) => { console.error(e); process.exit(1); });`,
      `w.on("exit", (code) => { if (code !== 0) process.exit(code); });`,
    ].join(" ");
    execFileSync("sh", ["-c", `umask 077 && exec "$1" --import "$2" -e "$3" "$4" "$5"`, "sh", process.execPath, setup, script, out, workerOut], {
      stdio: "inherit",
    });
    assert.equal(statSync(out).mode & 0o777, 0o644, "file created under setup-env.mjs must not inherit host umask 077");
    assert.equal(statSync(workerOut).mode & 0o777, 0o644, "worker thread under setup-env.mjs must start cleanly and share umask 022");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
