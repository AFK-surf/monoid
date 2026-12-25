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

test("a restrictive host umask (077) is reset to 022 before tests create files", { skip: process.platform === "win32" ? "no POSIX umask" : false }, () => {
  const dir = mkdtempSync(join(tmpdir(), "setup-env-umask-"));
  const out = join(dir, "probe.txt");
  try {
    execFileSync("sh", ["-c", `umask 077 && exec "$1" --import "$2" -e 'require("node:fs").writeFileSync(process.argv[1], "ok")' "$3"`, "sh", process.execPath, setup, out], {
      stdio: "ignore",
    });
    assert.equal(statSync(out).mode & 0o777, 0o644, "file created under setup-env.mjs must not inherit host umask 077");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
