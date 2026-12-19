// scripts/git-history.sh against a stand-in git that fails or hangs as stalled libcurl/TLS fetches do:
// what it passes to git, how it bounds each attempt with with-timeout.sh, how it handles --tags and PLAN_RANGE,
// how often it retries, and the exit status it returns. No network, no long waits (retry delays of 0 s).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./git-history.sh", import.meta.url));

function setupFakeGit(t, fetchBody, { shallow = true, hasPlanBase = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "git-history-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const gitDir = join(dir, ".git");
  mkdirSync(gitDir);
  if (shallow) writeFileSync(join(gitDir, "shallow"), "0000000000000000000000000000000000000000\n");
  const log = join(dir, "calls");
  const count = join(dir, "count");
  const git = join(dir, "git");
  writeFileSync(count, "0");
  writeFileSync(git, `#!/bin/sh
if [ "$1" = "rev-parse" ] && [ "$2" = "--git-dir" ]; then
  printf '%s\\n' "${gitDir}"
  exit 0
fi
if [ "$1" = "cat-file" ] && [ "$2" = "-e" ]; then
  exit ${hasPlanBase ? 0 : 1}
fi
n=$(($(cat "${count}") + 1)); echo "$n" > "${count}"
printf '%s\\n' "$*" >> "${log}"
${fetchBody}
`);
  chmodSync(git, 0o755);
  return { dir, gitDir, git, log };
}

function readLines(path) {
  try { return readFileSync(path, "utf8").trim().split("\n").filter(Boolean); } catch { return []; }
}

function run(git, args = [], envExtra = {}) {
  const env = { ...process.env, GIT_BIN: git, GIT_HISTORY_RETRY_DELAYS: "0 0", ...envExtra };
  delete env.PLAN_RANGE;
  if ("PLAN_RANGE" in envExtra) env.PLAN_RANGE = envExtra.PLAN_RANGE;
  return spawnSync("bash", [script, ...args], { encoding: "utf8", env });
}

test("clean first try deepens shallow checkout once with low-speed bounds and no noise", (t) => {
  const f = setupFakeGit(t, `:`);
  const r = run(f.git, ["main"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, "");
  assert.deepEqual(readLines(f.log), [
    "-c http.lowSpeedLimit=1024 -c http.lowSpeedTime=20 fetch -q --unshallow --filter=blob:none --no-tags origin HEAD +refs/heads/main:refs/remotes/origin/main",
  ]);
});

test("first-try hang is killed by timeout (exit 124) and succeeds on retry", (t) => {
  const f = setupFakeGit(t, `if [ "$n" -le 1 ]; then
  sleep 10
fi`);
  const r = run(f.git, ["main"], { GIT_HISTORY_TIMEOUT_SEC: "1" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "");
  assert.equal(readLines(f.log).length, 2);
  assert.match(r.stderr, /git-history\.sh: git fetch failed \(exit 124\), attempt 1; retrying in 0s/);
});

test("--tags and missing PLAN_RANGE base run both bounded fetches and retry if PLAN_RANGE fetch hangs", (t) => {
  const f = setupFakeGit(t, `if [ "$n" -eq 2 ]; then
  sleep 10
fi`, { shallow: false, hasPlanBase: false });
  const r = run(f.git, ["--tags", "main"], {
    GIT_HISTORY_TIMEOUT_SEC: "1",
    PLAN_RANGE: "deadbeef1234..HEAD",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "");
  assert.deepEqual(readLines(f.log), [
    "-c http.lowSpeedLimit=1024 -c http.lowSpeedTime=20 fetch -q --filter=blob:none --tags origin HEAD +refs/heads/main:refs/remotes/origin/main",
    "-c http.lowSpeedLimit=1024 -c http.lowSpeedTime=20 fetch -q --no-tags --depth=1 origin deadbeef1234",
    "-c http.lowSpeedLimit=1024 -c http.lowSpeedTime=20 fetch -q --filter=blob:none --tags origin HEAD +refs/heads/main:refs/remotes/origin/main",
    "-c http.lowSpeedLimit=1024 -c http.lowSpeedTime=20 fetch -q --no-tags --depth=1 origin deadbeef1234",
  ]);
  assert.match(r.stderr, /git-history\.sh: git fetch failed \(exit 124\), attempt 1; retrying in 0s/);
});

test("three failed attempts return the last real exit status", (t) => {
  const f = setupFakeGit(t, `if [ "$n" -eq 1 ]; then exit 128; fi
if [ "$n" -eq 2 ]; then exit 124; fi
exit 42`, { shallow: false });
  const r = run(f.git, ["main"]);
  assert.equal(r.status, 42);
  assert.equal(readLines(f.log).length, 3);
  assert.match(r.stderr, /git-history\.sh: git fetch failed \(exit 42\) after 3 attempts/);
});
