import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { bundledInstallScript, installScript } from "../src/install.ts";
import { bundledWindowsInstallScript, windowsInstallScript } from "../src/install-windows.ts";
import { machine, sha256Of } from "./_install-helpers.ts";

function setupSameVersionLinuxStation() {
  const m = machine("linux");
  const data = join(m.home, ".stillfail");
  const runDir = join(data, "run");
  const envLog = join(m.root, "child-env.log");
  const usr2Log = join(m.root, "usr2.log");
  mkdirSync(join(data, "mesh"), { recursive: true });
  writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
  const base = join(m.root, "rel-init");
  mkdirSync(join(base, "stillfail", "bin"), { recursive: true });
  mkdirSync(join(base, "stillfail", "station"), { recursive: true });
  writeFileSync(
    join(base, "stillfail", "bin", "stillfail"),
    `#!/bin/sh
echo "stillfail $*" >> "$HOME/said"
printf 'FORCE=%s\\n' "\${STILLFAIL_FORCE_RESTART:-<unset>}" >> "${envLog}"
`,
    { mode: 0o755 },
  );
  writeFileSync(join(base, "stillfail", "VERSION"), "same-v1\n");
  execFileSync("tar", ["-czf", join(m.root, "release.tar.gz"), "-C", base, "stillfail"]);
  assert.equal(m.run().status, 0);
  // Record systemctl env too so we verify STILLFAIL_FORCE_RESTART is unset before starting/restarting the service.
  writeFileSync(
    join(m.root, "stub", "systemctl"),
    `#!/bin/sh
echo "systemctl $*" >> "$HOME/said"
printf 'systemctl:%s FORCE=%s\\n' "$*" "\${STILLFAIL_FORCE_RESTART:-<unset>}" >> "${envLog}"
exit 0
`,
    { mode: 0o755 },
  );
  mkdirSync(runDir, { recursive: true });
  const listening = join(m.root, "listening");
  const fake = join(m.root, "stillfail-station");
  const realSleep = execFileSync("sh", ["-c", "command -v sleep"], { encoding: "utf8" }).trim();
  writeFileSync(
    fake,
    `#!/bin/sh
printf '{"pid": %s, "startedAt": 1700000000000, "handoff": 1, "drain": 1, "renew": 1}' $$ > "${runDir}/station.json"
trap 'echo usr2 >> "${usr2Log}"' USR2
touch "${listening}"
while :; do "${realSleep}" 0.05; done
`,
    { mode: 0o755 },
  );
  const pid = Number(
    execFileSync("sh", ["-c", `"${fake}" --data "${data}" </dev/null >/dev/null 2>&1 & echo $!`], {
      encoding: "utf8",
    }),
  );
  while (!existsSync(listening)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  const stop = () => {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  };
  return { m, data, runDir, envLog, usr2Log, base, stop };
}

test("install scripts declare their STILLFAIL_SERVICE_TEMPLATE_REV in the header", () => {
  for (const s of [installScript("https://ember.test"), bundledInstallScript("en"), bundledInstallScript("zh")]) {
    assert.match(s, /^#!\/bin\/sh\n# STILLFAIL_SERVICE_TEMPLATE_REV=1\n/);
  }
  for (const s of [
    windowsInstallScript("https://ember.test", "stable", "en"),
    bundledWindowsInstallScript("en"),
    bundledWindowsInstallScript("zh"),
  ]) {
    assert.match(s, /^\ufeff?# .*\n# STILLFAIL_SERVICE_TEMPLATE_REV=4\n/);
  }
});

test("Unix STILLFAIL_FORCE_RESTART=1 skips same-version fast exit and handover, and never leaks to started services", () => {
  const { m, data, envLog, usr2Log, stop } = setupSameVersionLinuxStation();
  try {
    // Baseline without STILLFAIL_FORCE_RESTART (and explicit "0"): same-version fast exit.
    writeFileSync(envLog, "");
    writeFileSync(join(m.home, "said"), "");
    const noop = m.run([], { STILLFAIL_HANDOFF_WAIT: "1" });
    assert.equal(noop.status, 0, noop.out);
    assert.doesNotMatch(noop.said, /systemctl .*restart/, "baseline same-version skips restart");
    assert.equal(existsSync(usr2Log), false, "baseline same-version sends no SIGUSR2");

    writeFileSync(envLog, "");
    writeFileSync(join(m.home, "said"), "");
    const zero = m.run([], { STILLFAIL_FORCE_RESTART: "0", STILLFAIL_HANDOFF_WAIT: "1" });
    assert.equal(zero.status, 0, zero.out);
    assert.doesNotMatch(zero.said, /systemctl .*restart/, "STILLFAIL_FORCE_RESTART=0 skips restart");
    assert.equal(existsSync(usr2Log), false, "STILLFAIL_FORCE_RESTART=0 sends no SIGUSR2");

    // With STILLFAIL_FORCE_RESTART=1: skips same-version exit 0 AND skips SIGUSR2 handover; restarts cleanly without leaking env.
    writeFileSync(envLog, "");
    writeFileSync(join(m.home, "said"), "");
    const forced = m.run([], { STILLFAIL_FORCE_RESTART: "1", STILLFAIL_HANDOFF_WAIT: "1" });
    assert.equal(forced.status, 0, forced.out);
    assert.equal(existsSync(usr2Log), false, "STILLFAIL_FORCE_RESTART=1 must skip SIGUSR2 handover");
    assert.match(forced.said, /systemctl .*restart/, "STILLFAIL_FORCE_RESTART=1 must restart the service");
    const envLines = readFileSync(envLog, "utf8").trim().split("\n").filter(Boolean);
    assert.ok(envLines.length > 0, "captured systemctl/child environment");
    for (const line of envLines) {
      assert.match(line, /FORCE=<unset>$/, `STILLFAIL_FORCE_RESTART leaked: ${line}`);
    }
    assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "same-v1\n");
    assert.equal(readFileSync(join(data, "run", "service-template-rev"), "utf8").trim(), "1");
  } finally {
    stop();
    m.done();
  }
});

test("Unix STILLFAIL_FORCE_RESTART=1 preserves pre-existing app.old on exit 76 and rolls back to it on restart failure", () => {
  const { m, data, base, stop } = setupSameVersionLinuxStation();
  try {
    // Recreate exit 76 state: native station-apply already swapped new-v2 into app and left old-v1 in app.old.
    const appDir = join(data, "app");
    const appOldDir = join(data, "app.old");
    mkdirSync(join(appOldDir, "bin"), { recursive: true });
    writeFileSync(join(appOldDir, "VERSION"), "old-v1\n");
    writeFileSync(join(appOldDir, "bin", "stillfail"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(appDir, "VERSION"), "new-v2\n");
    writeFileSync(join(base, "stillfail", "VERSION"), "new-v2\n");
    execFileSync("tar", ["-czf", join(m.root, "release.tar.gz"), "-C", base, "stillfail"]);
    // Force systemctl restart to fail so rollback_restart runs.
    writeFileSync(
      join(m.root, "stub", "systemctl"),
      `#!/bin/sh
echo "systemctl $*" >> "$HOME/said"
case "$1 $2" in
  "--user restart") exit 1 ;;
esac
exit 0
`,
      { mode: 0o755 },
    );
    const failed = m.run([], { STILLFAIL_FORCE_RESTART: "1", STILLFAIL_HANDOFF_WAIT: "1" });
    assert.notEqual(failed.status, 0, "expected restart failure to exit nonzero");
    assert.equal(readFileSync(join(appDir, "VERSION"), "utf8"), "old-v1\n", "rollback must restore old-v1 from app.old");
  } finally {
    stop();
    m.done();
  }
});

test("Unix pass 1 forwards STILLFAIL_FORCE_RESTART to pass 2 when supported, and pass 2 unsets it", () => {
  const { m, envLog, usr2Log, base, stop } = setupSameVersionLinuxStation();
  try {
    const pass2Capture = join(m.root, "pass2-force.log");
    const own = bundledInstallScript("zh").replace(
      "set -eu\n",
      `set -eu\nprintf 'pass2=%s\\n' "\${STILLFAIL_FORCE_RESTART:-<unset>}" >> "${pass2Capture}"\n`,
    );
    writeFileSync(join(base, "stillfail", "bin", "install.zh.sh"), own, { mode: 0o755 });
    const archive = join(m.root, "release.tar.gz");
    execFileSync("tar", ["-czf", archive, "-C", base, "stillfail"]);
    const sha = sha256Of(archive);
    writeFileSync(envLog, "");
    writeFileSync(join(m.home, "said"), "");

    const done = m.run(
      [],
      {
        STILLFAIL_ORIGIN: "https://releases.test",
        STILLFAIL_INSTALL_LANG: "zh",
        STILLFAIL_RELEASE_SHA256: sha,
        STILLFAIL_FORCE_RESTART: "1",
        STILLFAIL_HANDOFF_WAIT: "1",
      },
      bundledInstallScript("zh"),
    );
    assert.equal(done.status, 0, done.out);
    assert.equal(readFileSync(pass2Capture, "utf8").trim(), "pass2=1", "pass 1 forwarded STILLFAIL_FORCE_RESTART=1");
    assert.equal(existsSync(usr2Log), false, "pass 2 skipped SIGUSR2 handover");
    assert.match(done.said, /systemctl .*restart/, "pass 2 restarted the service");
    for (const line of readFileSync(envLog, "utf8").trim().split("\n").filter(Boolean)) {
      assert.match(line, /FORCE=<unset>$/, `STILLFAIL_FORCE_RESTART leaked from pass 2: ${line}`);
    }
  } finally {
    stop();
    m.done();
  }
});

test("Windows installer reads and clears STILLFAIL_FORCE_RESTART, forwards on handoff, and guards same-version and handover", () => {
  for (const script of [
    windowsInstallScript("https://ember.test", "stable", "en"),
    bundledWindowsInstallScript("en"),
    bundledWindowsInstallScript("zh"),
  ]) {
    assert.match(
      script,
      /\$forceRestart = \[bool\]\(\$env:STILLFAIL_FORCE_RESTART -and \$env:STILLFAIL_FORCE_RESTART -ne '0'\)/,
    );
    assert.match(script, /Remove-Item -LiteralPath 'Env:STILLFAIL_FORCE_RESTART' -ErrorAction SilentlyContinue/);
    assert.match(
      script,
      /if \(\$forceRestart -and \(Select-String -LiteralPath \(Join-Path \$keep 'install\.ps1'\) -Pattern 'STILLFAIL_FORCE_RESTART' -SimpleMatch -Quiet\)\) \{ \$env:STILLFAIL_FORCE_RESTART = '1' \}/,
    );
    assert.match(script, /if \(-not \$anew -and -not \$forceRestart -and \$station -and \(StartedReady \$said\)/);
    assert.match(
      script,
      /if \(-not \$anew -and -not \$forceRestart -and \$station -and \$sameTask -and \$said\.handoff -eq 1 -and \$said\.renew -eq 1\)/,
    );
    assert.match(script, /function WriteServiceTemplateRev/);
    assert.match(script, /\$rev = '4'\n/);
    assert.match(script, /WriteAllText\(\$revTmp, \$rev \+ "`n",/);
    assert.match(script, /\$existingOld = Get-ChildItem -LiteralPath \$data -Directory -Filter 'app\.old-\*' -ErrorAction SilentlyContinue \| Where-Object \{ \$_\.Name -match '\^app\\\.old-\\d\{10\}\(-\[0-9a-f\]\+\)\?\$' -and \(Test-Path -LiteralPath \(Join-Path \$_\.FullName 'VERSION'\)\) -and \(\(Get-Content \(Join-Path \$_\.FullName 'VERSION'\) -Raw\)\.Trim\(\) -ne \$newVer\) \} \| Sort-Object LastWriteTimeUtc -Descending \| Select-Object -First 1/);
    assert.match(script, /\$swap\.aside = \$existingOld\.FullName/);
    assert.match(script, /if \(\$runId -and \$forceRestart -and \$haveTask\)/);
    assert.match(script, /is explicitly disabled; skipping restart\./);
  }
});

test("Unix auto-update self-heal respects explicitly disabled systemd services while manual reinstall still enables", () => {
  const { m, data, base, stop } = setupSameVersionLinuxStation();
  try {
    const unitDir = join(m.home, ".config", "systemd", "user");
    mkdirSync(unitDir, { recursive: true });
    writeFileSync(
      join(unitDir, "stillfail-station.service"),
      `[Service]\nEnvironment=STILLFAIL_DATA=${data}\n`,
    );
    writeFileSync(join(base, "stillfail", "VERSION"), "new-v2\n");
    execFileSync("tar", ["-czf", join(m.root, "release.tar.gz"), "-C", base, "stillfail"]);
    for (const state of ["disabled", "masked"]) {
      writeFileSync(
        join(m.root, "stub", "systemctl"),
        `#!/bin/sh
echo "systemctl $*" >> "$HOME/said"
if [ "$1" = "--user" ] && [ "$2" = "is-enabled" ]; then
  echo "${state}"
  exit 1
fi
exit 0
`,
        { mode: 0o755 },
      );
      writeFileSync(join(m.home, "said"), "");
      writeFileSync(join(data, "run", "update.started"), '{"run":"501","at":501}\n');
      const healed = m.run([], {
        STILLFAIL_UPDATE_RUN: "501",
        STILLFAIL_FORCE_RESTART: "1",
        STILLFAIL_HANDOFF_WAIT: "1",
      });
      assert.equal(healed.status, 0, healed.out);
      assert.match(healed.out, new RegExp(`explicitly disabled \\(${state}\\); skipping restart\\.`));
      assert.doesNotMatch(healed.said, /systemctl --user enable/);
      assert.doesNotMatch(healed.said, /systemctl --user restart/);
      assert.equal(existsSync(join(data, "run", "install.lock")), false, "install.lock released on exit 0");

      // Manual reinstall (no STILLFAIL_UPDATE_RUN) must still enable and restart even when disabled.
      writeFileSync(join(m.home, "said"), "");
      const manual = m.run([], { STILLFAIL_FORCE_RESTART: "1", STILLFAIL_HANDOFF_WAIT: "1" });
      assert.equal(manual.status, 0, manual.out);
      assert.match(manual.said, /systemctl --user enable stillfail-station\.service/);
      assert.match(manual.said, /systemctl --user restart stillfail-station\.service/);
    }
  } finally {
    stop();
    m.done();
  }
});

test("Unix launchd auto-update self-heal guard matches exact disabled or true labels", () => {
  const src = installScript("https://ember.test");
  const m = src.match(/if \[ -n "\$run_id" \] && \[ -n "\$force_restart" \] && \[ -f "\$plist" \]; then[\s\S]*?exit 0\n    fi\n  fi/);
  assert.ok(m, "launchd disabled guard block exists in install.ts");
  const snippet = m[0];
  const runGuard = (printOut: string, runId: string, forceRestart: string) => {
    const res = execFileSync(
      "sh",
      [
        "-c",
        `set -eu
id() { echo 501; }
launchctl() { printf '%s\\n' "$PRINT_OUT"; }
label="fail.still.station"
plist="${join(process.cwd(), "package.json")}"
run_id="$RUN_ID"
force_restart="$FORCE_RESTART"
${snippet}
echo "continued"
`,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, PRINT_OUT: printOut, RUN_ID: runId, FORCE_RESTART: forceRestart },
      },
    );
    return res.trim();
  };
  assert.match(
    runGuard('disabled services = {\n\t"fail.still.station" => disabled\n}', "501", "1"),
    /Service fail\.still\.station is explicitly disabled; skipping restart\./,
  );
  assert.match(
    runGuard('disabled services = {\n\t"fail.still.station" => true\n}', "501", "1"),
    /Service fail\.still\.station is explicitly disabled; skipping restart\./,
  );
  assert.equal(
    runGuard('disabled services = {\n\t"fail.still.station.extra" => disabled\n}', "501", "1"),
    "continued",
  );
  assert.equal(
    runGuard('disabled services = {\n\t"fail.still.station" => enabled\n}', "501", "1"),
    "continued",
  );
  assert.equal(
    runGuard('disabled services = {\n\t"fail.still.station" => disabled\n}', "", "1"),
    "continued",
  );
});
