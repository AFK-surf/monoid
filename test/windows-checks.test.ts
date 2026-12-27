import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { test, type TestContext } from "node:test";
import { checks, runChecks } from "../scripts/windows-checks.ts";

const unix = { skip: process.platform === "win32" };
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "windows checks "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const logs: string[] = [];
  const run = (jobs: [string, string][], timeout = 10000) =>
    runChecks("bash", root, jobs, timeout, (line: string) => logs.push(line));
  return { root, logs, run };
}

test("four checks rendezvous with private directories and drain the queue", unix, async t => {
  const { root, logs, run } = fixture(t);
  for (const name of ["a", "b", "c"]) execFileSync("mkfifo", [join(root, name)]);
  const verify = 'test "$TMP" = "$TEMP" && test "$TMP" = "$RUNNER_TEMP" && test "$TMPDIR" = "$TMP" || exit 9; echo "$TMP"; ';
  assert.equal(await run([
    ["one", verify + 'read -r x < "$TMP/../a"'],
    ["two", verify + 'read -r x < "$TMP/../b"'],
    ["three", verify + 'read -r x < "$TMP/../c"'],
    ["four", verify + 'for f in a b c; do echo ok > "$TMP/../$f"; done'],
    ["five", verify + "true"],
  ]), 0, logs.join("\n"));
  assert.equal(new Set(logs.slice(0, -1).map(s => s.split("\n")[1])).size, 5);
});

test("one failure or signal fails the run, preserving both streams and sibling logs", unix, async t => {
  const { logs, run } = fixture(t);
  for (const [script, status] of [["exit 37", "exit 37"], ['kill -TERM "$$"', "SIGTERM"]] as const) {
    logs.length = 0;
    assert.equal(await run([["broken", "echo before; echo diagnostic >&2; " + script], ["peer", "echo done"]]), 1);
    assert.ok(logs.some(s => s.includes(status) && s.includes("before\ndiagnostic")));
    assert.ok(logs.some(s => s.includes("done")));
  }
});

test("a timed out child has ended before the worker returns", unix, async t => {
  const { root, logs, run } = fixture(t);
  execFileSync("mkfifo", [join(root, "blocked")]);
  assert.equal(await run([["blocked", 'echo $$; read -r x < "$TMP/../blocked"']], 1000), 1);
  assert.match(logs[0]!, /timed out/);
  const pid = Number(logs[0]!.split("\n")[1]);
  assert.ok(pid > 0);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("each native download, compiler and executable must succeed", unix, async t => {
  const { logs, run } = fixture(t);
  const native = checks.filter(([, script]) => script.startsWith("cc=gcc"));
  assert.equal(native.length, 9);
  for (const [name, script] of native) {
    for (const fail of ["none", "compile", "run", ...(name === "Agent tree" ? ["pion_ioerr.h", "proc_win.c"] : [])]) {
      logs.length = 0;
      const mock = `fail=${fail}
curl() { echo "$5"; [[ "$5" != */"$fail" ]]; }
gcc() {
  if [[ "$fail" = compile ]]; then echo compile >&2; return 5; fi
  while [[ "$1" != -o ]]; do shift; done
  printf '#!/bin/sh\\necho run\\ntest %s != run\\n' "$fail" > "$2"
  chmod +x "$2"
}`;
      assert.equal(await run([[name, mock + "\n" + script]]), fail === "none" ? 0 : 1, logs.join("\n"));
      if (name === "Agent tree") for (const f of ["pion_ioerr.h", "proc_win.c"]) assert.ok(logs[0]!.includes(f));
    }
  }
});

test("ui-windows checks out every directory its checks compile from or read", () => {
  const yaml = readFileSync(join(import.meta.dirname, "../.github/workflows/pipeline.yml"), "utf8");
  const paths = yaml.match(/&pipeline-ui-windows-paths \|\n((?: {12}\S+\n)+)/)![1]!.trim().split(/\s+/);
  const sources = checks.flatMap(([, script]) => script.match(/\bpion\/[\w./-]+\.(?:c|mjs)\b/g) ?? []);
  // (and what a C file includes by a path of its own, and those files in turn)
  for (const file of sources.filter(s => s.endsWith(".c"))) (function follow(from: string) {
    for (const [, name] of readFileSync(join(import.meta.dirname, "..", from), "utf8").matchAll(/^\s*#include "([^"]+)"/gm)) {
      const path = posix.join(posix.dirname(from), name!);
      if (sources.includes(path) || !existsSync(join(import.meta.dirname, "..", path))) continue;
      sources.push(path);
      follow(path);
    }
  })(file);
  // (and what a test they run names of pion/, whole or as the pieces of a join; a comment's names are not quoted)
  for (const [, script] of checks) for (const [file] of script.matchAll(/[\w./-]+\.test\.ts\b/g)) {
    const text = readFileSync(join(import.meta.dirname, "..", /^cd (\S+) && /.exec(script)?.[1] ?? "", file), "utf8");
    for (const written of [text, text.replace(/["'`]\s*,\s*["'`]/g, "/")])
      for (const [, path] of written.matchAll(/["'`](?:[^"'`\s]*\/)?(pion\/[\w./-]+\.\w+)["'`]/g))
        if (existsSync(join(import.meta.dirname, "..", path!))) sources.push(path!);
  }
  assert.ok(sources.some(s => s.endsWith(".h")));
  assert.ok(sources.some(s => s.endsWith(".pion")));
  assert.ok(sources.some(s => s.endsWith(".c")) && sources.some(s => s.endsWith(".mjs")));
  assert.deepEqual(sources.filter(s => !paths.some(p => s.startsWith(p + "/"))), []);
});

test("ARM64 waits for the station's tests and propagates any failure before the launcher step", unix, t => {
  const { root } = fixture(t);
  const yaml = readFileSync(join(import.meta.dirname, "../.github/workflows/pipeline.yml"), "utf8");
  const arm = yaml.split("\n  station-win-arm64:")[1]!.split("\n  station-win-arm64-installer:")[0]!;
  const block = arm.match(/set -euo pipefail[\s\S]*?trap finish EXIT/)![0];
  for (const [failed, program] of [["", 0], ["lifecycle", 0], ["turns", 0], ["terminal", 0], ["model_server", 0], ["", 7], ["turns", 7]] as const) {
    const r = spawnSync("bash", ["-c", `cygpath() { echo "$2"; }
node() { case "$1" in *windows_*.mjs) name="\${1##*windows_}"; name="\${name%.mjs}"; echo "$name\${4:+ $4}" >&2; [ "$name" != "${failed}" ];; *) echo "$*";; esac; }
${block}
exit ${program}`], { env: { ...process.env, RUNNER_TEMP: root }, encoding: "utf8" });
    assert.equal(r.status, failed ? 1 : program, r.stderr);
    assert.equal(r.stdout, "lifecycle\nturns\nterminal scripts/native.ts file mesh win32-arm64\nmodel_server\n");
  }
});
