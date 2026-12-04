import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  defaults, inputsByGit, inputsIn, inputsOf, key, missingWanted, pair, partNames, pathspec, targetsOf, tree,
} from "../scripts/native.ts";

// What plan's natives step (pipeline.yml) leans on: native.ts reads the checkout's keys off one git listing as git
// would per part, and one `missing` answers every list plan splits.

const root = fileURLToPath(new URL("..", import.meta.url));

test("every part's key off one listing of the checkout is git's own, file by file", () => {
  const listed = tree(root);
  const byGit = new Map<string, [string, string][]>();
  const git = (paths: string[]) => byGit.get(JSON.stringify(paths)) ?? byGit.set(JSON.stringify(paths), inputsByGit(paths)).get(JSON.stringify(paths))!;
  let parts = 0;
  for (const part of partNames()) for (const target of targetsOf(part)) {
    const ours = key(part, target as never, (paths) => {
      const off = inputsIn(listed, paths);
      assert.ok(off, `${part}:${target}: a pathspec the listing does not answer (${paths.join(" ")})`);
      assert.deepEqual(off, git(paths), `${part}:${target}`);
      return off;
    });
    assert.equal(ours, key(part, target as never, git), `${part}:${target}`);
    parts++;
  }
  assert.ok(parts > 40, `${parts} parts and targets`);
});

test("one part's key asks git of its own paths alone, and is the one off a listing of the checkout", (t) => {
  const listed = tree(root);
  const dir = mkdtempSync(join(tmpdir(), "native-one-key-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls = join(dir, "calls"), git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  writeFileSync(join(dir, "git"), `#!/bin/sh\nprintf '%s ' "$@" >> "${calls}"; echo >> "${calls}"\nexec "${git}" "$@"\n`);
  chmodSync(join(dir, "git"), 0o755);
  for (const [part, target] of [["shell-apple", "ios-arm64"], ["pion-reader", "darwin-arm64"]] as const) {
    const ours = key(part, target);
    assert.equal(ours, key(part, target, inputsByGit), `${part}:${target}`);
    assert.equal(ours, key(part, target, (paths) => inputsIn(listed, paths)!), `${part}:${target}`);
    rmSync(calls, { force: true });
    const run = spawnSync(process.execPath, [join(root, "scripts/native.ts"), "key", part, target],
      { cwd: root, encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), ours, `${part}:${target}`);
    const lists = readFileSync(calls, "utf8").split("\n").filter((c) => c.startsWith("ls-files "));
    assert.ok(lists.length >= 2, lists.join("\n"));
    for (const c of lists) assert.match(c, / -- \S/, c);
  }
});

test("a listing with changed, new, deleted, staged and ignored files is what git lists of each pathspec", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "native-inputs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // (a git hook running this, pre-push's check, hands it GIT_DIR and the like: kept, they took this repository's
  // commands, native.ts's listings too, to the checkout's own: a commit on its branch, the user in its shared config)
  for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];
  const g = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  const put = (path: string, text: string) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };
  g("init", "-q");
  g("config", "user.email", "t@example.com"); g("config", "user.name", "t"); g("config", "commit.gpgsign", "false");
  for (const f of ["a.txt", "src/lib.mbt", "src/lib_test.mbt", "src/sub/x_wbtest.mbt", "src/sub/pkg.generated.mbti",
    "src/sub/keep.rs", "src/tests/t.rs", "src/examples/e.rs", "src2/other.txt", "tool/run.mjs", "tool/run.test.mjs",
    "tool/deep/run.test.mjs", "gone.txt", "src/gone.mbt", ".gitignore"]) put(f, f === ".gitignore" ? "*.log\nbuild/\n" : `${f}\n`);
  g("add", "-A"); g("commit", "-qm", "one");
  put("src/lib.mbt", "changed\n");
  put("src/new.mbt", "new\n");
  put("src/new_test.mbt", "new test\n");
  put("src/sub/deeper/fresh.rs", "fresh\n");
  put("src/debug.log", "ignored\n");
  put("src/build/out.o", "ignored\n");
  put("src2/staged.txt", "staged\n"); g("add", "src2/staged.txt");
  put("src2/staged.txt", "staged, then changed\n");
  rmSync(join(dir, "gone.txt")); rmSync(join(dir, "src/gone.mbt"));
  const listed = tree(dir);
  const specs = [
    ["src"], ["src2"], ["a.txt", "gone.txt"], ["src", "src2", "tool", "a.txt"], ["nothing/here"], ["src/sub"],
    ["src", ":(exclude,glob)**/*_test.mbt", ":(exclude,glob)**/*_wbtest.mbt", ":(exclude,glob)**/pkg.generated.mbti"],
    ["src", ":(exclude,glob)src/**/*.rs"], ["tool", ":(exclude,glob)tool/*test.mjs"], ["src/lib.mbt"], ["sr"],
  ];
  for (const paths of specs) assert.deepEqual(inputsIn(listed, paths), inputsByGit(paths, dir), paths.join(" "));
  // (what it does not answer as git does goes to git)
  for (const paths of [["."], ["src/"], ["src/*.mbt"], [":(glob)src"], [":!src"], ["./src"], [""], [":(exclude,glob)src/[ab].mbt", "src"],
    [":(exclude,glob)**/*_test.mbt"]]) assert.equal(pathspec(paths), null, paths.join(" "));
});

const BRANCH = Object.fromEntries([...readFileSync(join(root, ".github/workflows/pipeline.yml"), "utf8")
  .matchAll(/^ {2}(BRANCH_[A-Z_]+): (.+)$/gm)].map((m) => [m[1]!, m[2]!.trim().split(/\s+/)]));

test("plan splits one missing by what its lists name, as each list asked alone did", () => {
  // Apple's are the darwin-* and ios-* targets, which plan's step tells apart by name; shell-station:linux-x64,
  // which it asks after on main, is one of --linux's.
  const mac = defaults(false, true, false), linux = defaults(false, false, true);
  assert.ok(mac.length > 0 && mac.every(([, t]) => /^(darwin|ios)-/.test(t)), JSON.stringify(mac));
  assert.ok(linux.length > 0 && linux.every(([, t]) => !/^(darwin|ios)-/.test(t)), JSON.stringify(linux));
  assert.ok(linux.some(([p, t]) => p === "shell-station" && t === "linux-x64"));
  assert.ok(mac.some(([p, t]) => p === "shell-apple-station" && t === "darwin-arm64"));
  assert.ok(mac.some(([p, t]) => p === "station-pion" && t === "darwin-arm64"));
  for (const t of ["linux-x64", "linux-arm64", "win32-x64"]) {
    assert.ok(linux.some(([p, target]) => p === "station-pion" && target === t), `missing station-pion:${t} in --linux defaults`);
  }
  assert.deepEqual(missingWanted(["--linux", "--mac"]).map(String).sort(), [...mac, ...linux].map(String).sort());
  // The BRANCH_ lists say each part:target as missing answers it.
  assert.deepEqual(Object.keys(BRANCH).sort(), [
    "BRANCH_HARNESS",
    "BRANCH_MAC_NATIVES",
    "BRANCH_MAC_READER",
    "BRANCH_MAC_SHELL_STATION",
    "BRANCH_MAC_STATION_PION",
    "BRANCH_NATIVES",
    "BRANCH_STATION_HARNESS",
    "BRANCH_WIN_READER",
  ]);
  assert.deepEqual(BRANCH.BRANCH_STATION_HARNESS, ["station-test-harness:linux-x64"]);
  assert.deepEqual(BRANCH.BRANCH_MAC_READER, ["pion-reader:darwin-arm64"]);
  assert.deepEqual(BRANCH.BRANCH_MAC_SHELL_STATION, ["shell-apple-station:darwin-arm64"]);
  assert.deepEqual(BRANCH.BRANCH_MAC_STATION_PION, ["station-pion:darwin-arm64"]);
  for (const list of Object.values(BRANCH)) for (const a of list) assert.equal(pair(a.split(":")).join(":"), a);
  // One flag alone, parts alone, or neither: what missing took before.
  for (const [w, m, l] of [[true, false, false], [false, true, false], [false, false, true]] as const) {
    assert.deepEqual(missingWanted([w ? "--windows" : m ? "--mac" : "--linux"]), defaults(w, m, l));
  }
  assert.deepEqual(missingWanted([]), defaults(false, false, false));
  assert.deepEqual(missingWanted(BRANCH.BRANCH_NATIVES!), BRANCH.BRANCH_NATIVES!.map((a) => pair(a.split(":"))));
  assert.deepEqual(missingWanted(["pion-reader:linux-x64", "--linux", "pion-reader:linux-x64"]).filter(([p, t]) => p === "pion-reader" && t === "linux-x64").length, 1);
});

test("one missing for every list plan asks checks R2 first, uses GraphQL for misses, and falls back to REST", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "native-missing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const requests = join(dir, "requests"), preload = join(dir, "preload.mjs");
  // Parts absent from R2; `mesh-darwin-arm64-` is also present only in the release when NATIVE_TEST_IN_RELEASE=1.
  const lacking = [
    "mesh-darwin-arm64-",
    "pion-reader-linux-x64-",
    "shell-station-linux-x64-",
    "shell-apple-station-darwin-arm64-",
    "station-pion-darwin-arm64-",
    "station-pion-linux-x64-",
    "station-pion-win32-x64-",
  ];
  writeFileSync(preload, `
    import { appendFileSync } from 'node:fs';
    const lacking = ${JSON.stringify(lacking)};
    globalThis.fetch = async (at, init = {}) => {
      const url = new URL(at);
      const name = url.pathname.split('/').at(-1);
      appendFileSync(${JSON.stringify(requests)}, url.hostname + ' ' + url.pathname + '\\n');
      if (url.hostname === 'app.still.fail') return new Response(lacking.some((l) => name.startsWith(l)) ? '' : 'a', { status: lacking.some((l) => name.startsWith(l)) ? 404 : 206 });
      if (url.hostname === 'api.github.com' && url.pathname === '/graphql') {
        if (process.env.NATIVE_TEST_GQL_FAIL === '1') return new Response('', { status: 502 });
        const { variables } = JSON.parse(String(init.body || '{}'));
        const release = {};
        for (const [k, v] of Object.entries(variables || {})) {
          if (!/^n\\d+$/.test(k)) continue;
          const idx = k.slice(1);
          const inRel = process.env.NATIVE_TEST_IN_RELEASE === '1' && String(v).startsWith('mesh-darwin-arm64-');
          release['a' + idx] = { nodes: inRel ? [{ name: v }] : [] };
        }
        return Response.json({ data: { repository: { release } } });
      }
      if (url.hostname === 'api.github.com' && url.pathname.endsWith('/releases/tags/native-artifacts')) return Response.json({ assets: [] });
      throw new Error('unexpected request ' + at);
    };
  `);
  const runMissing = (extraEnv: Record<string, string>, ...args: string[]) => {
    rmSync(requests, { force: true });
    const run = spawnSync(process.execPath, ["--import", preload, join(root, "scripts/native.ts"), "missing", ...args], {
      cwd: root, encoding: "utf8", env: { ...process.env, STILLFAIL_NATIVE_RETRY_MS: "0", STILLFAIL_DIRECT_DNS: "",
        STILLFAIL_NATIVE_STORE: "https://app.still.fail/releases/natives", STILLFAIL_NATIVE_REPO: "AFK-surf/monoid",
        STILLFAIL_NATIVE_RELEASE: "native-artifacts", STILLFAIL_NATIVE_GITHUB: "https://github.com",
        STILLFAIL_NATIVE_GITHUB_API: "https://api.github.com", GH_TOKEN: "native-test-token", GITHUB_TOKEN: "", ...extraEnv },
    });
    assert.equal(run.status, 0, run.stderr);
    const asked = readFileSync(requests, "utf8").split("\n").filter(Boolean);
    return { out: run.stdout.split("\n").filter(Boolean), asked };
  };
  // When every wanted part is already in R2, zero GitHub API calls are made.
  const allHit = runMissing({}, "mesh:linux-x64", "pion-reader:darwin-arm64");
  assert.deepEqual(allHit.out, []);
  assert.equal(allHit.asked.filter((r) => r.startsWith("api.github.com ")).length, 0, allHit.asked.join("\n"));

  // When parts are absent from R2, one GraphQL query checks only the lacking names (0 REST calls).
  const gqlHit = runMissing({ NATIVE_TEST_IN_RELEASE: "1" }, "--mac");
  assert.deepEqual(gqlHit.out, ["station-pion:darwin-arm64", "shell-apple-station:darwin-arm64"]);
  assert.deepEqual(gqlHit.asked.filter((r) => r.startsWith("api.github.com ")), ["api.github.com /graphql"]);

  const missing = (...args: string[]) => {
    const { out, asked } = runMissing({}, ...args);
    assert.deepEqual(asked.filter((r) => r.startsWith("api.github.com ")), ["api.github.com /graphql"]);
    return out;
  };
  // main's: --linux and --mac at once, Apple's first
  assert.deepEqual(missing("--linux", "--mac"), [
    "mesh:darwin-arm64",
    "station-pion:darwin-arm64",
    "shell-apple-station:darwin-arm64",
    "pion-reader:linux-x64",
    "station-pion:linux-x64",
    "station-pion:win32-x64",
    "shell-station:linux-x64",
  ]);
  assert.deepEqual(missing("--mac"), ["mesh:darwin-arm64", "station-pion:darwin-arm64", "shell-apple-station:darwin-arm64"]);
  assert.deepEqual(missing("--linux"), ["pion-reader:linux-x64", "station-pion:linux-x64", "station-pion:win32-x64", "shell-station:linux-x64"]);
  // GraphQL failure cleanly falls back to REST release listing once.
  const restFallback = runMissing({ NATIVE_TEST_GQL_FAIL: "1" }, "--mac");
  assert.deepEqual(restFallback.out, ["mesh:darwin-arm64", "station-pion:darwin-arm64", "shell-apple-station:darwin-arm64"]);
  assert.deepEqual(restFallback.asked.filter((r) => r.startsWith("api.github.com ")), [
    "api.github.com /graphql",
    "api.github.com /repos/AFK-surf/monoid/releases/tags/native-artifacts",
  ]);
  // a branch's: every list and the runners' shell-station/station-pion, each once
  const want = [
    ...BRANCH.BRANCH_NATIVES!,
    ...BRANCH.BRANCH_WIN_READER!,
    ...BRANCH.BRANCH_HARNESS!,
    ...BRANCH.BRANCH_MAC_NATIVES!,
    ...BRANCH.BRANCH_MAC_READER!,
    ...BRANCH.BRANCH_MAC_SHELL_STATION!,
    ...BRANCH.BRANCH_MAC_STATION_PION!,
    "station-pion:linux-x64",
    "station-pion:linux-arm64",
    "shell-station:linux-x64",
    "shell-station:win32-x64",
    "pion-reader:linux-x64",
  ];
  assert.deepEqual(missing(...want), [
    "shell-station:linux-x64",
    "pion-reader:linux-x64",
    "station-pion:win32-x64",
    "mesh:darwin-arm64",
    "shell-apple-station:darwin-arm64",
    "station-pion:darwin-arm64",
    "station-pion:linux-x64",
  ]);
});

test("plan.sh triggers station on pion-reader and station-pion production inputs and ignores tests and docs", { skip: process.platform === "win32" }, () => {
  const cases: [string, boolean][] = [
    ["pion/station/TOOLCHAIN", true],
    ["pion/station/pion.toml", true],
    ["pion/station/pion.lock", true],
    ["pion/station/scripts/build.sh", true],
    ["pion/station/scripts/ensure-pionc.sh", true],
    ["pion/station/packages/smoke/src/main.pion", true],
    ["pion/station/packages/readops_core/src/selftest.pion", true],
    ["pion/base/packages/base_codec/src/lib.pion", true],
    ["pion/station-main/pion.toml", true],
    ["pion/station-main/scripts/build.sh", true],
    ["pion/station-main/packages/station_main/src/main.pion", true],
    ["pion/station-host/pion.lock", true],
    ["pion/station-host/scripts/build.sh", true],
    ["pion/station-host/host_main/src/main.pion", true],
    ["pion/station-host/host_native/native/net.h", true],
    ["pion/rules/packages/lock/src/lock.pion", true],
    ["client/i18n/catalog/zh/station.json", true],
    ["client/i18n/brand.ts", true],
    ["pion/station/packages/readops_chats/src/readops_chats_test.pion", false],
    ["pion/station/packages/host_shim/native/host_shim_test.c", false],
    ["pion/base/packages/base_codec/src/lib_test.pion", false],
    ["pion/station/AGENTS.md", false],
    ["pion/station/README.md", false],
    ["pion/station-main/packages/station_main/src/main_test.pion", false],
    ["pion/station-main/packages/station_sys/native/station_sys_test.c", false],
    ["pion/station-main/packages/station_replica/scripts/sfb1-interop.mjs", false],
    ["pion/station-main/AGENTS.md", false],
    ["pion/station-main/CLAUDE.md", false],
    ["pion/station-main/README.md", false],
    ["pion/station-host/AGENTS.md", false],
    ["pion/station-host/tests/e2e/comma-worker.test.ts", false],
    ["pion/station-host/host_upkeep/tests/integration.mjs", false],
    ["pion/station-host/host_mesh/integration/src/main.pion", false],
    ["pion/rules/packages/lock/src/lock_test.pion", false],
    ["pion/rules/packages/AGENTS.md", false],
    ["pion/rules/packages/README.md", false],
  ];
  const script = `PLAN_SOURCE=1; . scripts/plan.sh; range=
while IFS= read -r changed; do decide; echo "$changed $station"; done`;
  const out = execFileSync("bash", ["-c", script], {
    cwd: root,
    input: cases.map(([p]) => p).join("\n") + "\n",
    encoding: "utf8",
  }).trim().split("\n");
  for (const [i, [path, expected]] of cases.entries()) {
    assert.equal(out[i], `${path} ${expected}`, path);
  }
  const stationPionFiles = inputsIn(tree(root), inputsOf("station-pion"));
  assert.ok(stationPionFiles, "expected station-pion inputs from git tree");
  assert.equal(
    stationPionFiles.some(([f]) => f === "pion/station-main/packages/station_replica/scripts/sfb1-interop.mjs"),
    false,
    "sfb1-interop.mjs test script must be excluded from station-pion inputs",
  );
});

test("native.ts status uses GraphQL publishedNames with zero REST calls when GH_TOKEN is set", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "native-status-gql-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const requests = join(dir, "requests"), preload = join(dir, "preload.mjs");
  writeFileSync(preload, `
    import { appendFileSync } from 'node:fs';
    globalThis.fetch = async (at, init = {}) => {
      const url = new URL(at);
      appendFileSync(${JSON.stringify(requests)}, url.hostname + ' ' + url.pathname + '\\n');
      if (url.hostname === 'api.github.com' && url.pathname === '/graphql') {
        const { variables } = JSON.parse(String(init.body || '{}'));
        const release = {};
        for (const [k, v] of Object.entries(variables || {})) {
          if (!/^n\\d+$/.test(k)) continue;
          const idx = k.slice(1);
          release['a' + idx] = { nodes: String(v).startsWith('mesh-linux-x64-') ? [{ name: v }] : [] };
        }
        return Response.json({ data: { repository: { release } } });
      }
      throw new Error('unexpected REST request ' + at);
    };
  `);
  const run = spawnSync(process.execPath, ["--import", preload, join(root, "scripts/native.ts"), "status"], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      STILLFAIL_NATIVE_RETRY_MS: "0",
      STILLFAIL_DIRECT_DNS: "",
      STILLFAIL_NATIVE_REPO: "AFK-surf/monoid",
      STILLFAIL_NATIVE_RELEASE: "native-artifacts",
      STILLFAIL_NATIVE_GITHUB_API: "https://api.github.com",
      GH_TOKEN: "native-test-token",
      GITHUB_TOKEN: "",
    },
  });
  assert.equal(run.status, 0, run.stderr);
  const asked = readFileSync(requests, "utf8").split("\n").filter(Boolean);
  assert.ok(asked.length >= 1, "expected at least one GraphQL batch");
  assert.ok(asked.every((r) => r === "api.github.com /graphql"), asked.join("\n"));
  assert.match(run.stdout, /^mesh\s+linux-x64\s+\S+\s+\S+\s+published$/m);
});

test("acquire-shell-station.sh skips /artifacts while queued and restores once in_progress", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "acquire-shell-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin"), inbox = join(dir, "runner-temp"), calls = join(dir, "calls.log"), tickFile = join(dir, "tick"), githubEnv = join(dir, "github-env");
  mkdirSync(bin, { recursive: true });
  mkdirSync(inbox, { recursive: true });
  writeFileSync(tickFile, "0");
  writeFileSync(githubEnv, "");
  const realNode = process.execPath;
  const assetName = `shell-station-linux-x64-${key("shell-station", "linux-x64")}.tar.gz`;
  writeFileSync(join(bin, "node"), `#!/usr/bin/env bash
if [ "$1" = "scripts/native.ts" ] && [ "$2" = "key" ]; then
  echo "${key("shell-station", "linux-x64")}"
  exit 0
fi
if [ "$1" = "scripts/native.ts" ] && [ "$2" = "missing" ]; then
  echo "shell-station:linux-x64"
  exit 0
fi
if [ "$1" = "scripts/native-handoff.mjs" ] && [ "$2" = "get" ]; then
  touch "$3/${assetName}"
  exit 0
fi
exec "${realNode}" "$@"
`);
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${calls}"
if [ "$1" = "api" ]; then
  case "$2" in
    *pipeline.yml/runs*) echo "999999" ;;
    *actions/runs/999999/jobs*)
      n=$(cat "${tickFile}")
      n=$((n + 1))
      echo "$n" > "${tickFile}"
      if [ "$n" -eq 1 ]; then echo "queued "; else echo "in_progress "; fi
      ;;
    *actions/runs/999999/artifacts*)
      echo "natives-linux-x64-shell-deadbeef"
      ;;
  esac
  exit 0
fi
if [ "$1" = "run" ] && [ "$2" = "download" ]; then
  exit 0
fi
exit 1
`);
  chmodSync(join(bin, "node"), 0o755);
  chmodSync(join(bin, "gh"), 0o755);
  const run = spawnSync("bash", [join(root, "scripts/acquire-shell-station.sh"), "linux-x64", "10"], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      JOB_END: String(Math.floor(Date.now() / 1000) + 120),
      RUNNER_TEMP: inbox,
      GITHUB_ENV: githubEnv,
      GITHUB_REPOSITORY: "AFK-surf/monoid",
      GITHUB_REF: "refs/heads/feat/test",
      GITHUB_SHA: "deadbeef",
      GH_TOKEN: "test-token",
      ACQUIRE_POLL_SLEEP: "0",
    },
  });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  assert.equal(readFileSync(githubEnv, "utf8").trim(), `STILLFAIL_NATIVE_INBOX=${inbox}/natives`);
  const log = readFileSync(calls, "utf8").split("\n").filter(Boolean);
  // First tick was queued -> /artifacts must NOT be polled until tick 2 (in_progress).
  assert.equal(log.filter((l) => l.includes("/jobs")).length, 2, log.join("\n"));
  assert.equal(log.filter((l) => l.includes("/artifacts")).length, 1, log.join("\n"));
});
