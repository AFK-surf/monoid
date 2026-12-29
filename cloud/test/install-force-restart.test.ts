import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    assert.match(script, /function Test-AutoHealUserStopped/);
    assert.match(script, /return \[bool\]\(\$runId -and \(Test-Path -LiteralPath \(Join-Path \$data 'stopped'\)\)\)/);
    assert.match(
      script,
      /if \(-not \$runId\) \{\n    Remove-Item -LiteralPath \(Join-Path \$data 'stopped'\) -ErrorAction SilentlyContinue/,
    );
    assert.match(script, /if \(Test-AutoHealUserStopped\)/);
    assert.match(script, /restored previous release and skipping restart\./);
    assert.match(script, /stopped newly started service\./);
    assert.doesNotMatch(script, /Get-ScheduledTask -TaskPath '\\\\' -TaskName \$task/);
    assert.doesNotMatch(script, /Test-AutoHealTaskDisabled/);
    const rbStart = script.indexOf("function RollbackRestart");
    const rbEnd = script.indexOf("\nif (-not $handed)", rbStart);
    assert.ok(rbStart >= 0 && rbEnd > rbStart, "located RollbackRestart");
    const rb = script.slice(rbStart, rbEnd);
    const notRestartedIdx = rb.indexOf("if (-not $restarted)");
    const preProcStopIdx = rb.indexOf("if (Test-AutoHealUserStopped)", notRestartedIdx);
    const startProcIdx = rb.indexOf("Start-Process -FilePath $prevLaunch", notRestartedIdx);
    const postRbStopIdx = rb.indexOf("if (Test-AutoHealUserStopped)", startProcIdx);
    const postRbBlock = rb.slice(postRbStopIdx, rb.indexOf("if ($restarted)", postRbStopIdx));
    assert.ok(
      notRestartedIdx >= 0 && preProcStopIdx > notRestartedIdx && startProcIdx > preProcStopIdx,
      "RollbackRestart checks Test-AutoHealUserStopped before Start-Process",
    );
    assert.ok(postRbStopIdx > startProcIdx, "RollbackRestart stops task/process if stopped appears during restart");
    assert.match(postRbBlock, /Disable-ScheduledTask -TaskName \$task -ErrorAction SilentlyContinue/);
    assert.match(postRbBlock, /Stop-ScheduledTask -TaskName \$task -ErrorAction SilentlyContinue/);
    assert.match(postRbBlock, /Stop-Process -Id \$rbProc\.Id/);
    assert.doesNotMatch(postRbBlock, /& \$ours/);
    const fwdStopIdx = script.indexOf("if (Test-AutoHealUserStopped)", script.indexOf("if (-not $healthy)"));
    const fwdStopBlock = script.slice(fwdStopIdx, script.indexOf("\nCleanupOld", fwdStopIdx));
    assert.ok(fwdStopIdx > 0, "located forward post-start Test-AutoHealUserStopped");
    assert.match(fwdStopBlock, /Disable-ScheduledTask -TaskName \$task -ErrorAction SilentlyContinue/);
    assert.match(fwdStopBlock, /Stop-ScheduledTask -TaskName \$task -ErrorAction SilentlyContinue/);
    assert.match(fwdStopBlock, /Stop-Process -Id \$startedProc\.Id/);
    assert.doesNotMatch(fwdStopBlock, /& \$ours/);
  }
});

test("Unix auto-update self-heal honors <data>/stopped sentinel and manual install clears it", () => {
  // 1) Auto-heal with <data>/stopped present skips start, keeps sentinel, exits 0, releases install.lock.
  {
    const { m, data, base, stop } = setupSameVersionLinuxStation();
    try {
      const unitDir = join(m.home, ".config", "systemd", "user");
      mkdirSync(unitDir, { recursive: true });
      writeFileSync(join(unitDir, "stillfail-station.service"), `[Service]\nEnvironment=STILLFAIL_DATA=${data}\n`);
      writeFileSync(join(data, "stopped"), "");
      writeFileSync(join(base, "stillfail", "VERSION"), "new-v2\n");
      execFileSync("tar", ["-czf", join(m.root, "release.tar.gz"), "-C", base, "stillfail"]);
      writeFileSync(join(m.home, "said"), "");
      writeFileSync(join(data, "run", "update.started"), '{"run":"501","at":501}\n');
      const res = m.run([], { STILLFAIL_UPDATE_RUN: "501", STILLFAIL_FORCE_RESTART: "1", STILLFAIL_HANDOFF_WAIT: "1" });
      assert.equal(res.status, 0, res.out);
      assert.match(res.out, /Station was stopped by user \(.*\/stopped\); skipping restart\./);
      assert.doesNotMatch(res.said, /systemctl --user enable/);
      assert.doesNotMatch(res.said, /systemctl --user restart/);
      assert.equal(existsSync(join(data, "stopped")), true, "auto-heal preserves <data>/stopped");
      assert.equal(existsSync(join(data, "run", "install.lock")), false, "install.lock released on exit 0");
    } finally {
      stop();
      m.done();
    }
  }

  // 2) Auto-heal with <data>/stopped absent enables and restarts whether or not a prior unit exists.
  for (const withPriorUnit of [true, false]) {
    const { m, data, base, stop } = setupSameVersionLinuxStation();
    try {
      const unitDir = join(m.home, ".config", "systemd", "user");
      const unitPath = join(unitDir, "stillfail-station.service");
      if (withPriorUnit) {
        mkdirSync(unitDir, { recursive: true });
        writeFileSync(unitPath, `[Service]\nEnvironment=STILLFAIL_DATA=${data}\n`);
      } else {
        rmSync(unitPath, { force: true });
        assert.equal(existsSync(unitPath), false, "no pre-existing unit file");
      }
      writeFileSync(join(base, "stillfail", "VERSION"), "new-v2\n");
      execFileSync("tar", ["-czf", join(m.root, "release.tar.gz"), "-C", base, "stillfail"]);
      writeFileSync(join(m.home, "said"), "");
      writeFileSync(join(data, "run", "update.started"), '{"run":"502","at":502}\n');
      const res = m.run([], { STILLFAIL_UPDATE_RUN: "502", STILLFAIL_FORCE_RESTART: "1", STILLFAIL_HANDOFF_WAIT: "1" });
      assert.equal(res.status, 0, res.out);
      assert.match(res.said, /systemctl --user enable stillfail-station\.service/);
      assert.match(res.said, /systemctl --user restart stillfail-station\.service/);
    } finally {
      stop();
      m.done();
    }
  }

  // 3) <data>/stopped appears during wait_station_ready (not in restart stub): post-start check disables and stops service and exits 0.
  {
    const { m, data, base, stop } = setupSameVersionLinuxStation();
    try {
      const unitDir = join(m.home, ".config", "systemd", "user");
      mkdirSync(unitDir, { recursive: true });
      writeFileSync(join(unitDir, "stillfail-station.service"), `[Service]\nEnvironment=STILLFAIL_DATA=${data}\n`);
      writeFileSync(join(base, "stillfail", "VERSION"), "new-v2\n");
      execFileSync("tar", ["-czf", join(m.root, "release.tar.gz"), "-C", base, "stillfail"]);
      writeFileSync(
        join(m.root, "stub", "systemctl"),
        `#!/bin/sh
echo "systemctl $*" >> "$HOME/said"
if [ "$1" = "--user" ] && [ "$2" = "show" ]; then
  : > "${data}/stopped"
  printf '{"pid": %s, "startedAt": 1700000009999, "handoff": 1, "drain": 1, "renew": 1}' "${process.pid}" > "${data}/run/station.json"
  echo active
  exit 0
fi
exit 0
`,
        { mode: 0o755 },
      );
      writeFileSync(join(m.home, "said"), "");
      writeFileSync(join(data, "run", "update.started"), '{"run":"503","at":503}\n');
      const res = m.run([], {
        STILLFAIL_UPDATE_RUN: "503",
        STILLFAIL_FORCE_RESTART: "1",
        STILLFAIL_HANDOFF_WAIT: "1",
        STILLFAIL_START_WAIT: "3",
      });
      assert.equal(res.status, 0, res.out);
      assert.match(res.out, /stopped newly started service\./);
      const lastRestart = res.said.lastIndexOf("systemctl --user restart stillfail-station.service");
      const lastShow = res.said.lastIndexOf("systemctl --user show");
      const lastDisable = res.said.lastIndexOf("systemctl --user disable --now stillfail-station.service");
      assert.ok(lastRestart >= 0 && lastShow > lastRestart && lastDisable > lastShow, `expected restart -> show -> disable --now:\n${res.said}`);
      assert.equal(existsSync(join(data, "stopped")), true);
    } finally {
      stop();
      m.done();
    }
  }

  // 4) Pre-service failure (ln -sf fails) with <data>/stopped present: rollback_restart restores old app and skips restart.
  {
    const { m, data, base, stop } = setupSameVersionLinuxStation();
    try {
      const unitDir = join(m.home, ".config", "systemd", "user");
      mkdirSync(unitDir, { recursive: true });
      writeFileSync(join(unitDir, "stillfail-station.service"), `[Service]\nEnvironment=STILLFAIL_DATA=${data}\n`);
      writeFileSync(join(data, "stopped"), "");
      writeFileSync(join(base, "stillfail", "VERSION"), "new-v2\n");
      execFileSync("tar", ["-czf", join(m.root, "release.tar.gz"), "-C", base, "stillfail"]);
      writeFileSync(join(m.root, "stub", "ln"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      writeFileSync(join(m.home, "said"), "");
      writeFileSync(join(data, "run", "update.started"), '{"run":"504","at":504}\n');
      const res = m.run([], { STILLFAIL_UPDATE_RUN: "504", STILLFAIL_FORCE_RESTART: "1", STILLFAIL_HANDOFF_WAIT: "1" });
      assert.equal(res.status, 0, res.out);
      assert.match(res.out, /restored previous release and skipping restart\./);
      assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "same-v1\n");
      assert.doesNotMatch(res.said, /systemctl --user enable/);
      assert.doesNotMatch(res.said, /systemctl --user restart/);
      assert.equal(existsSync(join(data, "stopped")), true);
    } finally {
      stop();
      m.done();
    }
  }

  // 5) Manual install (no STILLFAIL_UPDATE_RUN) clears <data>/stopped and enables/starts normally.
  {
    const { m, data, base, stop } = setupSameVersionLinuxStation();
    try {
      writeFileSync(join(data, "stopped"), "");
      writeFileSync(join(base, "stillfail", "VERSION"), "new-v2\n");
      execFileSync("tar", ["-czf", join(m.root, "release.tar.gz"), "-C", base, "stillfail"]);
      writeFileSync(join(m.home, "said"), "");
      const res = m.run([], { STILLFAIL_FORCE_RESTART: "1", STILLFAIL_HANDOFF_WAIT: "1" });
      assert.equal(res.status, 0, res.out);
      assert.equal(existsSync(join(data, "stopped")), false, "manual install clears <data>/stopped");
      assert.match(res.said, /systemctl --user enable stillfail-station\.service/);
      assert.match(res.said, /systemctl --user restart stillfail-station\.service/);
    } finally {
      stop();
      m.done();
    }
  }

  // 6) <data>/stopped appears during rollback_restart: disables and stops the restarted service and exits 0.
  {
    const { m, data, base, stop } = setupSameVersionLinuxStation();
    try {
      const unitDir = join(m.home, ".config", "systemd", "user");
      mkdirSync(unitDir, { recursive: true });
      writeFileSync(join(unitDir, "stillfail-station.service"), `[Service]\nEnvironment=STILLFAIL_DATA=${data}\n`);
      writeFileSync(join(base, "stillfail", "VERSION"), "new-v2\n");
      execFileSync("tar", ["-czf", join(m.root, "release.tar.gz"), "-C", base, "stillfail"]);
      const countFile = join(m.root, "restart.count");
      writeFileSync(
        join(m.root, "stub", "systemctl"),
        `#!/bin/sh
echo "systemctl $*" >> "$HOME/said"
if [ "$1" = "--user" ] && [ "$2" = "restart" ]; then
  n=0
  [ -f "${countFile}" ] && n=$(cat "${countFile}")
  n=$((n + 1))
  echo "$n" > "${countFile}"
  if [ "$n" = "1" ]; then
    exit 1
  fi
  : > "${data}/stopped"
  exit 0
fi
exit 0
`,
        { mode: 0o755 },
      );
      writeFileSync(join(m.home, "said"), "");
      writeFileSync(join(data, "run", "update.started"), '{"run":"506","at":506}\n');
      const res = m.run([], { STILLFAIL_UPDATE_RUN: "506", STILLFAIL_FORCE_RESTART: "1", STILLFAIL_HANDOFF_WAIT: "1" });
      assert.equal(res.status, 0, res.out);
      assert.match(res.out, /stopped newly started service\./);
      assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "same-v1\n");
      assert.equal(existsSync(join(data, "stopped")), true);
      const lastRestart = res.said.lastIndexOf("systemctl --user restart stillfail-station.service");
      const lastDisable = res.said.lastIndexOf("systemctl --user disable --now stillfail-station.service");
      assert.ok(lastRestart >= 0 && lastDisable > lastRestart, `expected disable --now after rollback restart:\n${res.said}`);
    } finally {
      stop();
      m.done();
    }
  }

  // 7) Normal background update / exit 75 fallback (STILLFAIL_UPDATE_RUN set, no STILLFAIL_FORCE_RESTART) honors <data>/stopped.
  {
    const { m, data, base, stop } = setupSameVersionLinuxStation();
    try {
      const unitDir = join(m.home, ".config", "systemd", "user");
      mkdirSync(unitDir, { recursive: true });
      writeFileSync(join(unitDir, "stillfail-station.service"), `[Service]\nEnvironment=STILLFAIL_DATA=${data}\n`);
      writeFileSync(join(data, "stopped"), "");
      writeFileSync(join(base, "stillfail", "VERSION"), "new-v2\n");
      execFileSync("tar", ["-czf", join(m.root, "release.tar.gz"), "-C", base, "stillfail"]);
      writeFileSync(join(m.home, "said"), "");
      writeFileSync(join(data, "run", "update.started"), '{"run":"507","at":507}\n');
      const res = m.run([], { STILLFAIL_UPDATE_RUN: "507", STILLFAIL_HANDOFF_WAIT: "1" });
      assert.equal(res.status, 0, res.out);
      assert.match(res.out, /Station was stopped by user \(.*\/stopped\); skipping restart\./);
      assert.doesNotMatch(res.said, /systemctl --user enable/);
      assert.doesNotMatch(res.said, /systemctl --user restart/);
      assert.equal(existsSync(join(data, "stopped")), true, "background update preserves <data>/stopped");
    } finally {
      stop();
      m.done();
    }
  }
});
