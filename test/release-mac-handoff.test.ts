import assert from "node:assert/strict";
import { execFile, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

// One hosted macos-26 Mac (desktop) signs and notarizes still.fail's and monoid's beta Mac apps at once from
// desktop-build's unsigned bundle, in one keychain opened once; each bucket's token reaches its own put alone, and
// monoid's feed is handed to monoid-desktop-put on Linux for its deltas after release-put.sh --files.
const jobOf = (workflow: string, name: string) =>
  workflow.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [\\w-]+:\\n)`, "m"))?.[1];
const stepOf = (job: string, start: RegExp) => {
  const at = job.search(start);
  if (at < 0) return "";
  const rest = job.slice(at);
  const next = rest.slice(1).search(/\n      - /);
  return next < 0 ? rest : rest.slice(0, next + 2);
};

test("desktop signs still.fail's and monoid's beta Mac apps on one macos-26 Mac and hands monoid's off after --files", (t) => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const workflow = readFileSync(join(root, ".github/workflows/pipeline.yml"), "utf8");
  const desktop = jobOf(workflow, "desktop");
  const monoidDesktopPut = jobOf(workflow, "monoid-desktop-put");
  assert.ok(desktop, "desktop job is present");
  assert.ok(monoidDesktopPut, "monoid-desktop-put job is present");
  assert.equal(/^  monoid-desktop:\n/m.test(workflow), false, "no second hosted Mac job queued for monoid's Mac app");
  const signers = workflow.split(/^(?=  [\w-]+:\n)/m).filter((job) => /^ {4}runs-on: macos-26$/m.test(job) && job.includes("release-desktop"));
  assert.deepEqual(signers.map((job) => /[\w-]+/.exec(job)![0]), ["desktop"], "one macos-26 job signs the beta Mac apps");
  assert.equal(/needs\.monoid-desktop\b(?!-)/.test(workflow), false, "nothing waits on a monoid-desktop job");
  // The run's timing is measured after it ends, of every job it ran, monoid-desktop-put's too (pipeline-after.yml).
  assert.equal(/^  timing:\n/m.test(workflow), false, "timing is not a job of the pipeline");
  assert.equal(/^  monoid-desktop:\n/m.test(workflow), false, "the removed monoid-desktop stays removed");

  // desktop depends on desktop-build alone, on macos-26, and consumes mac-unsigned-<sha>.
  assert.match(desktop, /needs: \[plan, desktop-build\]/);
  assert.match(desktop, /runs-on: macos-26\n/);
  assert.match(desktop, /timeout-minutes: 5\n/);
  assert.ok(desktop.includes('echo "JOB_END=$(( now + 5 * 60 - 5 ))" >> "$GITHUB_ENV"'));
  assert.ok(desktop.includes('echo "STILLFAIL_NOTARY_UNTIL=$(( now + 5 * 60 - 5 - 45 ))" >> "$GITHUB_ENV"'));
  assert.match(desktop, /name: mac-unsigned-\$\{\{ github\.sha \}\}/);
  assert.match(desktop, /\/\.github\/release-desktop-both\.sh\n/, "desktop's sparse checkout has the pair's script");
  // Every file of the repository mac-app.sh signs with: one the sparse checkout lacks fails only on main.
  const signing = /\nsign\(\) \{\n([\s\S]*?)\n\}\n/.exec(readFileSync(join(root, "pion/app/scripts/mac-app.sh"), "utf8"))?.[1] ?? "";
  const signedWith = [...signing.matchAll(/"\$SF_SRC(\/[^"]+)"/g)].map((m) => m[1]!);
  const had = [...desktop.matchAll(/^ {12}(\/\S+)$/gm)].map((m) => m[1]!);
  assert.ok(signedWith.includes("/station/native/helper/entitlements.plist"), "the Helper is signed with its entitlements");
  for (const file of signedWith) {
    assert.ok(had.some((h) => h === file || (h.endsWith("/") && file.startsWith(h))), `desktop's sparse checkout has ${file}`);
  }
  assert.match(desktop, /outputs:\n\s+hand: \$\{\{ steps\.hand\.outputs\.key \}\}\n\s+monoid_hand: \$\{\{ steps\.hand\.outputs\.monoid_key \}\}/);
  assert.equal(desktop.includes("name: mac-beta-${{ github.sha }}"), false, "desktop no longer uploads redundant signed mac-beta artifact");

  assert.ok(desktop.includes('echo "SF_MAC_DMG_BG_CACHE_DIR=$RUNNER_TEMP/dmg-bg-cache" >> "$GITHUB_ENV"'));
  const restore = stepOf(desktop, /- uses: actions\/cache\/restore@v6/);
  const save = stepOf(desktop, /- uses: actions\/cache\/save@v6/);
  for (const step of [restore, save]) {
    assert.ok(step.includes("path: ${{ runner.temp }}/dmg-bg-cache"));
    assert.ok(step.includes("key: app-mac-dmg-bg-v1-${{ hashFiles('pion/app/scripts/mac-dmg-bg.swift') }}"));
  }
  assert.match(restore, /id: dmg-bg/);
  assert.ok(save.includes("continue-on-error: true"));
  assert.ok(save.includes("if: github.ref == 'refs/heads/main' && steps.dmg-bg.outputs.cache-hit != 'true'"));
  assert.ok(desktop.lastIndexOf("actions/checkout@") < desktop.indexOf(restore));
  assert.ok(desktop.indexOf(restore) < desktop.indexOf("mac_signing.py run") && desktop.indexOf(save) > desktop.indexOf("sh scripts/release.sh --beta desktop"));

  // One keychain opened once around both, with the signing secrets alone: no Cloudflare token.
  const sign = stepOf(desktop, /- name: Sign and notarize the beta Mac app \(and monoid's beside it\)/);
  assert.ok(sign, "signing step present");
  assert.match(sign, /if: github\.ref == 'refs\/heads\/main'/);
  assert.match(sign, /run: python3 \.github\/mac_signing\.py run -- sh \.github\/release-desktop-both\.sh "\$RUNNER_TEMP\/release" "\$RUNNER_TEMP\/monoid"\n/);
  assert.equal(sign.match(/mac_signing\.py run/g)?.length, 1, "the keychain is opened once");
  assert.match(sign, /MONOID_CI: \$\{\{ vars\.MONOID_CI \}\}/);
  for (const secret of ["MACOS_DEVELOPER_ID_KEYCHAIN_B64_1", "MACOS_DEVELOPER_ID_KEYCHAIN_B64_2", "KEYCHAIN_PASSWORD_AFK", "RELEASE_SIGNING_KEY"]) {
    assert.match(sign, new RegExp(`${secret}: \\$\\{\\{ secrets\\.${secret} \\}\\}`), `signing step has ${secret}`);
  }
  assert.match(sign, /STILLFAIL_DELTAS_OUT: \$\{\{ runner\.temp \}\}\/deltas-mac/);
  assert.equal(/CLOUDFLARE/.test(sign), false, "no Cloudflare token reaches signing");

  // Parallel tail put+hand: signing above stays token-free; here each brand's subshell clears the other bucket's token
  // before invoking release-put.sh, runs --files before --hand, and monoid's errors never fail desktop.
  const secretsOf = (step: string) => [...step.matchAll(/secrets\.(\w+)/g)].map((m) => m[1]);
  const hand = stepOf(desktop, /- id: hand\n/);
  assert.ok(hand, "combined parallel put and hand step present");
  assert.equal(stepOf(desktop, /- id: monoid-hand\n/), "", "separate serial monoid-hand step removed");
  assert.deepEqual(secretsOf(hand), ["CLOUDFLARE_API_TOKEN", "MONOID_CLOUDFLARE_API_TOKEN"]);
  assert.match(hand, /MONOID_CLOUDFLARE_API_TOKEN: \$\{\{ vars\.MONOID_CI == 'on' && secrets\.MONOID_CLOUDFLARE_API_TOKEN \|\| '' \}\}/);
  assert.match(hand, /unset MONOID_CLOUDFLARE_API_TOKEN\n\s+build=\$STILLFAIL_BUILD/);
  assert.match(hand, /CLOUDFLARE_API_TOKEN="\$\{MONOID_CLOUDFLARE_API_TOKEN:-\}"\n\s+export CLOUDFLARE_API_TOKEN\n\s+unset MONOID_CLOUDFLARE_API_TOKEN/);
  assert.match(hand, /if \[ "\$RUNNER_ENVIRONMENT" = "self-hosted" \]; then\n +export STILLFAIL_RELEASE_CACHE_KEY="desktop\/stillfail-beta-0\.1\.\$build-arm64-mac\.zip"\n +export STILLFAIL_RELEASE_CACHE_SOURCE=.*\n +fi\n +sh scripts\/release-put\.sh --files/);
  assert.equal(hand.match(/STILLFAIL_RELEASE_CACHE_/g)?.length, 2);
  assert.match(hand, /STILLFAIL_RELEASE_CACHE_SOURCE="\$GITHUB_WORKSPACE\/pion\/app\/out\/mac\/stillfail-beta-\$build-arm64-mac\.zip"/,
    "still.fail's archive stays at the default out/mac");
  assert.match(hand, /\[ -f "\$RUNNER_TEMP\/monoid\/mac\/beta\/latest\.json" \] \|\| \{[^}]*exit 0; \}/);
  assert.match(hand, /if ! sh scripts\/release-put\.sh --files "\$RUNNER_TEMP\/monoid"; then[\s\S]*::warning::[\s\S]*rm -rf "\$RUNNER_TEMP\/monoid"/);
  assert.match(hand, /if ! sh scripts\/release-put\.sh --hand "\$RUNNER_TEMP\/monoid"[\s\S]*::warning::[\s\S]*exit 0\n\s+fi\n\s+cat "\$RUNNER_TEMP\/monoid-hand\.out"\n\s+tail -1 "\$RUNNER_TEMP\/monoid-hand\.out" > "\$RUNNER_TEMP\/monoid-hand\.key"/);
  assert.ok(hand.indexOf("mac_signing.py") < 0, "signing stays in its own step");

  // Run the actual desktop hand step script over a stub release-put.sh: proves parallel overlap, strict per-subshell
  // token isolation, monoid failure isolation (incl. failed --hand after stdout), still.fail failure propagation, and
  // MONOID_CI != on skip behavior.
  const handScript = hand.match(/run: \|\n([\s\S]*)$/)?.[1]?.replace(/^          /gm, "");
  assert.ok(handScript, "extracted desktop hand run script");
  const runHand = (opts: {
    monoidCi: string;
    runnerEnv?: string;
    withMonoidFeed?: boolean;
    failSfFiles?: boolean;
    failMonoidFiles?: boolean;
    failMonoidHand?: boolean;
    emptyMonoidHand?: boolean;
    syncBarrier?: boolean;
    deltas?: "ok" | "upload-fail" | "missing-file" | "wrong-build";
    syncDeltasBarrier?: boolean;
  }) => {
    const d = mkdtempSync(join(tmpdir(), "desktop-hand-test-"));
    t.after(() => rmSync(d, { recursive: true, force: true }));
    const runnerTemp = join(d, "temp");
    const scripts = join(d, "scripts");
    const ghOut = join(d, "github_output");
    const calls = join(d, "calls.log");
    const sfReady = join(d, "sf.fifo");
    const monoidReady = join(d, "monoid.fifo");
    mkdirSync(join(runnerTemp, "release", "mac", "beta"), { recursive: true });
    mkdirSync(join(runnerTemp, "monoid", "mac", "beta"), { recursive: true });
    mkdirSync(scripts, { recursive: true });
    const origFeed = { versionCode: 42, file: "desktop/stillfail-beta-0.1.42-arm64-mac.zip", sha256: "a".repeat(64), size: 100 };
    writeFileSync(join(runnerTemp, "release", "mac", "beta", "latest.json"), `${JSON.stringify(origFeed)}\n`);
    if (opts.withMonoidFeed !== false) {
      writeFileSync(join(runnerTemp, "monoid", "mac", "beta", "latest.json"), '{"v":1}\n');
    }
    const deltaRel = "desktop/stillfail-beta-0.1.42-arm64-mac.zip.from-41.delta";
    const amendedFeed = {
      ...origFeed,
      ...(opts.deltas === "wrong-build" ? { versionCode: 41 } : {}),
      raw: { sha256: "b".repeat(64), size: 200 },
      deltas: [{ from: 41, file: deltaRel, sha256: "c".repeat(64), size: 10 }],
    };
    if (opts.deltas) {
      mkdirSync(join(runnerTemp, "deltas-mac", "mac", "beta"), { recursive: true });
      writeFileSync(join(runnerTemp, "deltas-mac", "mac", "beta", "latest.json"), `${JSON.stringify(amendedFeed)}\n`);
      if (opts.deltas !== "missing-file") {
        mkdirSync(join(runnerTemp, "deltas-mac", "desktop"), { recursive: true });
        writeFileSync(join(runnerTemp, "deltas-mac", deltaRel), "delta-bytes");
      }
    }
    const deltasReady = join(d, "deltas.fifo");
    if (opts.syncDeltasBarrier) {
      spawnSync("mkfifo", [sfReady, deltasReady]);
    }
    writeFileSync(ghOut, "");
    if (opts.syncBarrier) {
      spawnSync("mkfifo", [sfReady, monoidReady]);
    }
    writeFileSync(join(scripts, "release-put.sh"), `#!/bin/sh
set -eu
mode="$1"
dir="$2"
brand=sf
case "$dir" in */monoid) brand=monoid ;; */deltas-mac) brand=deltas ;; esac
echo "$brand $mode cf=\${CLOUDFLARE_API_TOKEN:-EMPTY} monoid_var=\${MONOID_CLOUDFLARE_API_TOKEN:-UNSET} cache=\${STILLFAIL_RELEASE_CACHE_KEY:-NONE}" >> "$CALLS_LOG"
if [ "$mode" = "--files" ] && [ "\${SYNC_BARRIER:-0}" = "1" ]; then
  exec 3<>"$SF_FIFO"
  exec 4<>"$MONOID_FIFO"
  if [ "$brand" = "sf" ]; then
    printf 'go\\n' >&3
    IFS= read -r _ <&4
  elif [ "$brand" = "monoid" ]; then
    printf 'go\\n' >&4
    IFS= read -r _ <&3
  fi
fi
if [ "$mode" = "--files" ] && [ "\${SYNC_DELTAS_BARRIER:-0}" = "1" ]; then
  exec 3<>"$SF_FIFO"
  exec 5<>"$DELTAS_FIFO"
  if [ "$brand" = "sf" ]; then
    printf 'go\\n' >&3
    IFS= read -r _ <&5
  elif [ "$brand" = "deltas" ]; then
    printf 'go\\n' >&5
    IFS= read -r _ <&3
  fi
fi
if [ "$brand" = "deltas" ] && [ "$mode" = "--files" ]; then
  if [ "\${FAIL_DELTA_FILES:-0}" = "1" ]; then exit 6; fi
  find "$dir" -type f -name '*.delta' -delete
fi
if [ "$brand" = "sf" ] && [ "$mode" = "--files" ] && [ "\${FAIL_SF_FILES:-0}" = "1" ]; then exit 7; fi
if [ "$brand" = "monoid" ] && [ "$mode" = "--files" ] && [ "\${FAIL_MONOID_FILES:-0}" = "1" ]; then exit 8; fi
if [ "$brand" = "monoid" ] && [ "$mode" = "--hand" ] && [ "\${FAIL_MONOID_HAND:-0}" = "1" ]; then
  echo "handoff/bogus-monoid-key"
  exit 9
fi
if [ "$brand" = "monoid" ] && [ "$mode" = "--hand" ] && [ "\${EMPTY_MONOID_HAND:-0}" = "1" ]; then
  printf '\\n'
  exit 0
fi
if [ "$mode" = "--hand" ]; then
  echo "handoff/$brand-key"
fi
`);
    chmodSync(join(scripts, "release-put.sh"), 0o755);
    const res = spawnSync("sh", ["-c", handScript], {
      cwd: d,
      encoding: "utf8",
      timeout: 5000,
      env: {
        ...process.env,
        RUNNER_TEMP: runnerTemp,
        GITHUB_OUTPUT: ghOut,
        GITHUB_WORKSPACE: join(d, "ws"),
        STILLFAIL_BUILD: "42",
        RUNNER_ENVIRONMENT: opts.runnerEnv ?? "github-hosted",
        MONOID_CI: opts.monoidCi,
        CLOUDFLARE_API_TOKEN: "sf-tok",
        MONOID_CLOUDFLARE_API_TOKEN: opts.monoidCi === "on" ? "monoid-tok" : "",
        CALLS_LOG: calls,
        SF_FIFO: sfReady,
        MONOID_FIFO: monoidReady,
        SYNC_BARRIER: opts.syncBarrier ? "1" : "0",
        SYNC_DELTAS_BARRIER: opts.syncDeltasBarrier ? "1" : "0",
        DELTAS_FIFO: deltasReady,
        FAIL_DELTA_FILES: opts.deltas === "upload-fail" ? "1" : "0",
        FAIL_SF_FILES: opts.failSfFiles ? "1" : "0",
        FAIL_MONOID_FILES: opts.failMonoidFiles ? "1" : "0",
        FAIL_MONOID_HAND: opts.failMonoidHand ? "1" : "0",
        EMPTY_MONOID_HAND: opts.emptyMonoidHand ? "1" : "0",
      },
    });
    return {
      status: res.status,
      stdout: res.stdout,
      stderr: res.stderr,
      output: readFileSync(ghOut, "utf8"),
      calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [],
      monoidDirExists: existsSync(join(runnerTemp, "monoid")),
      deltasDirExists: existsSync(join(runnerTemp, "deltas-mac")),
      sfFeed: JSON.parse(readFileSync(join(runnerTemp, "release", "mac", "beta", "latest.json"), "utf8")),
    };
  };

  const parallel = runHand({ monoidCi: "on", runnerEnv: "self-hosted", syncBarrier: true });
  assert.equal(parallel.status, 0, parallel.stdout + parallel.stderr);
  assert.equal(parallel.output, "key=handoff/sf-key\nmonoid_key=handoff/monoid-key\n");
  assert.ok(parallel.calls.includes("sf --files cf=sf-tok monoid_var=UNSET cache=desktop/stillfail-beta-0.1.42-arm64-mac.zip"));
  assert.ok(parallel.calls.includes("sf --hand cf=sf-tok monoid_var=UNSET cache=desktop/stillfail-beta-0.1.42-arm64-mac.zip"));
  assert.ok(parallel.calls.includes("monoid --files cf=monoid-tok monoid_var=UNSET cache=NONE"));
  assert.ok(parallel.calls.includes("monoid --hand cf=monoid-tok monoid_var=UNSET cache=NONE"));
  assert.ok(parallel.calls.findIndex((l) => l.startsWith("sf --files")) < parallel.calls.findIndex((l) => l.startsWith("sf --hand")));
  assert.ok(parallel.calls.findIndex((l) => l.startsWith("monoid --files")) < parallel.calls.findIndex((l) => l.startsWith("monoid --hand")));

  const monoidPutFail = runHand({ monoidCi: "on", failMonoidFiles: true });
  assert.equal(monoidPutFail.status, 0, monoidPutFail.stdout + monoidPutFail.stderr);
  assert.equal(monoidPutFail.output, "key=handoff/sf-key\n");
  assert.equal(monoidPutFail.monoidDirExists, false);
  assert.match(monoidPutFail.stdout, /::warning::monoid's beta Mac app's files were not put/);

  const monoidHandFail = runHand({ monoidCi: "on", failMonoidHand: true });
  assert.equal(monoidHandFail.status, 0, monoidHandFail.stdout + monoidHandFail.stderr);
  assert.equal(monoidHandFail.output, "key=handoff/sf-key\n");
  assert.match(monoidHandFail.stdout, /::warning::monoid's beta Mac app's feed was not handed over/);

  const monoidHandBlank = runHand({ monoidCi: "on", emptyMonoidHand: true });
  assert.equal(monoidHandBlank.status, 0, monoidHandBlank.stdout + monoidHandBlank.stderr);
  assert.equal(monoidHandBlank.output, "key=handoff/sf-key\n");

  const sfFail = runHand({ monoidCi: "on", failSfFiles: true });
  assert.equal(sfFail.status, 7);
  assert.equal(sfFail.output, "");
  assert.ok(sfFail.calls.some((l) => l.startsWith("monoid --hand")), "waits for monoid subshell before exiting");

  const monoidOff = runHand({ monoidCi: "off" });
  assert.equal(monoidOff.status, 0, monoidOff.stdout + monoidOff.stderr);
  assert.equal(monoidOff.output, "key=handoff/sf-key\n");
  assert.equal(monoidOff.calls.some((l) => l.startsWith("monoid ")), false);

  const deltasOk = runHand({ monoidCi: "off", runnerEnv: "self-hosted", deltas: "ok", syncDeltasBarrier: true });
  assert.equal(deltasOk.status, 0, deltasOk.stdout + deltasOk.stderr);
  assert.equal(deltasOk.deltasDirExists, false);
  assert.ok(deltasOk.calls.includes("deltas --files cf=sf-tok monoid_var=UNSET cache=NONE"));
  assert.equal(deltasOk.sfFeed.deltas?.length, 1);
  assert.equal(deltasOk.sfFeed.raw?.size, 200);

  const deltasUploadFail = runHand({ monoidCi: "off", deltas: "upload-fail" });
  assert.equal(deltasUploadFail.status, 0, deltasUploadFail.stdout + deltasUploadFail.stderr);
  assert.equal(deltasUploadFail.deltasDirExists, false);
  assert.equal(deltasUploadFail.sfFeed.deltas, undefined);
  assert.equal(deltasUploadFail.sfFeed.raw, undefined);
  assert.match(deltasUploadFail.stdout, /::warning::still\.fail's beta Mac deltas were not all uploaded/);

  const deltasMissing = runHand({ monoidCi: "off", deltas: "missing-file" });
  assert.equal(deltasMissing.status, 0, deltasMissing.stdout + deltasMissing.stderr);
  assert.equal(deltasMissing.deltasDirExists, false);
  assert.equal(deltasMissing.calls.some((l) => l.startsWith("deltas ")), false);
  assert.equal(deltasMissing.sfFeed.deltas, undefined);
  assert.match(deltasMissing.stdout, /::warning::still\.fail's beta Mac deltas were incomplete/);

  const deltasWrongBuild = runHand({ monoidCi: "off", deltas: "wrong-build" });
  assert.equal(deltasWrongBuild.status, 0, deltasWrongBuild.stdout + deltasWrongBuild.stderr);
  assert.equal(deltasWrongBuild.deltasDirExists, false);
  assert.equal(deltasWrongBuild.calls.some((l) => l.startsWith("deltas ")), false);
  assert.equal(deltasWrongBuild.sfFeed.deltas, undefined);

  // monoid-desktop-put takes desktop's monoid_hand and runs deltas on ubuntu-24.04.
  assert.match(monoidDesktopPut, /runs-on: ubuntu-24\.04/);
  assert.match(monoidDesktopPut, /needs: \[plan, desktop\]/);
  assert.match(monoidDesktopPut, /needs\.desktop\.result == 'success' && needs\.desktop\.outputs\.monoid_hand != ''/);
  assert.match(monoidDesktopPut, /HANDED: \$\{\{ needs\.desktop\.outputs\.monoid_hand \}\}/);
  assert.deepEqual(secretsOf(monoidDesktopPut), ["MONOID_CLOUDFLARE_API_TOKEN"]);
  assert.match(monoidDesktopPut, /release-deltas\.ts/);

  // release-put.sh --files uploads the signed archive and removes the local staging copy while leaving feeds for --hand.
  const tmp = mkdtempSync(join(tmpdir(), "release-mac-handoff-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const bin = join(tmp, "bin"), release = join(tmp, "release"), bucket = join(tmp, "bucket");
  mkdirSync(bin);
  mkdirSync(join(release, "desktop"), { recursive: true });
  mkdirSync(join(release, "mac", "beta"), { recursive: true });
  writeFileSync(join(bin, "curl"), `#!/bin/sh
set -e
out= upload= status=
while [ "$#" -gt 0 ]; do
  case "$1" in -o) shift; out=$1 ;; -T) shift; upload=$1 ;; -w) shift; status=$1 ;; esac
  shift
done
if [ -n "$upload" ]; then
  cp "$upload" "$FAKE_OBJECT"
elif [ -f "$FAKE_OBJECT" ]; then
  cp "$FAKE_OBJECT" "$out"
else
  printf 404
  exit 0
fi
[ -z "$status" ] || printf 200
`);
  chmodSync(join(bin, "curl"), 0o755);
  const archive = join(release, "desktop", "monoid-beta-0.1.123-arm64-mac.zip");
  const feed = join(release, "mac", "beta", "latest.json");
  writeFileSync(archive, "signed archive");
  writeFileSync(feed, '{"versionCode":123}\n');
  const result = spawnSync("sh", [join(root, "scripts/release-put.sh"), "--files", release], {
    cwd: root, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`,
      CLOUDFLARE_API_TOKEN: "fake", CLOUDFLARE_ACCOUNT_ID: "fake", STILLFAIL_DIRECT_DNS: "", FAKE_OBJECT: bucket },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(bucket, "utf8"), "signed archive");
  assert.equal(existsSync(archive), false);
  assert.equal(existsSync(feed), true, "feed stays for --hand");
});

// The pair run for real (.github/release-desktop-both.sh and .github/release-desktop.sh) over a stand-in release.sh:
// both made at once inside one keychain (no nested mac_signing.py), monoid's in its own STILLFAIL_MAC_OUT/STILLFAIL_CACHE,
// monoid's failure never changing still.fail's exit, still.fail's failure still waiting for
// monoid's (the keychain goes as the pair returns). Ordered by a FIFO, not by time.
test("release-desktop-both.sh signs both in one keychain, isolates monoid's files and never lets monoid fail or outlast still.fail", { timeout: 90_000 }, async (t) => {
  const source = fileURLToPath(new URL("..", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "release-desktop-both-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of [".github", "scripts", "bin"]) mkdirSync(join(dir, name));
  for (const name of [".github/release-desktop.sh", ".github/release-desktop-both.sh"]) copyFileSync(join(source, name), join(dir, name));
  mkdirSync(join(dir, "pion/app/scripts"), { recursive: true });
  writeFileSync(join(dir, "pion/app/scripts/mac-dmg.sh"), `set -eu
[ "$1" = --render-bg ] && [ "$2" = "$SF_MAC_DMG_BG_CACHE_DIR" ] || exit 2
mkdir "$2"
echo ready > "$2/background"
`);
  for (const name of ["swift", "tiffutil"]) writeFileSync(join(dir, "bin", name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  // (a nested mac_signing.py run would wait on the lock the outer one holds: never called inside it)
  writeFileSync(join(dir, "bin/python3"), "#!/bin/sh\necho \"python3 $*\" >> \"$CALLS\"\nexit 97\n");
  writeFileSync(join(dir, "bin/pnpm"), "#!/bin/sh\nexit 42\n");
  writeFileSync(join(dir, "bin/git"), "#!/bin/sh\nprintf '7232\\n'\n");
  for (const name of ["python3", "pnpm", "git"]) chmodSync(join(dir, "bin", name), 0o755);
  writeFileSync(join(dir, "scripts/release.sh"), `#!/bin/sh
set -eu
[ "$MAC_SIGN_IDENTITY" = 'Developer ID Application: test' ]
[ "$STILLFAIL_SIGNING_KEYCHAIN" = "$FAKE_KEYCHAIN" ]
product=stillfail
if [ "$1" = --product ]; then product=$2; shift 2; fi
[ "$1" = --beta ] && [ "$2" = desktop ]
seen="$SEEN/$product"
mkdir -p "$seen"
printf '%s' "\${STILLFAIL_MAC_OUT:-unset}" > "$seen/mac_out"
printf '%s' "\${STILLFAIL_CACHE:-unset}" > "$seen/cache"
printf '%s' "\${SF_MAC_DMG_NOTIFY_FIFO:-unset}" > "$seen/notify_fifo"
printf '%s' "\${SF_MAC_DMG_WAIT_FIFO:-unset}" > "$seen/wait_fifo"
[ "$(cat "$SF_MAC_DMG_BG_CACHE_DIR/background")" = ready ]
# (the bundle and entitlements mac-app.sh writes, where it would write them)
mac=\${STILLFAIL_MAC_OUT:-$FAKE_DEFAULT_MAC}
mkdir -p "$mac"
[ ! -e "$mac/entitlements.plist" ] || { echo "release.sh: $mac/entitlements.plist written by another" >&2; exit 9; }
printf '%s' "$product" > "$mac/entitlements.plist"
if [ "$product" = monoid ]; then
  [ -z "\${ORDER:-}" ] || cat "$ORDER" > /dev/null
  if [ "\${WAIT_GATE_AFTER_ORDER:-}" = 1 ]; then
    IFS= read -r gate_msg < "$SF_MAC_DMG_WAIT_FIFO"
    printf '%s' "$gate_msg" > "$seen/gate_msg"
  fi
  [ "\${FAIL_MONOID:-}" != 1 ] || { echo "monoid: notarytool said Invalid" >&2; exit 4; }
  # (Apple's notary never answering monoid's: a child of its own, as notarytool is, waited on)
  if [ "\${HANG_MONOID:-}" = 1 ]; then echo "monoid: waiting on notarytool"; sleep 600 & echo $! > "$SEEN/hung.pid"; wait; fi
else
  [ -z "\${ORDER:-}" ] || printf go > "$ORDER"
  [ "\${FAIL_STILLFAIL:-}" != 1 ] || { echo "still.fail: notarytool said Invalid" >&2; exit 5; }
fi
mkdir -p "$RELEASE_DIR/desktop" "$RELEASE_DIR/mac/beta"
printf "$product-signed" > "$RELEASE_DIR/desktop/$product-beta-0.1.7232-arm64-mac.zip"
printf "$product-dmg" > "$RELEASE_DIR/desktop/$product-beta-0.1.7232-arm64-mac.dmg"
printf "$product-feed" > "$RELEASE_DIR/mac/beta/latest.json"
[ "$product" != stillfail ] || printf legacy > "$RELEASE_DIR/desktop/stillfail-beta-mac.yml"
`);
  let n = 0;
  const run = async (extra: Record<string, string>, monoidCi = "on") => {
    const at = join(dir, `run-${++n}`);
    const temp = join(at, "temp");
    mkdirSync(temp, { recursive: true });
    const env: Record<string, string> = {
      ...process.env as Record<string, string>, PATH: `${join(dir, "bin")}:${process.env.PATH}`, RUNNER_TEMP: temp,
      MAC_SIGN_IDENTITY: "Developer ID Application: test", STILLFAIL_SIGNING_KEYCHAIN: join(at, "signing.keychain-db"),
      FAKE_KEYCHAIN: join(at, "signing.keychain-db"), STILLFAIL_NOTARY_PROFILE: "notary",
      STILLFAIL_CACHE: join(at, "ci-release"), STILLFAIL_MAC_CACHE: join(at, "ci-mac-cache"),
      FAKE_DEFAULT_MAC: join(at, "pion-app-out-mac"), SEEN: join(at, "seen"), CALLS: join(at, "calls"),
      MONOID_CI: monoidCi, CLOUDFLARE_API_TOKEN: "", ...extra,
    };
    for (const name of ["STILLFAIL_MAC_OUT", "UNSIGNED", "SF_MAC_DMG_BG_CACHE_DIR", "STILLFAIL_SKIP_DMG", "SF_MAC_DMG_NOTIFY_FIFO", "SF_MAC_DMG_WAIT_FIFO"]) delete env[name];
    const result = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      execFile("sh", [".github/release-desktop-both.sh", join(temp, "release"), join(temp, "monoid")],
        { cwd: dir, encoding: "utf8", env, timeout: 30_000 },
        (err, stdout, stderr) => {
          const code = err && typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : err ? 1 : 0;
          resolve({ status: code, stdout, stderr });
        });
    });
    const seen = (product: string, what: string) => readFileSync(join(at, "seen", product, what), "utf8");
    return { at, temp, result, seen, out: (path: string) => join(temp, path) };
  };

  const fifo = join(dir, "order");
  assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
  const t0 = Date.now();
  const [both, monoidFailed, stillfailFailed, hung, alone] = await Promise.all([
    run({}),
    run({ FAIL_MONOID: "1" }),
    run({ FAIL_STILLFAIL: "1", ORDER: fifo, WAIT_GATE_AFTER_ORDER: "1" }),
    run({ HANG_MONOID: "1", MONOID_BUDGET_S: "2", MONOID_GRACE_S: "2" }),
    run({}, "off"),
  ]);
  const hungMs = Date.now() - t0;

  // Both made, each its own files.
  assert.equal(both.result.status, 0, both.result.stdout + both.result.stderr);
  assert.equal(existsSync(join(both.at, "calls")), false, "mac_signing.py is not run again inside the open keychain");
  assert.equal(readFileSync(both.out("release/desktop/stillfail-beta-0.1.7232-arm64-mac.zip"), "utf8"), "stillfail-signed");
  assert.equal(readFileSync(both.out("release/desktop/stillfail-beta-0.1.7232-arm64-mac.dmg"), "utf8"), "stillfail-dmg");
  assert.equal(readFileSync(both.out("release/desktop/stillfail-beta-mac.yml"), "utf8"), "legacy");
  assert.equal(readFileSync(both.out("monoid/desktop/monoid-beta-0.1.7232-arm64-mac.zip"), "utf8"), "monoid-signed");
  assert.equal(readFileSync(both.out("monoid/mac/beta/latest.json"), "utf8"), "monoid-feed");
  assert.equal(existsSync(both.out("monoid/desktop/stillfail-beta-mac.yml")), false);
  assert.equal(both.seen("stillfail", "mac_out"), "unset", "still.fail's app at the default out/mac");
  assert.equal(both.seen("stillfail", "cache"), join(both.at, "ci-release"));
  assert.equal(both.seen("monoid", "mac_out"), both.out("mac-monoid"));
  assert.equal(both.seen("monoid", "cache"), both.out("app-cache-monoid"));
  const bothGate = both.seen("stillfail", "notify_fifo");
  assert.equal(bothGate, both.out("stillfail-dmg-done.fifo"));
  assert.equal(both.seen("stillfail", "wait_fifo"), "unset");
  assert.equal(both.seen("monoid", "wait_fifo"), bothGate);
  assert.equal(both.seen("monoid", "notify_fifo"), "unset");
  assert.equal(existsSync(bothGate), false, "gate FIFO is cleaned up after monoid finishes");
  assert.equal(readFileSync(join(both.at, "pion-app-out-mac/entitlements.plist"), "utf8"), "stillfail");
  assert.equal(readFileSync(both.out("mac-monoid/entitlements.plist"), "utf8"), "monoid");
  assert.match(both.result.stdout, /::group::monoid's beta Mac app/);
  assert.deepEqual(readdirSync(both.temp).filter((f) => f.startsWith("stillfail-release.")), [], "each release-desktop.sh cleans its own");

  // monoid's failure: still.fail's made and exits 0, monoid's out removed, its log printed, a warning.
  assert.equal(monoidFailed.result.status, 0, monoidFailed.result.stdout + monoidFailed.result.stderr);
  assert.equal(readFileSync(monoidFailed.out("release/mac/beta/latest.json"), "utf8"), "stillfail-feed");
  assert.equal(existsSync(monoidFailed.out("monoid")), false, "a failed monoid hands nothing on");
  assert.match(monoidFailed.result.stdout, /monoid: notarytool said Invalid/);
  assert.match(monoidFailed.result.stdout, /::warning::monoid's beta Mac app was not signed and notarized/);
  assert.equal(readFileSync(monoidFailed.out("monoid-desktop.log"), "utf8").includes("notarytool said Invalid"), true);

  // still.fail's failure fails the pair, after monoid's (which waits on still.fail's start through the FIFO) is done.
  assert.notEqual(stillfailFailed.result.status, 0, "still.fail's failure fails the job");
  assert.match(stillfailFailed.result.stdout, /::error::still\.fail's beta Mac app was not signed and notarized/);
  assert.equal(existsSync(stillfailFailed.out("release")), false, "a failed still.fail hands nothing on");
  assert.equal(readFileSync(stillfailFailed.out("monoid/mac/beta/latest.json"), "utf8"), "monoid-feed",
    "monoid's run finished inside the keychain before the pair returned");
  assert.equal(stillfailFailed.seen("monoid", "gate_msg"), "go",
    "still.fail failing early releases the gate FIFO so monoid cannot deadlock");

  // monoid's never ending: stopped within its budget, every process of it gone, still.fail's exit 0 and files whole.
  assert.equal(hung.result.status, 0, hung.result.stdout + hung.result.stderr);
  assert.ok(hungMs < 20_000, `stopped within its budget, not waited for (${hungMs} ms)`);
  assert.equal(readFileSync(hung.out("release/mac/beta/latest.json"), "utf8"), "stillfail-feed");
  assert.equal(existsSync(hung.out("monoid")), false, "a stopped monoid hands nothing on");
  assert.match(hung.result.stdout, /monoid: waiting on notarytool/);
  assert.match(hung.result.stdout, /::warning::monoid's beta Mac app was stopped after \d+ s, not done/);
  const hungPid = Number(readFileSync(join(hung.at, "seen", "hung.pid"), "utf8"));
  assert.throws(() => process.kill(hungPid, 0), "monoid's own child (notarytool's place) is gone before the pair returns");
  assert.equal(existsSync(hung.out("monoid-desktop.status")), false);

  // MONOID_CI off: still.fail's alone, nothing of monoid's.
  assert.equal(alone.result.status, 0, alone.result.stderr);
  assert.equal(alone.seen("stillfail", "notify_fifo"), "unset");
  assert.equal(alone.seen("stillfail", "wait_fifo"), "unset");
  assert.equal(existsSync(join(alone.at, "seen", "monoid")), false);
  assert.equal(existsSync(alone.out("monoid")), false);
  assert.equal(existsSync(alone.out("monoid-desktop.log")), false);
});

// mac-app.sh, beta.sh and release.sh keep out/mac unless STILLFAIL_MAC_OUT says another directory; mac-dmg.sh verifies with
// retries and writes its background under a name of its own until whole.
test("STILLFAIL_MAC_OUT moves the Mac app's directory and nothing else, and mac-dmg.sh shares no temporary file", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const macApp = readFileSync(join(root, "pion/app/scripts/mac-app.sh"), "utf8");
  const beta = readFileSync(join(root, "pion/app/scripts/beta.sh"), "utf8");
  const release = readFileSync(join(root, "scripts/release.sh"), "utf8");
  const dmg = readFileSync(join(root, "pion/app/scripts/mac-dmg.sh"), "utf8");
  const both = readFileSync(join(root, ".github/release-desktop-both.sh"), "utf8");
  assert.match(both, /export SF_MAC_DMG_BG_CACHE_DIR=.*\$tmp\/dmg-bg-cache[\s\S]*--render-bg "\$SF_MAC_DMG_BG_CACHE_DIR"[\s\S]*exec nice -n 10 sh \.github\/release-desktop\.sh --product monoid/);
  assert.match(both, /MONOID_BUDGET_S:-235/);
  assert.equal(release.match(/SF_MAC_DMG_SKIP_PRE_VERIFY=/g)?.length, 1);
  assert.match(release, /\[ -n "\$\{STILLFAIL_SKIP_DMG:-\}" \] \|\| skip_pre_verify=1\n +SF_MAC_DMG_SKIP_PRE_VERIFY=\$skip_pre_verify .*\n +bash .*beta\.sh" mac/);
  assert.ok(release.includes('[ -n "${STILLFAIL_SKIP_DMG:-}" ] || [ -f "$app_dmg" ] ||'));
  assert.match(release, /hdiutil verify "\$app_dmg"[\s\S]*codesign --verify --verbose=2 "\$app_dmg"[\s\S]*TeamIdentifier[\s\S]*spctl --assess --type open/);
  assert.match(macApp, /mkfifo "\$zip_gate"[^]*exec 7<>"\$zip_gate"[^]*IFS= read -r _ <&7[^]*exec 7<&-[^]*ditto -c /);
  assert.match(macApp, /SF_MAC_DMG_COMPRESS_DONE_FIFO="\$zip_gate" .*mac-dmg\.sh".*\n +printf 'go\\n' >&7/);
  assert.match(dmg, /cleanup\(\) \{\n +signal_compress_done/);
  assert.match(dmg, /codesign --verify --verbose=2 "\$DMG_OUT".*\nsignal_compress_done[^]*mac_signing\.py" notarize/);
  assert.doesNotMatch(dmg, /^\s*sync\s*$/m);
  assert.match(macApp, /ditto -c .*\n +\) &\n +zip_pid=\$![\s\S]*mac-dmg\.sh" .*\|\| dmg_status=\$\?[\s\S]*--no-staple \|\| dmg_status=\$\?[\s\S]*wait "\$zip_pid" \|\| zip_status=\$\?/);
  const outLines = macApp.match(/^OUT=\$\{STILLFAIL_MAC_OUT:-\$A\/out\/mac\}\nOUT=\$\{OUT%\/\}\n/m)?.[0];
  const betaLines = beta.match(/^  local macout=\$\{STILLFAIL_MAC_OUT:-\$WORK\/out\/mac\}\n.*\n/m)?.[0];
  assert.ok(outLines && betaLines, "mac-app.sh's OUT and beta.sh's macout read STILLFAIL_MAC_OUT");
  const said = (script: string, env: Record<string, string>) => {
    const r = spawnSync("sh", ["-c", script], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", ...env } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  // (one core, the Pion one's: its app in out/mac, no directory of its own beside it)
  for (const [core, suffix] of [["pion", ""]] as const) {
    assert.equal(said(`${outLines}echo "$OUT"`, { A: "/a", STILLFAIL_CORE: core }), `/a/out/mac${suffix}`);
    assert.equal(said(`${outLines}echo "$OUT"`, { A: "/a", STILLFAIL_CORE: core, STILLFAIL_MAC_OUT: "/t/mac-monoid/" }), `/t/mac-monoid${suffix}`);
    const shell: string = `f() {\n${betaLines}echo "$macout"\n}\nf`;
    assert.equal(said(shell, { WORK: "/a", CORE: core }), `/a/out/mac${suffix}`);
    assert.equal(said(shell, { WORK: "/a", CORE: core, STILLFAIL_MAC_OUT: "/t/mac-monoid" }), `/t/mac-monoid${suffix}`);
  }
  assert.match(release, /macout=\$\{STILLFAIL_MAC_OUT:-\$root\/pion\/app\/out\/mac\}/);
  assert.match(release, /for wait in \$\{SF_MAC_DMG_RETRY_SLEEPS:-2 4 6 8 10\} ""; do\n\s+if hdiutil verify "\$app_dmg" >\/dev\/null; then verified=1; break; fi\n/,
    "release.sh verifies the DMG over mac-dmg.sh's waits");
  assert.match(dmg, /^RETRY_SLEEPS="\$\{SF_MAC_DMG_RETRY_SLEEPS:-2 4 6 8 10\}"$/m, "mac-dmg.sh's waits are release.sh's");
  assert.doesNotMatch(release, /SF_MAC_DMG_LOCK|sf-mac-dmg-hdiutil\.lock|dmg_lock/);
  assert.match(release, /\[ -n "\$verified" \] \|\| .*failed hdiutil verify: not released.*exit 1/);
  assert.match(dmg, /\$\{SF_MAC_DMG_LOCK:-\$\{RUNNER_TEMP:-\$\{TMPDIR:-\/tmp\}\}\/sf-mac-dmg-hdiutil\.lock\}/);
  assert.doesNotMatch(dmg, /-srcfolder/);
  assert.match(dmg, /^retry_hdiutil create .* -type UDIF "\$RW_DMG"$/m);
  assert.match(dmg, /hdiutil attach -readwrite[^]*^: > "\$MOUNT_POINT\/\.metadata_never_index"[^]*^ditto "\$APP_PATH" "\$MOUNT_POINT\/\$APP_BASENAME"[^]*^python3 "\$D\/mac-dmg-layout\.py"/m);
  assert.match(dmg, /^lock_hdiutil$[\s\S]*^detach_image \|\| .*exit 1; \}$[\s\S]*^unlock_hdiutil$[\s\S]*^retry_hdiutil convert "\$RW_DMG" -format ULMO/m);
  assert.equal(/^\s*hdiutil verify "\$app_dmg" >\/dev\/null \|\|/m.test(release), false, "no bare one-try hdiutil verify");
  // (out/.macos-min, shared by every variant, written only by a build of the app, never by `sign` or STILLFAIL_MAC_FROM's renaming)
  assert.match(macApp, /^if \[ "\$\{1:-build\}" != sign \] && \[ -z "\$\{STILLFAIL_MAC_FROM:-\}" \] && \[ "\$\(cat out\/\.macos-min/m);
  assert.equal(macApp.match(/out\/\.macos-min/g)?.length, 2, "out/.macos-min read and written in that one place");
  assert.match(dmg, /retry_hdiutil verify "\$DMG_OUT"/);
  assert.equal(/^\s*hdiutil verify/m.test(dmg), false, "no bare hdiutil verify");
  assert.match(dmg, /-out "\$BG_CACHE\.tmp\.\$\$"/);
  assert.match(dmg, /mv -f "\$BG_CACHE\.tmp\.\$\$" "\$BG_CACHE"/);
  assert.match(dmg, /WORK="\$\(mktemp -d /);
});

test("sign waits for ditto on either notarization path and discards a failed ZIP", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mac-zip-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = readFileSync(new URL("../pion/app/scripts/mac-app.sh", import.meta.url), "utf8");
  const sign = script.match(/^sign\(\) \{[\s\S]*?^\}$/m)?.[0];
  assert.ok(sign);
  // The ZIP worker reports reaching read, then finishing ditto. Hold the helper until both events.
  writeFileSync(join(dir, "mac-dmg.sh"), `set -e
if [ "$SIGNAL" = yes ]; then
  [ -p "$SF_MAC_DMG_COMPRESS_DONE_FIFO" ]
  read -r -t 5 event <&8
  [ "$event" = waiting ] && [ ! -e App.zip ] || exit 21
  echo go > "$SF_MAC_DMG_COMPRESS_DONE_FIFO"
  read -r -t 5 event <&8
  [ "$event" = zipped ] && [ -s App.zip ] || exit 22
fi
exit "$NOTARY"`);
  for (const [skip, notary, zip, signal] of [["", 0, 0, "yes"], ["", 0, 0], ["", 13, 0], ["1", 14, 0], ["", 0, 15], ["1", 14, 15]] as const) {
    const result: SpawnSyncReturns<string> = spawnSync("bash", ["-ec", `
      D=$PWD OUT=$PWD SF_SRC=$PWD NAME=App APPDIR=App.app ZIP=$PWD/App.zip DMG=$PWD/App.dmg
      now() { echo 0; }
      secs() { echo 0; }
      core_of_bundle() { :; }
      skydive_entitlements() { :; }
      codesign() { echo Identifier=App; }
      spctl() { :; }
      python3() { [ "$1" = -c ] || return "$NOTARY"; }
      if [ "$SIGNAL" = yes ]; then
        mkfifo events
        exec 8<>events
        read() { echo waiting >&8; builtin read "$@"; }
      fi
      ditto() {
        echo data > "$ZIP"
        if [ "$SIGNAL" = yes ]; then echo zipped >&8; fi
        return "$ZIP_STATUS"
      }
      ${sign}
      sign
    `], { cwd: dir, timeout: 10_000, encoding: "utf8", env: { PATH: process.env.PATH, STILLFAIL_SKIP_DMG: skip, SIGNAL: signal ?? "no",
      MAC_SIGN_IDENTITY: "Developer ID Application: test", NOTARY: String(notary), ZIP_STATUS: String(zip) } });
    assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith(".zip-go.")), []);
    assert.equal(result.status, zip || notary, result.stderr);
    assert.equal(existsSync(join(dir, "App.zip")), zip === 0);
  }
});

test("desktop-build routes main to Mini1 with R2 --hand and desktop supports --unhand or artifact fallback", (t) => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const workflow = readFileSync(join(root, ".github/workflows/pipeline.yml"), "utf8");
  const desktopBuild = workflow.match(/^  desktop-build:\n([\s\S]*?)(?=^  desktop:\n)/m)?.[1];
  const desktop = workflow.match(/^  desktop:\n([\s\S]*?)(?=^  [\w-]+:\n)/m)?.[1];
  const put = workflow.match(/^  put-mac:\n([\s\S]*?)(?=^  [\w-]+:\n)/m)?.[1];
  const putSteps = workflow.match(/^    steps: &put-steps\n([\s\S]*?)(?=^  [\w-]+:\n)/m)?.[1];
  assert.ok(desktopBuild && desktop && put && putSteps, "desktop-build, desktop, put-mac jobs and put-steps present");

  assert.match(desktopBuild, /rm -f "\$RUNNER_TEMP\/mac-unsigned\/bundle\.zip"\n +\(cd pion\/app\/out\/mac && zip -1 -q -r -y "\$RUNNER_TEMP\/mac-unsigned\/bundle\.zip" youdid\.wtf\.app\) &\n +zip_pid=\$!/);
  assert.match(desktopBuild, /runs-on: \$\{\{ github\.ref == 'refs\/heads\/main' && vars\.MINI1 != 'off' && fromJSON\('\["self-hosted","macos-ci"\]'\) \|\| 'macos-26' \}\}/);
  assert.match(desktopBuild, /outputs:\n\s+hand: \$\{\{ steps\.hand\.outputs\.key \}\}\n\s+hand_sha256: \$\{\{ steps\.hand\.outputs\.sha256 \}\}/);
  assert.match(desktopBuild, /if: runner\.environment == 'self-hosted'\n\s+uses: actions\/checkout@v7\n\s+with:\n\s+fetch-depth: '0'/);
  assert.match(desktopBuild, /if: runner\.environment != 'self-hosted'\n\s+id: checkout\n\s+uses: actions\/checkout@v7\n\s+with:\n\s+sparse-checkout: &pipeline-desktop-build-reuse-paths \|/);
  assert.match(desktopBuild, /sparse-checkout: \*pipeline-desktop-build-reuse-paths/);
  const expand = stepOf(desktopBuild, /- name: Expand sparse checkout for Mac build/);
  assert.match(expand, /if: runner\.environment != 'self-hosted' && steps\.mac-reuse\.outputs\.hit != 'true'\n +timeout-minutes: 1/);
  assert.match(expand, /SPARSE_PATHS: &pipeline-desktop-build-paths \|/);
  assert.match(expand, /bash scripts\/git-sparse-expand\.sh set --no-cone "\$\{patterns\[@\]\}"/);
  assert.ok(desktopBuild.indexOf("id: mac-reuse") < desktopBuild.indexOf(expand));
  assert.ok(desktopBuild.indexOf(expand) < desktopBuild.indexOf("uses: ./.github/actions/node"));
  const bundle = stepOf(desktopBuild, /- name: Bundle the beta Mac app for signing/);
  assert.match(bundle, /STILLFAIL_SIGN_AFTER_BUILD=1 STILLFAIL_SKIP_BUILD_HERMES_CHECK=1 .*\\\n +bash .*mac-app\.sh build/);
  assert.match(bundle, /nm "\$exe"[\s\S]*_pion_rc_inc[\s\S]*moonbitlang\$core/);
  assert.match(desktopBuild, /uses: \.\/\.github\/actions\/setup-mac/);
  assert.match(desktopBuild, /STILLFAIL_HAND_SHA256_OUT="\$RUNNER_TEMP\/hand\.sha256" sh scripts\/release-put\.sh --hand "\$RUNNER_TEMP\/mac-unsigned"/);

  for (const [name, body] of [["desktop", desktop]] as const) {
    assert.match(body, /if: needs\.desktop-build\.outputs\.hand != ''/, `${name} checks R2 handoff output`);
    assert.match(body, /CLOUDFLARE_API_TOKEN: \$\{\{ secrets\.CLOUDFLARE_API_TOKEN \}\}/, `${name} unhands from still.fail R2 bucket`);
    assert.match(body, /STILLFAIL_HAND_EXPECT_SHA256: \$\{\{ needs\.desktop-build\.outputs\.hand_sha256 \}\}/, `${name} verifies handoff tar SHA-256 before extraction`);
    assert.match(body, /\[ -n "\$STILLFAIL_HAND_EXPECT_SHA256" \]/, `${name} fails closed when hand_sha256 is empty`);
    assert.match(body, /sh scripts\/release-put\.sh --unhand \.ci\/mac-unsigned \$HANDED/, `${name} extracts bundle.zip into .ci/mac-unsigned`);
    assert.match(body, /if: needs\.desktop-build\.outputs\.hand == ''/, `${name} keeps actions/download-artifact fallback`);
  }

  // Hosted branch release_smoke stays warm after main updates updater/toolchain: pion-updater.yml macos publishes the
  // exact same app-mac-updater-v2-* key (minos=12.0) on refs/heads/main when pipeline.yml skips desktop-updater-mac.
  const pionUpdater = readFileSync(join(root, ".github/workflows/pion-updater.yml"), "utf8");
  const updaterKeyInPipeline = desktopBuild.match(/key: (app-mac-updater-v2-\$\{\{ hashFiles\([^)]+\) \}\})/)?.[1];
  const updaterKeyInPionUpdater = pionUpdater.match(/key: (app-mac-updater-v2-\$\{\{ hashFiles\([^)]+\) \}\})/)?.[1];
  assert.ok(updaterKeyInPipeline && updaterKeyInPionUpdater, "app-mac-updater-v2 cache key present in both workflows");
  assert.equal(updaterKeyInPionUpdater, updaterKeyInPipeline, "pion-updater.yml saves the exact app-mac-updater-v2 key restored by hosted desktop-build");
  assert.match(pionUpdater, /MACOSX_DEPLOYMENT_TARGET=12\.0 bash pion\/updater\/scripts\/build\.sh darwin-arm64/);
  assert.match(pionUpdater, /\[ "\$minos" = "12\.0" \]/);
  assert.match(pionUpdater, /pion\/app\/out\/mac\/stillfail-updater-darwin-arm64/);

  const putUnhand = putSteps.match(/name: What macos-ci's job handed over[\s\S]*?(?=\n      - )/)?.[0] ?? "";
  assert.ok(putUnhand, "put-steps' unhand step present");
  assert.match(putUnhand, /--unhand "\$RUNNER_TEMP\/release" \$HANDED/);
  // put-mac unhands desktop's feed alone: desktop-build's bundle.zip never goes into the releases
  assert.match(put, /^      HANDED: \$\{\{ needs\.desktop\.outputs\.hand \}\}$/m, "put-mac unhands desktop's handover");
  assert.equal(put.includes("desktop-build.outputs.hand"), false, "put-mac must never unhand desktop-build bundle.zip into releases");
  // nothing drops it: a `--failed` rerun of desktop reads it again; scripts/release-prune.ts deletes it after two days
  assert.equal(/release-put\.sh --drop/.test(putSteps), false, "no put drops a handover");

  // Round-trip bundle.zip via release-put.sh --hand -> --unhand with SHA-256 verification and tamper refusal.
  const tmp = mkdtempSync(join(tmpdir(), "release-mac-hand-roundtrip-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const bin = join(tmp, "bin"), src = join(tmp, "mac-unsigned"), dst = join(tmp, "unhanded"), bucket = join(tmp, "bucket");
  const shaFile = join(tmp, "hand.sha256");
  mkdirSync(bin);
  mkdirSync(src);
  mkdirSync(bucket);
  writeFileSync(join(src, "bundle.zip"), "PK\x03\x04unsigned-beta-mac-bundle");
  writeFileSync(join(bin, "curl"), `#!/bin/sh
out= upload= url=
while [ "$#" -gt 0 ]; do
  case "$1" in -o) shift; out=$1 ;; -T) shift; upload=$1 ;; https://*) url=$1 ;; esac
  shift
done
object="$FAKE_BUCKET/$(printf %s "\${url#*/objects/}" | tr / _)"
if [ -n "$upload" ]; then cp "$upload" "$object"
elif [ -n "$out" ]; then [ -f "$object" ] || exit 22; cp "$object" "$out"
fi
`);
  chmodSync(join(bin, "curl"), 0o755);
  const env = {
    ...process.env, PATH: `${bin}:${process.env.PATH}`,
    CLOUDFLARE_API_TOKEN: "fake", CLOUDFLARE_ACCOUNT_ID: "fake", STILLFAIL_DIRECT_DNS: "", FAKE_BUCKET: bucket,
  };
  const handed = spawnSync("sh", [join(root, "scripts/release-put.sh"), "--hand", src], {
    cwd: root, encoding: "utf8", env: { ...env, STILLFAIL_HAND_SHA256_OUT: shaFile },
  });
  assert.equal(handed.status, 0, handed.stderr);
  const key = handed.stdout.trim().split("\n").at(-1)!;
  const sha = readFileSync(shaFile, "utf8").trim();
  assert.match(key, /^staged\/\d+-[0-9a-f]+\/hand-[0-9a-f]+\.tar$/);
  assert.match(sha, /^[0-9a-f]{64}$/);
  const unhanded = spawnSync("sh", [join(root, "scripts/release-put.sh"), "--unhand", dst, key], {
    cwd: root, encoding: "utf8", env: { ...env, STILLFAIL_HAND_EXPECT_SHA256: sha },
  });
  assert.equal(unhanded.status, 0, unhanded.stderr);
  assert.equal(readFileSync(join(dst, "bundle.zip"), "utf8"), "PK\x03\x04unsigned-beta-mac-bundle");

  // Tampered R2 object must fail closed BEFORE tar extracts anything.
  const dstTampered = join(tmp, "unhanded-tampered");
  const objPath = join(bucket, key.replace(/\//g, "_"));
  writeFileSync(objPath, Buffer.concat([readFileSync(objPath), Buffer.from("tampered")]));
  const tampered = spawnSync("sh", [join(root, "scripts/release-put.sh"), "--unhand", dstTampered, key], {
    cwd: root, encoding: "utf8", env: { ...env, STILLFAIL_HAND_EXPECT_SHA256: sha },
  });
  assert.notEqual(tampered.status, 0, "tampered handoff must fail");
  assert.match(tampered.stderr, /handoff digest mismatch/);
  assert.equal(existsSync(join(dstTampered, "bundle.zip")), false, "tampered tar must not be extracted");

  // Malformed expected digest must also fail closed before extracting.
  const dstBadSha = join(tmp, "unhanded-bad-sha");
  const badSha = spawnSync("sh", [join(root, "scripts/release-put.sh"), "--unhand", dstBadSha, key], {
    cwd: root, encoding: "utf8", env: { ...env, STILLFAIL_HAND_EXPECT_SHA256: "not-a-sha" },
  });
  assert.notEqual(badSha.status, 0, "malformed expected digest must fail");
  assert.equal(existsSync(join(dstBadSha, "bundle.zip")), false, "malformed digest must not extract");
});

test("release-desktop-both.sh overlaps delta prefetch during notary wait, computes after still.fail finishes, and falls back on error or timeout", { timeout: 90_000 }, async (t) => {
  const source = fileURLToPath(new URL("..", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "release-desktop-both-deltas-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of [".github", "scripts", "bin"]) mkdirSync(join(dir, name));
  for (const name of [".github/release-desktop.sh", ".github/release-desktop-both.sh"]) copyFileSync(join(source, name), join(dir, name));
  mkdirSync(join(dir, "pion/app/scripts"), { recursive: true });
  writeFileSync(join(dir, "pion/app/scripts/mac-dmg.sh"), `set -eu
[ "$1" = --render-bg ] && [ "$2" = "$SF_MAC_DMG_BG_CACHE_DIR" ] || exit 2
mkdir -p "$2"
echo ready > "$2/background"
`);
  for (const name of ["swift", "tiffutil"]) writeFileSync(join(dir, "bin", name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  writeFileSync(join(dir, "bin/python3"), "#!/bin/sh\nexit 97\n", { mode: 0o755 });
  writeFileSync(join(dir, "bin/pnpm"), "#!/bin/sh\nexit 42\n", { mode: 0o755 });
  writeFileSync(join(dir, "bin/git"), "#!/bin/sh\nprintf '7232\\n'\n", { mode: 0o755 });
  writeFileSync(join(dir, "bin/node"), `#!/bin/sh
set -eu
[ "$1" = "scripts/release-deltas.ts" ] || exit 90
shift
echo "cf=\${CLOUDFLARE_API_TOKEN:-EMPTY} monoid=\${MONOID_CLOUDFLARE_API_TOKEN:-EMPTY} fast=\${STILLFAIL_DELTA_FAST_BIN:-UNSET} args=$*" >> "$NODE_CALLS"
if [ "$1" = "--prefetch" ]; then
  pf_dir="$2"
  mkdir -p "$pf_dir/mac/beta"
  echo "/fake/delta-fast" > "$pf_dir/delta-fast-bin"
  echo '{"versionCode":7231}' > "$pf_dir/mac/beta/latest.json"
  echo prefetched > "$PREFETCH_MARK"
  [ "\${FAIL_PREFETCH:-0}" != "1" ] || { echo "prefetch failed" >&2; exit 1; }
  exit 0
fi
# Phase 2 must start strictly after still.fail wrote its zip and exited.
[ -f "$1/desktop/stillfail-beta-0.1.7232-arm64-mac.zip" ] || { echo "started before still.fail finished" >&2; exit 91; }
if [ "\${HANG_DELTAS:-0}" = "1" ]; then
  sleep 600 & echo $! > "$DELTA_HUNG_PID"
  wait
fi
[ "\${FAIL_COMPUTE:-0}" != "1" ] || { echo "compute failed" >&2; exit 1; }
into=""
while [ "$#" -gt 0 ]; do
  [ "$1" = "--into" ] && { shift; into="$1"; }
  shift
done
mkdir -p "$into/mac/beta" "$into/desktop"
echo "delta-data" > "$into/desktop/stillfail-beta-0.1.7232-arm64-mac.zip.from-7231.delta"
echo '{"versionCode":7232,"raw":{"sha256":"a","size":1},"deltas":[{"from":7231}]}' > "$into/mac/beta/latest.json"
`, { mode: 0o755 });
  writeFileSync(join(dir, "scripts/release.sh"), `#!/bin/sh
set -eu
echo "notarytool: submitted sub-1 for stillfail.dmg"
i=0
while [ ! -f "$PREFETCH_MARK" ] && [ "$i" -lt 100 ]; do
  sleep 0.05 2>/dev/null || sleep 1
  i=$((i + 1))
done
[ -f "$PREFETCH_MARK" ] || [ "\${FAIL_STILLFAIL:-0}" = "1" ] || { echo "prefetch did not run during notary wait" >&2; exit 92; }
[ "\${FAIL_STILLFAIL:-0}" != "1" ] || { echo "stillfail invalid" >&2; exit 5; }
mkdir -p "$RELEASE_DIR/desktop" "$RELEASE_DIR/mac/beta"
printf "zip" > "$RELEASE_DIR/desktop/stillfail-beta-0.1.7232-arm64-mac.zip"
printf "dmg" > "$RELEASE_DIR/desktop/stillfail-beta-0.1.7232-arm64-mac.dmg"
printf '{"versionCode":7232}' > "$RELEASE_DIR/mac/beta/latest.json"
printf "legacy" > "$RELEASE_DIR/desktop/stillfail-beta-mac.yml"
`);

  let n = 0;
  const runCase = (extra: Record<string, string>) => {
    const at = join(dir, `case-${++n}`);
    const temp = join(at, "temp");
    mkdirSync(temp, { recursive: true });
    const nodeCalls = join(at, "node.calls");
    const prefetchMark = join(at, "prefetch.done");
    const hungPidFile = join(at, "hung.pid");
    const deltasOut = join(temp, "deltas-mac");
    const env: Record<string, string> = {
      ...process.env as Record<string, string>,
      PATH: `${join(dir, "bin")}:${process.env.PATH}`,
      RUNNER_TEMP: temp,
      MAC_SIGN_IDENTITY: "Developer ID Application: test",
      STILLFAIL_SIGNING_KEYCHAIN: join(at, "k"),
      STILLFAIL_NOTARY_PROFILE: "notary",
      STILLFAIL_BUILD: "7232",
      STILLFAIL_DELTAS_OUT: deltasOut,
      STILLFAIL_DELTAS_RELEASES: "https://example.invalid/releases",
      CLOUDFLARE_API_TOKEN: "should-be-cleared",
      MONOID_CLOUDFLARE_API_TOKEN: "should-be-cleared",
      MONOID_CI: "off",
      NODE_CALLS: nodeCalls,
      PREFETCH_MARK: prefetchMark,
      DELTA_HUNG_PID: hungPidFile,
      SF_DELTAS_GRACE_S: "1",
      ...extra,
    };
    for (const name of ["STILLFAIL_DELTA_FAST_BIN", "JOB_END", "STILLFAIL_SKIP_DMG", "SF_MAC_DMG_BG_CACHE_DIR"]) if (!(name in extra)) delete env[name];
    return new Promise<{ status: number; stdout: string; stderr: string; temp: string; deltasOut: string; nodeCalls: string; hungPidFile: string }>((resolve) => {
      execFile("sh", [".github/release-desktop-both.sh", join(temp, "release"), join(temp, "monoid")],
        { cwd: dir, encoding: "utf8", env, timeout: 20_000 },
        (err, stdout, stderr) => {
          const status = err && typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : err ? 1 : 0;
          resolve({ status, stdout, stderr, temp, deltasOut, nodeCalls: existsSync(nodeCalls) ? readFileSync(nodeCalls, "utf8") : "", hungPidFile });
        });
    });
  };

  const [ok, pfFail, compFail, hung, sfFail] = await Promise.all([
    runCase({}),
    runCase({ FAIL_PREFETCH: "1" }),
    runCase({ FAIL_COMPUTE: "1" }),
    runCase({ HANG_DELTAS: "1" }),
    runCase({ FAIL_STILLFAIL: "1" }),
  ]);

  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /::group::still\.fail's beta Mac deltas/);
  assert.equal(existsSync(join(ok.deltasOut, "mac/beta/latest.json")), true);
  assert.match(ok.nodeCalls, /cf=EMPTY monoid=EMPTY fast=UNSET args=--prefetch .* --build 7232/);
  assert.match(ok.nodeCalls, /cf=EMPTY monoid=EMPTY fast=\/fake\/delta-fast args=.* --jobs 2 --require-complete --deadline /);
  assert.equal(existsSync(join(ok.temp, "stillfail-deltas-go.fifo")), false);

  assert.equal(pfFail.status, 0, pfFail.stdout + pfFail.stderr);
  assert.equal(existsSync(pfFail.deltasOut), false);
  assert.match(pfFail.stdout, /::warning::still\.fail's beta Mac deltas were not completed/);

  assert.equal(compFail.status, 0, compFail.stdout + compFail.stderr);
  assert.equal(existsSync(compFail.deltasOut), false);
  assert.match(compFail.stdout, /::warning::still\.fail's beta Mac deltas were not completed/);

  assert.equal(hung.status, 0, hung.stdout + hung.stderr);
  assert.equal(existsSync(hung.deltasOut), false);
  assert.match(hung.stdout, /::warning::still\.fail's beta Mac deltas were stopped/);
  const hungPid = Number(readFileSync(hung.hungPidFile, "utf8"));
  assert.throws(() => process.kill(hungPid, 0), "timed-out delta child must be killed");

  assert.notEqual(sfFail.status, 0);
  assert.equal(existsSync(sfFail.deltasOut), false);
  assert.equal(existsSync(join(sfFail.temp, "stillfail-deltas-go.fifo")), false);
});
