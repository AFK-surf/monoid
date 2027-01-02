import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { format } from "node:util";

const workflow = readFileSync(".github/workflows/pion-station-main.yml", "utf8");
const helper = "pion/station-host/tests/ci-tap-suites.mjs";
const helperUrl = pathToFileURL(resolve(helper)).href;
registerHooks({
  load(url, context, nextLoad) {
    if (url === `${helperUrl}?inproc=1`) {
      const loaded = nextLoad(url, context);
      const raw = loaded.source;
      const text = typeof raw === "string"
        ? raw
        : raw === undefined
          ? ""
          : ArrayBuffer.isView(raw)
            ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("utf8")
            : Buffer.from(raw).toString("utf8");
      const entry = "\ntry {\n  main(...process.argv.slice(2));\n} catch (error) {";
      assert.ok(text.includes(entry), "ci-tap-suites.mjs must end with top-level main() runner");
      const patched = text.slice(0, text.indexOf(entry)) + "\nexport { main as __testMain };\n";
      return { ...loaded, source: patched, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
const { __testMain: helperMain } = await import(`${helperUrl}?inproc=1`) as { __testMain: (...args: string[]) => void };
const suites: Record<string, { files: string[]; pass: number; skipped?: number; namePattern?: string; skipPattern?: string }> =
  JSON.parse(readFileSync("pion/station-host/tests/ci-tap-suites.json", "utf8"));
const engines = Object.keys(suites).filter(name => name.startsWith("engines:"));
const jobs = workflow.slice(workflow.indexOf("\njobs:\n"));
const e2e = jobs.slice(jobs.indexOf("\n  station-host-e2e:"), jobs.indexOf("\n  station-host-token:"));
const shell = workflow.match(/^  TAP_SUITES: \|\n([\s\S]*?)\njobs:/m)![1]!.replace(/^    /gm, "");

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "station-suites-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runShell(cwd: string, temp: string, script: string, ...args: string[]) {
  return spawnSync("bash", ["-euo", "pipefail", "-c", 'source /dev/stdin <<< "$TAP_SUITES"\n' + script, "test", ...args], {
    cwd, encoding: "utf8", env: { ...process.env, RUNNER_TEMP: temp, TAP_SUITES: shell },
  });
}

function runShellBatch(cwd: string, temp: string, cases: { script: string; args?: string[] }[]) {
  const dir = mkdtempSync(join(temp, "batch-"));
  const body = cases.map((c, i) => {
    const args = (c.args ?? []).map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(" ");
    return `set -- ${args}\n( set -euo pipefail\n${c.script}\n) >"${dir}/${i}.out" 2>"${dir}/${i}.err"; echo $? >"${dir}/${i}.rc"`;
  }).join("\n");
  const r = spawnSync("bash", ["-uo", "pipefail", "-c", 'source /dev/stdin <<< "$TAP_SUITES"\n' + body], {
    cwd, encoding: "utf8", env: { ...process.env, RUNNER_TEMP: temp, TAP_SUITES: shell },
  });
  assert.equal(r.status, 0, r.stderr);
  return cases.map((_, i) => ({
    status: Number(readFileSync(join(dir, `${i}.rc`), "utf8").trim()),
    stdout: readFileSync(join(dir, `${i}.out`), "utf8"),
    stderr: readFileSync(join(dir, `${i}.err`), "utf8"),
  }));
}

test("the workflow uses the checked-out suites and keeps all non-blackbox shards disjoint", t => {
  assert.doesNotMatch(workflow, /grep -Fx\s+['"]?(?:# pass )?\d/);
  assert.doesNotMatch(e2e, /^\s*(?:pass|files):|matrix\.(?:pass|files)/m);
  const shards = [...e2e.matchAll(/- shard: (\S+)(?:\n +suites: (.+))?/g)];
  assert.deepEqual(shards.map(m => m[1]), ["faults", "moves", "blackbox-0", "blackbox-1", "blackbox-2"]);
  assert.ok(e2e.includes("SUITES: ${{ matrix.suites }}"));
  const names = shards.filter(m => !m[1]!.startsWith("blackbox-"))
    .flatMap(m => (m[2] ?? m[1]!).split(" ")).map(s => "e2e:" + s);
  assert.deepEqual(names, ["e2e:faults", "e2e:moves"]);
  const files = names.flatMap(name => suites[name]!.files);
  for (const name of names) assert.ok(suites[name]!.files.length > 0, name);
  assert.equal(new Set(files).size, files.length);
  // Old heads use their own frozen file lists. Each shard must still find a file.
  const legacy = scratch(t);
  for (const path of ["pion/station-host/tests/e2e", "station/test"]) {
    mkdirSync(join(legacy, dirname(path)), { recursive: true });
    symlinkSync(resolve(path), join(legacy, path), "dir");
  }
  const selection = jobs.match(/(if \[ -f "\$helper" \]; then\s+engines=\(\)[\s\S]*?)\n          pids=\(\)/)![1]!;
  assert.match(selection, /node "\$helper" list engines: >/);
  const enumerate = selection + '\nprintf "%s\\n" "${engines[@]}"';
  const legacyNames = ["e2e:faults-0", "e2e:faults-1", "e2e:moves-0", "e2e:moves-1"];
  const legacyResults = runShellBatch(legacy, legacy, [
    ...legacyNames.map(name => ({ script: 'load_suite "$1"; printf "%s\\n" "${suite_args[@]}"', args: [name] })),
    { script: enumerate },
  ]);
  for (const original of legacyResults.slice(0, legacyNames.length)) {
    assert.equal(original.status, 0, original.stderr);
    assert.match(original.stdout, /\.test\.ts$/m);
  }
  assert.match(e2e, /load_suite "e2e:\$suite"[\s\S]*?rescue\.test\.ts[\s\S]*?acquire-pipeline-natives\.sh/);
  assert.match(e2e, /verify_suite "e2e:\$suite"/);
  const direct = (command: string) => [...jobs.matchAll(new RegExp(command + " ([\\w-]+:[\\w-]+)", "g"))].map(m => m[1]!).sort();
  const loaded = direct("load_suite");
  assert.deepEqual(loaded, direct("verify_suite"));
  const current = runShell(".", legacy, enumerate);
  assert.equal(current.status, 0, current.stderr);
  assert.deepEqual(current.stdout.trim().split("\n"), engines);
  const frozen = legacyResults[legacyNames.length]!;
  assert.equal(frozen.status, 0, frozen.stderr);
  assert.equal(new Set(frozen.stdout.trim().split("\n")).size, 14);
  assert.deepEqual([...names, ...loaded, ...engines].sort(), Object.keys(suites).sort());
  for (const [name, suite] of Object.entries(suites)) {
    assert.ok(suite.files.length > 0 && suite.pass > 0, name);
    for (const file of suite.files) assert.ok(existsSync(file), file);
  }
});

test("station-host-engines fetches previous stable Pion only when the checked-out manifest lists engines:prev-pion", t => {
  const startBlock = jobs.match(/(          helper=pion\/station-host\/tests\/ci-tap-suites\.mjs\n          need_prev_pion=0[\s\S]*?          fi\n          fi)/)?.[1];
  const waitBlock = jobs.match(/(          if \[ "\$need_prev_pion" -eq 1 \]; then\n            wait "\$p_prev_pion"[\s\S]*?          fi)/)?.[1];
  const exportBlock = jobs.match(/(          if \[ "\$need_prev_pion" -eq 1 \]; then\n            STILLFAIL_PREV_PION_RELEASE=[\s\S]*?          fi)/)?.[1];
  assert.ok(startBlock && waitBlock && exportBlock, "expected conditional prev-pion fetch/wait/export blocks");
  const runCase = (opts: { withHelper: boolean; manifest?: Record<string, unknown>; withScript: boolean }) => {
    const dir = scratch(t);
    if (opts.withHelper) {
      mkdirSync(join(dir, dirname(helper)), { recursive: true });
      writeFileSync(join(dir, helper), readFileSync(helper));
      if (opts.manifest !== undefined) writeFileSync(join(dir, dirname(helper), "ci-tap-suites.json"), JSON.stringify(opts.manifest));
    }
    if (opts.withScript) {
      mkdirSync(join(dir, "scripts"), { recursive: true });
      writeFileSync(join(dir, "scripts", "last-pion-release.sh"), "#!/usr/bin/env bash\necho \"$1/ready\"\n", { mode: 0o755 });
    }
    return runShell(dir, dir, `
      unset STILLFAIL_PREV_PION_RELEASE
      at() { echo "$1"; }
      p_prev_pion=""
      ${startBlock}
      ${waitBlock}
      ${exportBlock}
      printf 'need=%s env=%s\\n' "$need_prev_pion" "\${STILLFAIL_PREV_PION_RELEASE-}"
    `);
  };
  const noHelper = runCase({ withHelper: false, withScript: false });
  assert.equal(noHelper.status, 0, noHelper.stderr);
  assert.match(noHelper.stdout, /need=0 env=$/m);

  const oldManifest = runCase({ withHelper: true, manifest: { "engines:hops": { files: ["a.test.ts"], pass: 1 } }, withScript: false });
  assert.equal(oldManifest.status, 0, oldManifest.stderr);
  assert.match(oldManifest.stdout, /need=0 env=$/m);

  const missingScript = runCase({ withHelper: true, manifest: { "engines:prev-pion": { files: ["a.test.ts"], pass: 2, skipped: 0 } }, withScript: false });
  assert.notEqual(missingScript.status, 0);
  assert.match(missingScript.stdout + missingScript.stderr, /last-pion-release\.sh/);

  const brokenManifest = runCase({ withHelper: true, withScript: true });
  assert.notEqual(brokenManifest.status, 0);

  const present = runCase({ withHelper: true, manifest: { "engines:prev-pion": { files: ["a.test.ts"], pass: 2, skipped: 0 } }, withScript: true });
  assert.equal(present.status, 0, present.stderr);
  assert.match(present.stdout, /previous stable Pion release ready/);
  assert.match(present.stdout, new RegExp(`need=1 env=.*prev-pion/ready$`, "m"));
});

test("the CLI and Bash preserve each file and filter as one argument", t => {
  const dir = scratch(t);
  const cli = (...args: string[]) => execFileSync(process.execPath, [helper, ...args], { encoding: "utf8" });
  const shellNames = [engines.find(key => suites[key]!.namePattern) ?? engines[0]!, "e2e:moves"];
  const shellResults = runShellBatch(".", dir, [
    ...shellNames.map(name => ({ script: 'load_suite "$1"; printf "%s\\0" "${suite_args[@]}"', args: [name] })),
    { script: "load_suite unknown" },
  ]);
  for (const [idx, name] of shellNames.entries()) {
    const { files, namePattern, skipPattern } = suites[name]!;
    const args = [];
    if (namePattern) args.push(`--test-name-pattern=${namePattern}`);
    if (skipPattern) args.push(`--test-skip-pattern=${skipPattern}`);
    const expected = [...args, ...files].join("\0") + "\0";
    assert.equal(cli("files", name), files.join("\0") + "\0");
    assert.equal(cli("node-args", name), expected);
    const result = shellResults[idx]!;
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, expected);
  }
  for (const prefix of ["engines:", "engines:stall-"]) {
    const names = Object.keys(suites).filter(key => key.startsWith(prefix));
    if (names.length) assert.equal(cli("list", prefix), names.join("\n") + "\n");
  }
  assert.notEqual(shellResults[shellNames.length]!.status, 0);
});

function verify(dir: string, name: string, output: string, ok: boolean) {
  const file = join(dir, "output");
  writeFileSync(file, output);
  const prevError = console.error;
  const prevExitCode = process.exitCode;
  let stderr = "";
  let status = 0;
  console.error = (...args: unknown[]) => { stderr += format(...args) + "\n"; };
  process.exitCode = 0;
  try {
    helperMain("verify", name, file);
  } catch (error) {
    stderr += `${name}: ${error instanceof Error ? error.message : String(error)}\n`;
    status = 1;
  } finally {
    console.error = prevError;
    process.exitCode = prevExitCode;
  }
  assert.equal(status, ok ? 0 : 1, stderr || output);
  if (!ok) assert.ok(stderr.includes(name), stderr);
}

test("real Node TAP counts selected cases and explicit skips, including logs after the summary", t => {
  const dir = scratch(t);
  const file = join(dir, "cases.mjs");
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  function tap(count: number, skipped: number) {
    writeFileSync(file, `import test from 'node:test';
      for (let i = 0; i < ${count}; i++) test('Node → Pion ' + i, () => {});
      test('unrelated', () => {});
      test('Node → Pion ignored', () => {});
      for (let i = 0; i < ${skipped}; i++) test.skip('Node → Pion skipped ' + i, () => {});`);
    return execFileSync(process.execPath, ["--test", "--test-reporter=tap", "--test-name-pattern=Node → Pion",
      "--test-skip-pattern=ignored", file], { encoding: "utf8", env });
  }
  for (const name of [engines[0]!, "station-host:host", "station-host:live-peers"]) {
    const { pass, skipped = 0 } = suites[name]!;
    const selected = tap(pass, skipped);
    assert.ok(selected.includes(`# tests ${pass + skipped}\n`));
    assert.ok(selected.includes(`# skipped ${skipped}\n`));
    const tail = name === "station-host:host" ? "host_vault/tests admin-cli passed\n" : "";
    verify(dir, name, selected + tail, true);
    if (suites[name]!.skipped !== undefined) verify(dir, name, tap(pass, skipped + 1), false);
  }
});

function summary(pass: number, skipped = 0) {
  return `# tests ${pass + skipped}\n# pass ${pass}\n# fail 0\n# cancelled 0\n# skipped ${skipped}\n# todo 0\n`;
}

test("the last counts must be complete, consistent and match the suite", t => {
  const dir = scratch(t);
  const name = engines.find(key => suites[key]!.skipped !== undefined) ?? "station-host:host";
  const { pass, skipped = 0 } = suites[name]!;
  const good = summary(pass, skipped);
  const truncated = `# tests ${pass + skipped}\n# pass ${pass}\n`;
  verify(dir, name, summary(pass + 1, skipped) + good, true);
  for (const bad of [
    summary(pass + 1, skipped), summary(pass - 1, skipped), summary(pass, skipped + 1),
    good + truncated, good + "# tests incomplete\n", good.replace(`# tests ${pass + skipped}`, `# tests ${pass + skipped + 1}`),
    good + "# fail 1\n", good + "# cancelled 1\n", good + "# todo 1\n",
    ...good.trimEnd().split("\n").map(line => good.replace(line, "")),
  ]) verify(dir, name, bad, false);
  verify(dir, "unknown", good, false);
  const token = "token:claude-token";
  const count = suites[token]!.pass;
  const lines = "PASS check\n".repeat(count);
  verify(dir, token, lines + "log PASS ignored\nlog FAIL ignored\n", true);
  verify(dir, token, lines + "FAIL check\n", false);
  verify(dir, token, "PASS check\n".repeat(count - 1), false);
  verify(dir, token, "PASS check\n".repeat(count + 1), false);
});

test("old heads use existing files and require a nonempty, consistent run", t => {
  const dir = scratch(t);
  const file = "pion/station-host/tests/e2e/rescue.test.ts";
  const old = summary(35);
  const checks: [string, string, boolean][] = [
    ["token:workspaces", old, true],
    ["token:workspaces", old + "# tests 1\n# pass 1\n", false],
    ["token:workspaces", old + "# tests incomplete\n", false],
    ...[summary(0), summary(35, 1), old + "# pass 34\n", old + "# fail 1\n", old + "# todo 1\n",
      old + "# cancelled 1\n", old.replace("# skipped 0", "")].map((bad): [string, string, boolean] => ["token:workspaces", bad, false]),
    ["station-host:live-peers", summary(26, 1), true],
    ["station-host:live-peers", summary(26, 2), false],
    ["engines:turns", summary(3, 4), true],
    ["engines:turns", summary(0, 4), false],
    ["token:claude-token", "PASS old\n", true],
    ["token:claude-token", "PASS old\nFAIL old\n", false],
    ["token:claude-token", "", false],
  ];
  const inputs = checks.map(([, output], i) => {
    const p = join(dir, `log-${i}`);
    writeFileSync(p, output);
    return p;
  });
  const results = runShellBatch(dir, dir, [
    { script: 'load_suite e2e:faults-1; printf "%s\\n" "${suite_args[@]}"' },
    { script: `mkdir -p '${dirname(file)}' && : > '${file}' && load_suite e2e:faults-1; printf "%s\\n" "\${suite_args[@]}"` },
    ...checks.map(([name], i) => ({ script: 'verify_suite "$1" "$2"', args: [name, inputs[i]!] })),
  ]);
  assert.notEqual(results[0]!.status, 0);
  assert.equal(results[1]!.status, 0, results[1]!.stderr);
  assert.equal(results[1]!.stdout, `--test-skip-pattern=Comma.s socket refused\n${file}\n`);
  for (const [i, [, output, ok]] of checks.entries()) {
    const run = results[i + 2]!;
    assert.equal(run.status, ok ? 0 : 1, run.stderr || output);
  }
});

test("a head's member routes are passed over only where its side-by-side suite asks them; any other trouble fails", t => {
  const dir = scratch(t);
  mkdirSync(join(dir, dirname(helper)), { recursive: true });
  writeFileSync(join(dir, helper), readFileSync(helper));
  const manifest = join(dir, dirname(helper), "ci-tap-suites.json");
  const e2eDir = "pion/station-host/tests/e2e";
  const parity = { files: [`${e2eDir}/rows-parity.test.ts`], pass: 1 };
  const members = { files: [`${e2eDir}/member-route-matrix-parity.test.ts`], pass: 3, skipped: 0 };
  const from = jobs.indexOf('          if [ -f "$helper" ]; then\n            node "$helper" files rows-parity:side-by-side');
  const step = jobs.slice(from, jobs.indexOf("\n          wait_bg core-compile", from));
  assert.ok(from > 0 && step.endsWith("fi"), "the token job's step");
  writeFileSync(join(dir, "node"), `#!/bin/bash
if [ "$1" = --import ]; then echo "asked \${*: -1}"; else exec "$REAL_NODE" "$@"; fi
`, { mode: 0o755 });
  const run = (manifestText: string | undefined) => {
    if (manifestText === undefined) rmSync(join(dir, helper));
    else writeFileSync(manifest, manifestText);
    const r = runShell(dir, dir, `
      at() { echo "$1"; }
      export PATH="$RUNNER_TEMP:$PATH" REAL_NODE="$1"
      unit_env=() host_bin='' runner_bin='' mesh_node='' p_members=""
      ${step}
      [ -z "$p_members" ] || { wait "$p_members"; cat "$RUNNER_TEMP/member-routes.tap"; }`, process.execPath);
    return { status: r.status, asked: r.stdout.includes(`asked ${members.files[0]}`), over: r.stdout.includes("asked in rows-parity:side-by-side") };
  };
  const now = { "rows-parity:side-by-side": parity, "token:member-routes": members };
  assert.deepEqual(run(JSON.stringify(now)), { status: 0, asked: true, over: false });
  const before = { "rows-parity:side-by-side": { files: [...parity.files, ...members.files], pass: 4 } };
  assert.deepEqual(run(JSON.stringify(before)), { status: 0, asked: false, over: true });
  for (const broken of [JSON.stringify({ "rows-parity:side-by-side": parity }), JSON.stringify({ "token:member-routes": members }), "{"]) {
    const r = run(broken);
    assert.notEqual(r.status, 0, broken);
    assert.deepEqual([r.asked, r.over], [false, false], broken);
  }
  // A head from before the manifest: the workflow's own list, which asks them side by side.
  assert.deepEqual(run(undefined), { status: 0, asked: false, over: true });
});

// Exercise the workflow command, including its real EXIT trap, in a checkout with one or two suites.
function runShard(t: TestContext, mode: "pass" | "hang" | "fail" | "wrong-count", paired = false) {
  const dir = scratch(t);
  const file = "fixture.test.mjs";
  const progress = "pion/station-host/tests/e2e/ci-progress";
  for (const path of [progress + ".mjs", progress + ".py", "station/test",
    "scripts/with-timeout.sh", "pion/client-core/test/ci-node-tmp.sh"]) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    symlinkSync(resolve(path), join(dir, path));
  }
  // The helper reads its manifest relative to import.meta.url.
  writeFileSync(join(dir, helper), readFileSync(helper));
  const manifest = join(dir, dirname(helper), "ci-tap-suites.json");
  writeFileSync(manifest, JSON.stringify({
    "e2e:fixture": { files: [file], pass: !paired && mode === "wrong-count" ? 2 : 1 },
    "e2e:second": { files: ["rescue.test.ts"], pass: mode === "wrong-count" ? 2 : 1 },
  }));
  writeFileSync(join(dir, "rescue.test.ts"), 'import test from "node:test"; test("second case", () => true);');
  writeFileSync(join(dir, "scripts/native.ts"), 'console.log(".")');
  writeFileSync(join(dir, file), `import test from "node:test";
    test("fixture case", () => ${mode === "hang" ? "new Promise(() => setInterval(() => {}, 60000))" : "true"});`);
  // Suppress even the TAP header in the hang case. Use an unusual exit code to catch 'if !' / rc=1.
  writeFileSync(join(dir, "node"), `#!/bin/bash
if [[ "$1" == scripts/native.ts ]]; then
  echo .
  exit 0
fi
if [[ "$1" == --import ]]; then
  echo "$TMPDIR $STILLFAIL_TEST_HUNG $STILLFAIL_RESCUE_BIN" >> "$RUNNER_TEMP/runs"
  if [[ "$*" == *rescue.test.ts* ]]; then exec "$REAL_NODE" "$@"; fi
  case "$FIXTURE" in
    hang)
      # A missed hook and a malformed record must not hide the real hung child or change the exit code.
      cat >>"$STILLFAIL_TEST_HUNG/files" <<'EOF'
{"event":"start","file":"early","pid":0,"runner":0,"born":"0","ready":false}
{"event":"start","file":"bad","pid":1,"runner":0,"born":"0"}
EOF
      exec "$REAL_NODE" "$@" >/dev/null ;;
    fail) echo 'not ok 1 - fixture failure'; exit 37 ;;
  esac
fi
exec "$REAL_NODE" "$@"
`, { mode: 0o755 });
  const prepare = e2e.slice(e2e.indexOf("          NEED_RESCUE=false"), e2e.indexOf("          NEED_CLI=false"));
  const trap = e2e.match(/^ +trap .*ci-node-tmp\.sh --leave .* EXIT$/m)![0];
  const body = e2e.slice(e2e.indexOf('            rescue_bin=""'), e2e.indexOf('      - name: Keep the shard'));
  assert.ok(body.includes('monitor=(python3 "$progress.py" "$((JOB_END - 10))")'));
  assert.match(body, /bash scripts\/with-timeout\.sh "@\$\(\(JOB_END - 10\)\)"/);
  assert.match(body, /--test-reporter=tap --test-concurrency="\$conc"/);
  assert.match(body, /run_e2e_batch "\$unit_tmp\/\$i" 6 "\$tap"/);
  assert.match(body, /run_e2e_batch "\$unit_tmp\/\$i-s" 1 "\$serial_tap"/);
  const result = runShell(dir, dir, `
    unset NODE_TEST_CONTEXT
    export PATH="$RUNNER_TEMP:$PATH" REAL_NODE="$1" FIXTURE="$2"
    SHARD=fixture NEED_RESCUE=false MODE=fixture host_bin='' reader_bin='' rc=0
    unit_env=() unit_tmp="$RUNNER_TEMP/unit"
    if [ "${paired}" = true ]; then unit_tmp=""; else mkdir "$unit_tmp"; fi
    ${trap}
    at() { :; }
    SUITES="${paired ? "fixture second" : ""}"
    ${prepare}
    # The monitor samples two seconds before timeout. Allow three seconds for a loaded runner to start Node.
    JOB_END=$(( $(date +%s) + 10 + ${mode === "hang" ? 5 : 30} ))
    if false; then :; else
    ${body}`, process.execPath, mode);
  assert.equal(existsSync(join(dir, "unit")), false, result.stderr);
  if (paired) {
    const runs = readFileSync(join(dir, "runs"), "utf8").trim().split("\n").map(line => line.split(" "));
    assert.equal(runs.length, 2);
    for (const field of [0, 1]) assert.equal(new Set(runs.map(run => run[field])).size, 2);
    for (const run of runs) {
      assert.equal(run[2], "./stillfail-rescue");
      const fallback = dirname(run[0]!);
      assert.match(fallback, /^\/tmp\/e2e-/);
      assert.equal(existsSync(fallback), false, fallback);
    }
  }
  return { ...result, tap: readFileSync(join(dir, "fixture.tap"), "utf8") };
}

const linux = { skip: process.platform !== "linux" };
test("station e2e starts files in manifest order and resolves imports at their original paths", linux, t => {
  const dir = scratch(t);
  const progress = resolve("pion/station-host/tests/e2e/ci-progress");
  const files = ["z-first.test.ts", "a-second.test.ts"];
  mkdirSync(join(dir, "suite"));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(join(dir, "suite", "value.ts"), "export const value: number = 42;");
  for (const file of files) {
    writeFileSync(join(dir, "suite", file), `import test from "node:test";
      import assert from "node:assert/strict";
      import { appendFileSync } from "node:fs";
      import { pathToFileURL } from "node:url";
      import { value } from "./value.ts";
      appendFileSync("starts", "${file}\\n");
      test("${file}", () => {
        assert.equal(value, 42);
        assert.equal(import.meta.dirname, process.cwd() + "/suite");
        assert.equal(import.meta.url, pathToFileURL(process.cwd() + "/suite/${file}").href);
      });
      test("Comma's socket refused", () => assert.fail("lost skip pattern"));`);
  }
  const env: NodeJS.ProcessEnv = { ...process.env, RUNNER_TEMP: dir };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync("python3", [progress + ".py", String(Math.floor(Date.now() / 1000) + 30),
    "bash", resolve("scripts/with-timeout.sh"), "30", process.execPath, "--import", progress + ".mjs",
    "--test", "--test-reporter=tap", "--test-concurrency=1", "--test-skip-pattern=Comma.s socket refused",
    ...files.map(file => "suite/" + file)], {
    cwd: dir, encoding: "utf8", env,
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.deepEqual(readFileSync(join(dir, "starts"), "utf8").trim().split("\n"), files);
  assert.match(result.stdout, /# pass 2\n/);
  assert.doesNotMatch(result.stdout, /e2e suite/);
  for (const file of files) assert.ok(result.stderr.includes(`e2e suite/${file} `), result.stderr);
  assert.ok(!result.stderr.includes(dir), result.stderr);
});

test("station e2e reports file times separately and still checks the TAP counts", linux, t => {
  const good = runShard(t, "pass");
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stderr, /e2e fixture\.test\.mjs \d+ ms/);
  assert.doesNotMatch(good.tap, /e2e fixture/);
  assert.match(good.tap, /# pass 1/);
  const wrong = runShard(t, "wrong-count");
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /expected 2 passed/);
  assert.match(wrong.stdout, /# pass 1/);
});

test("paired suites share rescue setup, isolate scratch files and report both logs on either failure", linux, t => {
  const first = runShard(t, "fail", true);
  assert.equal(first.status, 37, first.stderr);
  assert.match(first.stdout, /not ok 1 - fixture failure[\s\S]*ok 1 - second case/);
  const second = runShard(t, "wrong-count", true);
  assert.equal(second.status, 1, second.stderr);
  assert.match(second.stderr, /expected 2 passed/);
  assert.match(second.stdout, /ok 1 - fixture case[\s\S]*ok 1 - second case/);
});

test("station e2e keeps a failed command's status and prints its TAP", linux, t => {
  const failed = runShard(t, "fail");
  assert.equal(failed.status, 37, failed.stderr);
  assert.match(failed.stdout, /not ok 1 - fixture failure/);
});

test("station e2e isolates budget benchmarks at concurrency 1 and sums TAP counts", linux, t => {
  const dir = scratch(t);
  const progress = "pion/station-host/tests/e2e/ci-progress";
  for (const path of [progress + ".mjs", progress + ".py", "station/test",
    "scripts/with-timeout.sh", "pion/client-core/test/ci-node-tmp.sh"]) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    symlinkSync(resolve(path), join(dir, path));
  }
  writeFileSync(join(dir, helper), readFileSync(helper));
  const files = ["regular.test.mjs", "pion/station-host/tests/e2e/steady-mesh-budget.test.ts", "pion/station-host/tests/e2e/extreme-env-budget.test.ts"];
  for (const f of files) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), `import test from "node:test"; test(${JSON.stringify(f)}, () => true);`);
  }
  const manifest = join(dir, dirname(helper), "ci-tap-suites.json");
  const writeManifest = (pass: number) => writeFileSync(manifest, JSON.stringify({
    "e2e:mixed": { skipPattern: "Comma.s socket refused", files, pass },
  }));
  writeFileSync(join(dir, "scripts/native.ts"), 'console.log(".")');
  writeFileSync(join(dir, "node"), `#!/bin/bash
if [[ "$1" == scripts/native.ts ]]; then echo .; exit 0; fi
if [[ "$1" == --import ]]; then printf '%s\\n' "$*" >> "$RUNNER_TEMP/invocations"; fi
exec "$REAL_NODE" "$@"
`, { mode: 0o755 });
  const prepare = e2e.slice(e2e.indexOf("          NEED_RESCUE=false"), e2e.indexOf("          NEED_CLI=false"));
  const trap = e2e.match(/^ +trap .*ci-node-tmp\.sh --leave .* EXIT$/m)![0];
  const body = e2e.slice(e2e.indexOf('            rescue_bin=""'), e2e.indexOf('      - name: Keep the shard'));
  const exec = () => {
    rmSync(join(dir, "invocations"), { force: true });
    rmSync(join(dir, "unit"), { recursive: true, force: true });
    mkdirSync(join(dir, "unit"));
    return runShell(dir, dir, `
      unset NODE_TEST_CONTEXT
      export PATH="$RUNNER_TEMP:$PATH" REAL_NODE="$1"
      SHARD=mixed SUITES="" NEED_RESCUE=false MODE=mixed host_bin='' reader_bin='' rc=0
      unit_env=() unit_tmp="$RUNNER_TEMP/unit"
      ${trap}
      at() { :; }
      ${prepare}
      JOB_END=$(( $(date +%s) + 40 ))
      if false; then :; else
      ${body}`, process.execPath);
  };
  writeManifest(3);
  const ok = exec();
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  const calls = readFileSync(join(dir, "invocations"), "utf8").trim().split("\n");
  assert.equal(calls.length, 2, calls.join("\n"));
  assert.match(calls[0]!, /--test-concurrency=6 --test-skip-pattern=Comma\.s socket refused \S*regular\.test\.mjs$/);
  assert.match(calls[1]!, /--test-concurrency=1 --test-skip-pattern=Comma\.s socket refused \S*steady-mesh-budget\.test\.ts \S*extreme-env-budget\.test\.ts$/);
  assert.match(readFileSync(join(dir, "mixed.tap"), "utf8"), /# tests 3\n# pass 3\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n$/);
  writeManifest(4);
  const bad = exec();
  assert.equal(bad.status, 1, bad.stderr);
  assert.match(bad.stderr, /expected 4 passed/);
});

test("station e2e names a hung case and stops it even with empty TAP", linux, t => {
  const hung = runShard(t, "hang");
  assert.equal(hung.status, 124, hung.stderr);
  assert.equal(hung.tap, "");
  assert.match(hung.stderr, /test "fixture case" running/);
  assert.match(hung.stderr, /e2e sample skipped pid=0: handler not ready/);
  assert.match(hung.stderr, /e2e sample unavailable pid=1: .*ready/);
  assert.match(hung.stderr, /resources:/);
  assert.match(hung.stderr, /e2e PID PPID COMM/);
  assert.doesNotMatch(hung.stderr, /--test-concurrency|STILLFAIL_TEST_HUNG=/);
  const pid = Number(hung.stderr.match(/unfinished fixture\.test\.mjs pid=(\d+)/)?.[1]);
  assert.ok(pid > 1, hung.stderr);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("station e2e samples a file that starts after the process snapshot", linux, t => {
  const dir = scratch(t);
  const progress = resolve("pion/station-host/tests/e2e/ci-progress.py");
  // Freeze the monitor clock two seconds before timeout. Release the child through stdin
  // only when the monitor checks the remaining budget after the snapshot.
  const monitor = String.raw`
import os, runpy, subprocess, sys, tempfile, time
from pathlib import Path

reader, writer = os.pipe()
os.dup2(reader, 0)
def ticks():
    files = Path(os.environ["STILLFAIL_TEST_HUNG"]) / "files"
    files.write_text('{"event":"start","file":"early","pid":0,"runner":0,"born":"0","ready":false}\n'
                     '{"event":"start","file":"bad","pid":1,"runner":0,"born":"0"}\n')
    yield 0
    os.write(writer, b"x")
    while True:
        yield 0.1

time.time = ticks().__next__
sys.argv.pop(0)
runpy.run_path(sys.argv[0])
`;
  writeFileSync(join(dir, "late.py"), String.raw`
import json, os, signal
from pathlib import Path

signal.alarm(5)
signal.pthread_sigmask(signal.SIG_BLOCK, [signal.SIGUSR2])
os.read(0, 1)
directory = Path(os.environ["STILLFAIL_TEST_HUNG"])
born = Path("/proc/self/stat").read_text().rsplit(") ", 1)[1].split()[19]
with (directory / "files").open("a") as log:
    print(json.dumps(dict(event="start", file="late", pid=os.getpid(), runner=os.getppid(), born=born, ready=True)), file=log)
signal.sigwait([signal.SIGUSR2])
(directory / str(os.getpid())).write_text("late child received SIGUSR2")
raise SystemExit(37)
`);
  // Keep both parents alive for the monitor's wrapper and runner checks.
  const result = spawnSync("python3", ["-c", monitor, progress, "2",
    "bash", "-c", "bash -c 'python3 late.py; exit $?'; exit $?", "--test"], {
    cwd: dir, encoding: "utf8", env: { ...process.env, RUNNER_TEMP: dir },
  });
  assert.equal(result.status, 37, result.stderr);
  assert.match(result.stderr, /late child received SIGUSR2/);
  assert.equal(result.stderr.match(/e2e sample skipped pid=0:/g)?.length, 1, result.stderr);
  assert.equal(result.stderr.match(/e2e sample unavailable pid=1:/g)?.length, 1, result.stderr);
});
