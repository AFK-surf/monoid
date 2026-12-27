// scripts/pion-fetch-retry.sh against a stand-in pionc that fails or hangs as stalled git-remote-https fetches do:
// what it passes to pionc, how it bounds each attempt with timeout, how often it retries, and the exit status it
// returns. No network, no long waits (retry delays of 0 s).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./pion-fetch-retry.sh", import.meta.url));

function makeFakePionc(t, body) {
  const dir = mkdtempSync(join(tmpdir(), "pion-fetch-retry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "calls");
  const envLog = join(dir, "env");
  const count = join(dir, "count");
  const pionc = join(dir, "pionc");
  writeFileSync(count, "0");
  writeFileSync(pionc, `#!/bin/sh
n=$(($(cat "${count}") + 1)); echo "$n" > "${count}"
printf '%s\\n' "$*" >> "${log}"
printf 'LIMIT=%s TIME=%s\\n' "$GIT_HTTP_LOW_SPEED_LIMIT" "$GIT_HTTP_LOW_SPEED_TIME" >> "${envLog}"
${body}
`);
  chmodSync(pionc, 0o755);
  return { dir, pionc, log, envLog };
}

function readLines(path) {
  try { return readFileSync(path, "utf8").trim().split("\n").filter(Boolean); } catch { return []; }
}

function run(pionc, args, envExtra = {}) {
  const env = { ...process.env, PION_FETCH_RETRY_DELAYS: "0 0", ...envExtra };
  delete env.GIT_HTTP_LOW_SPEED_LIMIT;
  delete env.GIT_HTTP_LOW_SPEED_TIME;
  if ("GIT_HTTP_LOW_SPEED_LIMIT" in envExtra) env.GIT_HTTP_LOW_SPEED_LIMIT = envExtra.GIT_HTTP_LOW_SPEED_LIMIT;
  if ("GIT_HTTP_LOW_SPEED_TIME" in envExtra) env.GIT_HTTP_LOW_SPEED_TIME = envExtra.GIT_HTTP_LOW_SPEED_TIME;
  return spawnSync("bash", [script, ...(pionc === null ? [] : [pionc]), ...args], {
    encoding: "utf8",
    env,
  });
}

test("first-try network failure is retried with all arguments and default GIT_HTTP_LOW_SPEED_*", (t) => {
  const f = makeFakePionc(t, `
if [ "$n" -le 1 ]; then
  echo "error: RPC failed; curl 56 GnuTLS recv error (-110)" >&2
  exit 128
fi
echo "fetched ok"
`);
  const r = run(f.pionc, ["--locked", "pion/app"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "fetched ok");
  assert.deepEqual(readLines(f.log), ["fetch --locked pion/app", "fetch --locked pion/app"]);
  assert.deepEqual(readLines(f.envLog), ["LIMIT=1024 TIME=20", "LIMIT=1024 TIME=20"]);
  assert.match(r.stderr, /failed \(exit 128\), attempt 1; retrying in 0s/);
});

function makeTimeoutShim(dir) {
  const binDir = join(dir, "bin");
  const timeoutLog = join(dir, "timeout-calls");
  const shim = join(binDir, "timeout");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(shim, `#!/bin/sh
printf '%s\\n' "$*" >> "${timeoutLog}"
if [ "\${1:-}" = "-k" ]; then
  shift 3
fi
exec "$@"
`);
  chmodSync(shim, 0o755);
  return { binDir, timeoutLog };
}

test("first-try hang (exit 124) is retried with timeout flags and succeeds on retry", (t) => {
  const f = makeFakePionc(t, `
if [ "$n" -le 1 ]; then
  exit 124
fi
echo "recovered"
`);
  const shim = makeTimeoutShim(f.dir);
  const r = run(f.pionc, ["pion/app"], {
    PION_FETCH_TIMEOUT_SEC: "1",
    PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "recovered");
  assert.deepEqual(readLines(f.log), ["fetch pion/app", "fetch pion/app"]);
  assert.deepEqual(readLines(shim.timeoutLog), [
    `-k 5 1 ${f.pionc} fetch pion/app`,
    `-k 5 1 ${f.pionc} fetch pion/app`,
  ]);
  assert.match(r.stderr, /failed \(exit 124\), attempt 1; retrying in 0s/);
});

test("real timeout kills a hung fetch attempt", (t) => {
  if (spawnSync("sh", ["-c", "command -v timeout >/dev/null 2>&1"]).status !== 0) {
    t.skip("timeout command not installed on this host");
    return;
  }
  const f = makeFakePionc(t, `exec sleep 60`);
  const r = run(f.pionc, ["pion/app"], {
    PION_FETCH_TIMEOUT_SEC: "1",
    PION_FETCH_RETRY_DELAYS: " ",
  });
  assert.equal(r.status, 124, r.stderr);
  assert.match(r.stderr, /failed \(exit 124\) after 1 attempts/);
});

test("a clean first try runs pionc once and writes nothing to stderr", (t) => {
  const f = makeFakePionc(t, `echo "clean"`);
  const r = run(f.pionc, ["pion/ui"]);
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), "clean");
  assert.equal(r.stderr, "");
  assert.deepEqual(readLines(f.log), ["fetch pion/ui"]);
});

test("three failed attempts return the last real exit code", (t) => {
  const f = makeFakePionc(t, `
if [ "$n" -eq 1 ]; then exit 128; fi
if [ "$n" -eq 2 ]; then exit 124; fi
exit 42
`);
  const r = run(f.pionc, ["pion/fullstack"]);
  assert.equal(r.status, 42);
  assert.equal(readLines(f.log).length, 3);
  assert.match(r.stderr, /failed \(exit 42\) after 3 attempts/);
});

test("partial JSON from a timed-out attempt does not corrupt retry stdout or leak temp files", (t) => {
  const f = makeFakePionc(t, `
if [ "$n" -eq 1 ]; then
  printf '{"ok":true,"packages":[{'
  exit 124
fi
printf '{"ok":true,"packages":[{"name":"host","dir":"/clean"}]}\\n'
`);
  const tmp = join(f.dir, "tmp");
  mkdirSync(tmp);
  const r = run(f.pionc, ["--json", "pion/app"], { TMPDIR: tmp });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { ok: true, packages: [{ name: "host", dir: "/clean" }] });
  assert.deepEqual(readdirSync(tmp), []);
});

test("all-failed attempts emit only the final attempt stdout and clean up temp files", (t) => {
  const f = makeFakePionc(t, `
if [ "$n" -eq 1 ]; then
  printf '{"ok":true,"packages":[{'
  exit 124
fi
if [ "$n" -eq 2 ]; then
  printf 'truncated-second'
  exit 128
fi
printf '{"ok":false,"error":"final"}\\n'
exit 42
`);
  const tmp = join(f.dir, "tmp");
  mkdirSync(tmp);
  const r = run(f.pionc, ["--json", "pion/app"], { TMPDIR: tmp });
  assert.equal(r.status, 42);
  assert.deepEqual(JSON.parse(r.stdout), { ok: false, error: "final" });
  assert.deepEqual(readdirSync(tmp), []);
});

test("missing arguments, nonexistent binary, or --offline exit 2 without calling pionc", (t) => {
  const f = makeFakePionc(t, `echo "should not run"`);
  const missing = run(null, []);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /usage: pion-fetch-retry\.sh/);

  const noBin = run(join(f.dir, "does-not-exist"), ["pion/app"]);
  assert.equal(noBin.status, 2);
  assert.match(noBin.stderr, /executable not found/);

  for (const args of [["--locked", "--offline", "pion/app"], ["--offline", "pion/ui"]]) {
    const off = run(f.pionc, args);
    assert.equal(off.status, 2, args.join(" "));
    assert.match(off.stderr, /--offline/);
  }
  assert.deepEqual(readLines(f.log), []);
});
