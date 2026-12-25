// Split from install.test.ts: swap_app, rescue seeding, install.lock, non-handoff rollback/health gates, and parallel download.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installScript, releaseType, sharedRelease } from "../src/install.ts";
import { exited, finishFirstStart, holdLock, machine, pidFrom, running, sha256Of, startOldStation, stopFixture, waitForFixture } from "./_install-helpers.ts";

test("swap_app stages the unpacked release into app.new on the data filesystem before moving app aside, and rolls back on failure", () => {
  const m = machine("linux");
  const data = join(m.home, ".stillfail");
  const app = join(data, "app");
  const realMv = execFileSync("sh", ["-c", "command -v mv"], { encoding: "utf8" }).trim();
  const mvLog = join(m.root, "mv.log");
  // Force the two-step mv fallback so every fallback and failure-recovery branch stays covered.
  writeFileSync(join(m.root, "stub", "python3"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const installMvWrapper = (extra = "") => {
    writeFileSync(
      join(m.root, "stub", "mv"),
      `#!/bin/sh
if [ "$1" = "--exchange" ]; then exit 1; fi
pion=0
[ -f "${app}/station/stillfail-pion" ] && pion=1
echo "$1|$2|pion=$pion" >> "${mvLog}"
${extra}
exec "${realMv}" "$@"
`,
      { mode: 0o755 },
    );
  };
  try {
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
    assert.equal(m.run().status, 0, "initial install");
    writeFileSync(join(app, "VERSION"), "old\n");
    mkdirSync(join(app, "station"), { recursive: true });
    writeFileSync(join(app, "station", "stillfail-pion"), "bin");

    // 1. Happy path: cross-FS move from $tmp goes to $app.new while $app/station/stillfail-pion stays live;
    //    only same-directory renames touch $app.
    mkdirSync(join(m.root, "release", "stillfail", "station"), { recursive: true });
    writeFileSync(join(m.root, "release", "stillfail", "station", "stillfail-pion"), "new-bin");
    execFileSync("tar", ["-czf", join(m.root, "release.tar.gz"), "-C", join(m.root, "release"), "stillfail"]);
    installMvWrapper();
    const ok = m.run();
    assert.equal(ok.status, 0, ok.out);
    const calls = readFileSync(mvLog, "utf8")
      .trim()
      .split("\n")
      .filter((line) => !line.includes("/install.lock/") && !line.includes("/service-template-rev"));
    assert.equal(calls.length, 3, calls.join("\n"));
    assert.match(calls[0]!, new RegExp(`/stillfail\\|${app}\\.new\\|pion=1$`));
    assert.equal(calls[1], `${app}|${app}.old|pion=1`);
    assert.equal(calls[2], `${app}.new|${app}|pion=0`);
    assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "new\n");
    assert.ok(!existsSync(`${app}.new`) && !existsSync(`${app}.old`));

    // 2. Staging failure (e.g. ENOSPC copying from $tmp to $app.new): leaves $app intact and cleans $app.new.
    writeFileSync(join(app, "VERSION"), "old\n");
    mkdirSync(join(app, "station"), { recursive: true });
    writeFileSync(join(app, "station", "stillfail-pion"), "bin");
    writeFileSync(mvLog, "");
    installMvWrapper(`case "$2" in "${app}.new") mkdir -p "$2" && touch "$2/partial"; exit 1 ;; esac`);
    const stageFail = m.run();
    assert.notEqual(stageFail.status, 0, "staging failure must fail the install");
    assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "old\n", "existing app untouched");
    assert.ok(existsSync(join(app, "station", "stillfail-pion")));
    assert.ok(!existsSync(`${app}.new`), "partial app.new cleaned up");

    // 3. Failure moving $app aside ($app -> $app.old): aborts before moving $app.new into $app/app.new.
    writeFileSync(mvLog, "");
    installMvWrapper(`if [ "$1" = "${app}" ] && [ "$2" = "${app}.old" ]; then exit 1; fi`);
    const backupFail = m.run();
    assert.notEqual(backupFail.status, 0, "backup rename failure must fail the install");
    assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "old\n", "existing app untouched");
    assert.ok(!existsSync(join(app, "app.new")), "must not nest app.new inside existing app");
    assert.ok(!existsSync(`${app}.new`) && !existsSync(`${app}.old`));

    // 4. Final rename failure ($app.new -> $app): restores $app.old back to $app and cleans $app.new.
    writeFileSync(mvLog, "");
    installMvWrapper(`if [ "$1" = "${app}.new" ] && [ "$2" = "${app}" ]; then exit 1; fi`);
    const swapFail = m.run();
    assert.notEqual(swapFail.status, 0, "swap failure must fail the install");
    assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "old\n", "previous app restored from app.old");
    assert.ok(existsSync(join(app, "station", "stillfail-pion")));
    assert.ok(!existsSync(`${app}.new`) && !existsSync(`${app}.old`));
  } finally {
    m.done();
  }
});

test("swap_app and handoff rollback atomically exchange app directories without leaving an ENOENT window", () => {
  const m = machine("linux");
  const data = join(m.home, ".stillfail");
  const app = join(data, "app");
  const realMv = execFileSync("sh", ["-c", "command -v mv"], { encoding: "utf8" }).trim();
  const mvLog = join(m.root, "mv.log");
  const installMvWrapper = (extra = "") => {
    writeFileSync(
      join(m.root, "stub", "mv"),
      `#!/bin/sh
pion=0
[ -f "${app}/station/stillfail-pion" ] && pion=1
echo "$1|$2|pion=$pion" >> "${mvLog}"
${extra}
exec "${realMv}" "$@"
`,
      { mode: 0o755 },
    );
  };
  let pid = 0;
  try {
    // Include station/stillfail-pion in the release tarball so both old and new releases carry it.
    mkdirSync(join(m.root, "release", "stillfail", "station"), { recursive: true });
    writeFileSync(join(m.root, "release", "stillfail", "station", "stillfail-pion"), "new-bin");
    execFileSync("tar", ["-czf", join(m.root, "release.tar.gz"), "-C", join(m.root, "release"), "stillfail"]);

    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
    assert.equal(m.run().status, 0, "initial install");

    // 1. Happy path: exchange_dirs swaps $app.new and $app atomically; mv never sees $app -> $app.old or pion=0.
    writeFileSync(join(app, "VERSION"), "old\n");
    writeFileSync(join(app, "station", "stillfail-pion"), "old-bin");
    writeFileSync(mvLog, "");
    installMvWrapper();
    const ok = m.run();
    assert.equal(ok.status, 0, ok.out);
    const okCalls = readFileSync(mvLog, "utf8")
      .trim()
      .split("\n")
      .filter((line) => line && !line.includes("/install.lock/") && !line.includes("/service-template-rev"));
    assert.equal(okCalls.length, 2, okCalls.join("\n"));
    assert.match(okCalls[0]!, new RegExp(`/stillfail\\|${app}\\.new\\|pion=1$`));
    assert.equal(okCalls[1], `${app}.new|${app}.old|pion=1`);
    assert.ok(!okCalls.some((line) => line.startsWith(`${app}|${app}.old|`) || line.includes("pion=0")), okCalls.join("\n"));
    assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "new\n");
    assert.equal(readFileSync(join(app, "station", "stillfail-pion"), "utf8"), "new-bin");
    assert.ok(!existsSync(`${app}.new`) && !existsSync(`${app}.old`));

    // 2. Failure moving old dir aside ($app.new -> $app.old) after atomic exchange: atomically swaps back to old.
    writeFileSync(join(app, "VERSION"), "old\n");
    writeFileSync(join(app, "station", "stillfail-pion"), "old-bin");
    writeFileSync(mvLog, "");
    installMvWrapper(`if [ "$1" = "${app}.new" ] && [ "$2" = "${app}.old" ]; then exit 1; fi`);
    const moveOldFail = m.run();
    assert.notEqual(moveOldFail.status, 0, "failing to move exchanged old dir to app.old must fail the install");
    const failCalls = readFileSync(mvLog, "utf8")
      .trim()
      .split("\n")
      .filter((line) => line && !line.includes("/install.lock/"));
    assert.ok(!failCalls.some((line) => line.includes("pion=0")), failCalls.join("\n"));
    assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "old\n", "old version atomically restored");
    assert.equal(readFileSync(join(app, "station", "stillfail-pion"), "utf8"), "old-bin");
    assert.ok(!existsSync(`${app}.new`) && !existsSync(`${app}.old`));

    // 3. Handoff failure rollback: atomically swaps $app.old back into $app with no $app -> $app.failed and no pion=0.
    writeFileSync(join(app, "VERSION"), "old\n");
    writeFileSync(join(app, "station", "stillfail-pion"), "old-bin");
    writeFileSync(mvLog, "");
    installMvWrapper();
    pid = running(m, data, false);
    const handoffFail = m.run();
    assert.equal(handoffFail.status, 1, handoffFail.out);
    assert.match(handoffFail.out, /the new release did not start/);
    const handoffCalls = readFileSync(mvLog, "utf8")
      .trim()
      .split("\n")
      .filter((line) => line && !line.includes("/install.lock/"));
    assert.ok(
      !handoffCalls.some((line) => line.startsWith(`${app}|${app}.failed|`) || line.includes("pion=0")),
      handoffCalls.join("\n"),
    );
    assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "old\n", "old release atomically restored after handoff failure");
    assert.equal(readFileSync(join(app, "station", "stillfail-pion"), "utf8"), "old-bin");
    assert.ok(!existsSync(`${app}.old`) && !existsSync(`${app}.new`) && !existsSync(`${app}.failed`));
  } finally {
    if (pid) { try { process.kill(pid, "SIGKILL"); } catch {} }
    m.done();
  }
});

test("install.sh refuses to replace an existing station runtime with an incomplete release archive", () => {
  const m = machine("linux");
  const data = join(m.home, ".stillfail");
  const app = join(data, "app");
  try {
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
    assert.equal(m.run().status, 0, "initial install");
    writeFileSync(join(app, "VERSION"), "old\n");
    mkdirSync(join(app, "station"), { recursive: true });
    writeFileSync(join(app, "station", "stillfail-pion"), "old-bin");

    // Default stub archive lacks station/, NODE_VERSION, and node/bin/node: refuse for both update and token re-enroll.
    for (const args of [[], ["tok"]]) {
      const done = m.run(args);
      assert.notEqual(done.status, 0, `args=${JSON.stringify(args)}: ${done.out}`);
      assert.match(done.out, /incomplete release/);
      assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "old\n");
      assert.equal(readFileSync(join(app, "station", "stillfail-pion"), "utf8"), "old-bin");
      assert.ok(!existsSync(`${app}.old`) && !existsSync(`${app}.new`));
    }
  } finally {
    m.done();
  }
});

test("install.sh seeds stillfail-rescue outside app on first install and never overwrites it on subsequent station updates", () => {
  const script = installScript("https://ember.test");
  assert.match(script, /rescue_bin="\$rescue_dir\/bin\/current\/stillfail-rescue"/);
  assert.match(script, /ExecStart="\$rescue_bin" run --data "\$data"/);
  assert.match(script, /Environment="STILLFAIL_DATA=\$data"/);
  assert.match(script, /OOMScoreAdjust=-500/);
  assert.match(script, /Environment="MALLOC_ARENA_MAX=2"/);
  assert.match(script, /RestartPreventExitStatus=0/);
  assert.match(script, /<key>KeepAlive<\/key><dict><key>SuccessfulExit<\/key><false\/><\/dict>/);
  assert.match(script, /<key>ThrottleInterval<\/key><integer>5<\/integer>/);
  assert.match(script, /cmp -s "\$tmp\/rescue\.service" "\$unit_dir\/\$rescue_unit"/);
  assert.match(script, /flock -n "\$rescue_dir\/rescue\.lock"/);

  for (const os of ["mac", "linux"] as const) {
    // Always run through `machine()` so stubbed launchctl/systemctl/uname intercept every service call
    // and never touch the host user's LaunchAgents or systemd user manager.
    const m = machine(os, true);
    try {
      const data = join(m.root, "data");
      const pkgDir = join(m.root, "pkg");
      mkdirSync(join(data, "mesh"), { recursive: true });
      writeFileSync(join(data, "mesh", "cloud.json"), "{}");

      const makeTarball = (ver: string, rescueScript: string): string => {
        const src = join(pkgDir, `src-${ver}`);
        rmSync(src, { recursive: true, force: true });
        mkdirSync(join(src, "stillfail", "bin"), { recursive: true });
        mkdirSync(join(src, "stillfail", "rescue"), { recursive: true });
        writeFileSync(join(src, "stillfail", "VERSION"), `${ver}\n`);
        writeFileSync(join(src, "stillfail", "BUILD"), `${ver === "v1" ? "100" : "101"}\n`);
        writeFileSync(join(src, "stillfail", "bin", "stillfail"), "#!/bin/sh\nexit 0\n");
        chmodSync(join(src, "stillfail", "bin", "stillfail"), 0o755);
        writeFileSync(join(src, "stillfail", "rescue", "stillfail-rescue"), rescueScript);
        chmodSync(join(src, "stillfail", "rescue", "stillfail-rescue"), 0o755);
        const hand = join(m.root, `stillfail-handed.${ver}`);
        mkdirSync(hand, { recursive: true });
        const tar = join(hand, "stillfail.tar.gz");
        execFileSync("tar", ["-czf", tar, "-C", src, "stillfail"]);
        return tar;
      };

      const runWithArchive = (tar: string) =>
        m.run([], { STILLFAIL_DATA: data, STILLFAIL_ARCHIVE: tar }, script);

      const rescueBin = join(data, "rescue", "bin", "current", "stillfail-rescue");
      const rescueService = os === "mac"
        ? join(m.home, "Library", "LaunchAgents", "fail.still.rescue.plist")
        : join(m.home, ".config", "systemd", "user", "stillfail-rescue.service");

      // 1. Failing --self-check seed must be skipped without breaking main station install.
      const r0 = runWithArchive(makeTarball("v0", "#!/bin/sh\nexit 1\n"));
      assert.equal(r0.status, 0, `${os}: ${r0.out}`);
      assert.equal(existsSync(rescueBin), false, `${os}: broken rescue binary must not be seeded`);
      assert.equal(existsSync(rescueService), false, `${os}: broken rescue must not register a service`);

      // 2. Valid seed on install populates <data>/rescue/bin/current/stillfail-rescue, VERSION, and its OS service.
      writeFileSync(join(m.home, "said"), "");
      const v1Body = "#!/bin/sh\n# rescue-v1\n[ \"$1\" = \"--self-check\" ] && echo ok && exit 0\nexit 0\n";
      const r1 = runWithArchive(makeTarball("v1", v1Body));
      assert.equal(r1.status, 0, `${os}: ${r1.out}`);
      assert.equal(readFileSync(rescueBin, "utf8"), v1Body, os);
      assert.equal(readFileSync(join(data, "rescue", "VERSION"), "utf8").trim(), "0.1.100", os);
      assert.equal(existsSync(rescueService), true, `${os}: rescue service file written`);
      if (os === "mac") {
        assert.match(r1.said, /^launchctl bootstrap gui\/\d+ \S+fail\.still\.rescue\.plist$/m, os);
      } else {
        assert.match(r1.said, /^systemctl --user restart stillfail-rescue\.service$/m, os);
      }

      // 3. Routine station update to v2 MUST NOT overwrite existing rescue/bin/current/stillfail-rescue.
      writeFileSync(join(m.home, "said"), "");
      const v2Body = "#!/bin/sh\n# rescue-v2\n[ \"$1\" = \"--self-check\" ] && echo ok && exit 0\nexit 0\n";
      const r2 = runWithArchive(makeTarball("v2", v2Body));
      assert.equal(r2.status, 0, `${os}: ${r2.out}`);
      assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8").trim(), "v2", os);
      assert.equal(readFileSync(rescueBin, "utf8"), v1Body, `${os}: existing rescue binary must stay isolated from daily station updates`);
      if (os === "mac") {
        assert.doesNotMatch(r2.said, /launchctl bootout \S*fail\.still\.rescue/, `${os}: unchanged rescue plist is not booted out`);
      } else {
        assert.doesNotMatch(r2.said, /systemctl --user restart stillfail-rescue\.service/, `${os}: unchanged active rescue unit is not restarted`);

        // 4. A unit that differs only in the name people read (the product's, still.fail's on monoid before) is put
        //    right without a restart; any other difference restarts it.
        const unit = readFileSync(rescueService, "utf8");
        assert.match(unit, /^Description=still\.fail rescue daemon$/m);
        for (const [was, restarts] of [[unit.replace(/^Description=.*$/m, "Description=other rescue daemon"), false], [unit.replace("RestartSec=3", "RestartSec=9"), true]] as const) {
          writeFileSync(rescueService, was);
          writeFileSync(join(m.home, "said"), "");
          const r3 = runWithArchive(makeTarball("v2", v2Body));
          assert.equal(r3.status, 0, r3.out);
          assert.equal(readFileSync(rescueService, "utf8"), unit);
          assert.equal(/systemctl --user restart stillfail-rescue\.service/.test(r3.said), restarts, r3.said);
        }
      }
    } finally {
      m.done();
    }
  }
});

test("STILLFAIL_CONTAINER skips launchd and user systemd for both station and rescue even when both are available on PATH", () => {
  const script = installScript("https://ember.test");
  for (const os of ["mac", "linux"] as const) {
    const m = machine(os, true);
    const data = join(m.root, "data");
    let pid = 0;
    try {
      const pkgDir = join(m.root, "pkg");
      mkdirSync(join(data, "mesh"), { recursive: true });
      writeFileSync(join(data, "mesh", "cloud.json"), "{}");

      const makeTarball = (ver: string, rescueScript: string): string => {
        const src = join(pkgDir, `src-${ver}`);
        rmSync(src, { recursive: true, force: true });
        mkdirSync(join(src, "stillfail", "bin"), { recursive: true });
        mkdirSync(join(src, "stillfail", "rescue"), { recursive: true });
        writeFileSync(join(src, "stillfail", "VERSION"), `${ver}\n`);
        writeFileSync(join(src, "stillfail", "BUILD"), `${ver === "v1" ? "100" : "101"}\n`);
        writeFileSync(join(src, "stillfail", "bin", "stillfail"), "#!/bin/sh\nexit 0\n");
        chmodSync(join(src, "stillfail", "bin", "stillfail"), 0o755);
        writeFileSync(join(src, "stillfail", "rescue", "stillfail-rescue"), rescueScript);
        chmodSync(join(src, "stillfail", "rescue", "stillfail-rescue"), 0o755);
        const hand = join(m.root, `stillfail-handed.${ver}`);
        mkdirSync(hand, { recursive: true });
        const tar = join(hand, "stillfail.tar.gz");
        execFileSync("tar", ["-czf", tar, "-C", src, "stillfail"]);
        return tar;
      };

      const v1Body = "#!/bin/sh\n# rescue-v1\n[ \"$1\" = \"--self-check\" ] && echo ok && exit 0\nexit 0\n";
      const r1 = m.run([], { STILLFAIL_DATA: data, STILLFAIL_ARCHIVE: makeTarball("v1", v1Body), STILLFAIL_CONTAINER: "1" }, script);
      assert.equal(r1.status, 0, `${os}: ${r1.out}`);
      assert.doesNotMatch(r1.said, /launchctl|systemctl|loginctl/, `${os}: container mode must not call host service managers`);
      assert.match(r1.out, /still\.fail 的容器|still\.fail's container/, os);
      assert.equal(readFileSync(join(data, "rescue", "bin", "current", "stillfail-rescue"), "utf8"), v1Body, os);
      assert.equal(readFileSync(join(data, "rescue", "VERSION"), "utf8").trim(), "0.1.100", os);
      assert.equal(existsSync(join(m.home, "Library", "LaunchAgents")), false, `${os}: no LaunchAgents created`);
      assert.equal(existsSync(join(m.home, ".config", "systemd")), false, `${os}: no systemd units created`);
      assert.equal(existsSync(join(data, "stillfail.pid")), false, `${os}: container entrypoint starts station`);
      assert.equal(existsSync(join(data, "rescue", "rescue.pid")), false, `${os}: container entrypoint supervises rescue`);

      // Updating a running station in container mode drains and ends the station PID without calling launchctl/systemctl.
      const fake = join(m.root, "stillfail-station");
      writeFileSync(
        fake,
        `#!/bin/sh\ntrap 'echo drain >> "${m.root}/told"; echo idle > "${data}/run/drained"' USR1\ntrap 'echo end >> "${m.root}/told"; exit 0' TERM\ntouch "${m.root}/listening"\nwhile :; do sleep 0.2; done\n`,
        { mode: 0o755 },
      );
      pid = Number(execFileSync("sh", ["-c", `"${fake}" --data "${data}" </dev/null >/dev/null 2>&1 & echo $!`], { encoding: "utf8" }));
      while (!existsSync(join(m.root, "listening"))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      mkdirSync(join(data, "run"), { recursive: true });
      writeFileSync(join(data, "run", "station.json"), `{"pid": ${pid}, "startedAt": 1700000000000, "handoff": 1, "drain": 1}`);
      writeFileSync(join(m.home, "said"), "");

      const v2Body = "#!/bin/sh\n# rescue-v2\n[ \"$1\" = \"--self-check\" ] && echo ok && exit 0\nexit 0\n";
      const r2 = m.run([], { STILLFAIL_DATA: data, STILLFAIL_ARCHIVE: makeTarball("v2", v2Body), STILLFAIL_CONTAINER: "1" }, script);
      assert.equal(r2.status, 0, `${os}: ${r2.out}`);
      assert.equal(readFileSync(join(m.root, "told"), "utf8"), "drain\nend\n", `${os}: drained and stopped station PID`);
      assert.doesNotMatch(r2.said, /launchctl|systemctl|loginctl/, `${os}: container update must not call host service managers`);
      assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8").trim(), "v2", os);
      assert.equal(readFileSync(join(data, "rescue", "bin", "current", "stillfail-rescue"), "utf8"), v1Body, os);
    } finally {
      if (pid) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
      m.done();
    }
  }
});

test("install.sh defers to a system-level rescue unit targeting the same data dir and cleans stale user units", () => {
  const script = installScript("https://ember.test");
  const makeTarball = (root: string, ver: string): string => {
    const src = join(root, "pkg", `src-${ver}`);
    rmSync(src, { recursive: true, force: true });
    mkdirSync(join(src, "stillfail", "bin"), { recursive: true });
    mkdirSync(join(src, "stillfail", "rescue"), { recursive: true });
    writeFileSync(join(src, "stillfail", "VERSION"), `${ver}\n`);
    writeFileSync(join(src, "stillfail", "BUILD"), "100\n");
    writeFileSync(join(src, "stillfail", "bin", "stillfail"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(src, "stillfail", "bin", "stillfail"), 0o755);
    const rescueBody = "#!/bin/sh\n[ \"$1\" = \"--self-check\" ] && echo ok && exit 0\nexit 0\n";
    writeFileSync(join(src, "stillfail", "rescue", "stillfail-rescue"), rescueBody);
    chmodSync(join(src, "stillfail", "rescue", "stillfail-rescue"), 0o755);
    const hand = join(root, `stillfail-handed.${ver}`);
    mkdirSync(hand, { recursive: true });
    const tar = join(hand, "stillfail.tar.gz");
    execFileSync("tar", ["-czf", tar, "-C", src, "stillfail"]);
    return tar;
  };
  const setupData = (data: string) => {
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), "{}");
  };
  const assertMissingLink = (p: string, msg: string) => {
    assert.throws(() => lstatSync(p), { code: "ENOENT" }, msg);
  };

  // 1. /usr/lib/systemd/system/stillfail-rescue.service matching --data <data>:
  //    seeds binary, disables/removes stale user unit and wants symlink, reloads user daemon, keeps system unit untouched.
  {
    const m = machine("linux", true);
    try {
      const data = join(m.root, "my data");
      setupData(data);
      const tar = makeTarball(m.root, "v1");
      const sysUnit = join(m.sysLib, "stillfail-rescue.service");
      const sysBody = `[Unit]\nDescription=system rescue\n[Service]\nExecStart="/opt/stillfail-rescue" run --data "${data}"\n`;
      mkdirSync(m.sysLib, { recursive: true });
      writeFileSync(sysUnit, sysBody);
      const userDir = join(m.home, ".config", "systemd", "user");
      const wantsDir = join(userDir, "default.target.wants");
      const userUnit = join(userDir, "stillfail-rescue.service");
      const wantsLink = join(wantsDir, "stillfail-rescue.service");
      mkdirSync(wantsDir, { recursive: true });
      writeFileSync(userUnit, `[Service]\nExecStart=/old/stillfail-rescue run --data "${data}"\n`);
      symlinkSync(userUnit, wantsLink);

      const r1 = m.run([], { STILLFAIL_DATA: `${data}/`, STILLFAIL_ARCHIVE: tar }, script);
      assert.equal(r1.status, 0, r1.out);
      assert.equal(existsSync(join(data, "rescue", "bin", "current", "stillfail-rescue")), true, "rescue binary still seeded");
      assert.equal(readFileSync(join(data, "rescue", "VERSION"), "utf8").trim(), "0.1.100");
      assertMissingLink(userUnit, "stale user rescue unit removed");
      assertMissingLink(wantsLink, "stale wants symlink removed");
      assert.equal(existsSync(join(data, "rescue", "rescue.pid")), false, "must not spawn nohup rescue");
      assert.equal(readFileSync(sysUnit, "utf8"), sysBody, "system unit untouched");
      assert.match(r1.said, /^systemctl --user disable --now stillfail-rescue\.service$/m);
      assert.match(r1.said, /^systemctl --user daemon-reload$/m);
      assert.doesNotMatch(r1.said, /^systemctl --user (enable|restart|start) stillfail-rescue\.service$/m);

      // Steady state: no stale user unit left, so systemctl --user is not called for rescue at all.
      writeFileSync(join(m.home, "said"), "");
      const r2 = m.run([], { STILLFAIL_DATA: data, STILLFAIL_ARCHIVE: makeTarball(m.root, "v2") }, script);
      assert.equal(r2.status, 0, r2.out);
      assertMissingLink(userUnit, "steady state leaves no user unit");
      assert.doesNotMatch(r2.said, /stillfail-rescue\.service/);
    } finally {
      m.done();
    }
  }

  // 2. /etc/systemd/system/stillfail-rescue.service with multi-entry Environment= STILLFAIL_DATA=...
  //    while PID 1 is systemd (/run/systemd/system exists) and user systemd bus is unavailable:
  //    - when user@<uid>.service is confirmed stopped: removes stale user unit and wants symlink without systemctl --user or nohup;
  //    - when it is in any other state, or the query fails (even one that printed "inactive"): keeps user unit for retry,
  //      removes wants symlink, warns.
  for (const [label, answer, removed, said] of [
    ["inactive", "echo inactive; exit 0", true, ""],
    ["active", "echo active; exit 0", false, "active"],
    ["deactivating", "echo deactivating; exit 0", false, "deactivating"],
    ["empty answer", "exit 0", false, "in an unknown state"],
    ["query failed", "exit 1", false, "in an unknown state"],
    ["query failed after answering", "echo inactive; exit 1", false, "in an unknown state"],
  ] as const) {
    const m = machine("linux", false);
    try {
      const data = join(m.root, "data");
      setupData(data);
      const tar = makeTarball(m.root, "v1");
      mkdirSync(m.sysRun, { recursive: true });
      mkdirSync(m.sysEtc, { recursive: true });
      writeFileSync(join(m.sysEtc, "stillfail-rescue.service"), `[Service]\nEnvironment="MALLOC_ARENA_MAX=2" "STILLFAIL_DATA=${data}"\nExecStart=/opt/rescue run\n`);
      writeFileSync(
        join(m.root, "stub", "systemctl"),
        `#!/bin/sh\necho "systemctl $*" >> "$HOME/said"\ncase "$*" in "show -p ActiveState --value user@"*.service) ${answer} ;; esac\nexit 1\n`,
        { mode: 0o755 },
      );
      const userDir = join(m.home, ".config", "systemd", "user");
      const wantsDir = join(userDir, "default.target.wants");
      const userUnit = join(userDir, "stillfail-rescue.service");
      const wantsLink = join(wantsDir, "stillfail-rescue.service");
      mkdirSync(wantsDir, { recursive: true });
      writeFileSync(userUnit, `[Service]\nEnvironment="STILLFAIL_DATA=${data}"\nExecStart=/old/stillfail-rescue run\n`);
      symlinkSync(userUnit, wantsLink);

      const r = m.run([], { STILLFAIL_DATA: data, STILLFAIL_ARCHIVE: tar }, script);
      assert.equal(r.status, 0, r.out);
      assert.equal(existsSync(join(data, "rescue", "bin", "current", "stillfail-rescue")), true);
      assertMissingLink(wantsLink, "stale wants symlink removed when user bus is unavailable");
      assert.equal(existsSync(join(data, "rescue", "rescue.pid")), false, "must not fall through to nohup");
      assert.doesNotMatch(r.said, /systemctl --user (disable|restart|start|enable) stillfail-rescue\.service/);
      assert.match(r.said, /^systemctl show -p ActiveState --value user@\d+\.service$/m, label);
      if (removed) {
        assertMissingLink(userUnit, "stale user unit removed when user@<uid>.service is confirmed stopped");
        assert.doesNotMatch(r.out, /user systemd bus unreachable/);
      } else {
        assert.equal(existsSync(userUnit), true, `${label}: user unit kept unless user@<uid>.service is known to be stopped`);
        assert.match(r.out, new RegExp(`warning: user systemd bus unreachable while user@\\d+\\.service is ${said};`), label);
      }
    } finally {
      m.done();
    }
  }

  // 3. Non-systemd host (no /run/systemd/system) with leftover system unit file: must NOT skip nohup or delete user unit.
  {
    const m = machine("linux", false);
    try {
      const data = join(m.root, "data");
      setupData(data);
      const tar = makeTarball(m.root, "v1");
      mkdirSync(m.sysLib, { recursive: true });
      writeFileSync(join(m.sysLib, "stillfail-rescue.service"), `[Service]\nExecStart=/opt/rescue run --data ${data}\n`);
      const userDir = join(m.home, ".config", "systemd", "user");
      const userUnit = join(userDir, "stillfail-rescue.service");
      mkdirSync(userDir, { recursive: true });
      writeFileSync(userUnit, `[Service]\nExecStart=/old/stillfail-rescue run --data ${data}\n`);

      const r = m.run([], { STILLFAIL_DATA: data, STILLFAIL_ARCHIVE: tar }, script);
      assert.equal(r.status, 0, r.out);
      assert.equal(existsSync(userUnit), true, "non-systemd host must not delete user unit");
      assert.equal(existsSync(join(data, "rescue", "rescue.pid")), true, "non-systemd host must still start rescue via nohup");
    } finally {
      m.done();
    }
  }

  // 4. /run/systemd/system precedence (/etc > /run > /usr/lib), including /run runtime units and /run /dev/null masks.
  {
    const m = machine("linux", true);
    try {
      const data = join(m.root, "data");
      setupData(data);
      const tar = makeTarball(m.root, "v1");
      mkdirSync(m.sysRun, { recursive: true });
      writeFileSync(join(m.sysRun, "stillfail-rescue.service"), `[Service]\nExecStart=/opt/rescue run --data ${data}\n`);
      const userUnit = join(m.home, ".config", "systemd", "user", "stillfail-rescue.service");
      const rRun = m.run([], { STILLFAIL_DATA: data, STILLFAIL_ARCHIVE: tar }, script);
      assert.equal(rRun.status, 0, rRun.out);
      assertMissingLink(userUnit, "/run/systemd/system unit suppresses user unit");
    } finally {
      m.done();
    }
  }
  {
    const m = machine("linux", true);
    try {
      const data = join(m.root, "data");
      setupData(data);
      const tar = makeTarball(m.root, "v1");
      mkdirSync(m.sysLib, { recursive: true });
      writeFileSync(join(m.sysLib, "stillfail-rescue.service"), `[Service]\nExecStart=/opt/rescue run --data ${data}\n`);
      mkdirSync(m.sysRun, { recursive: true });
      symlinkSync("/dev/null", join(m.sysRun, "stillfail-rescue.service"));
      const userUnit = join(m.home, ".config", "systemd", "user", "stillfail-rescue.service");
      const rMask = m.run([], { STILLFAIL_DATA: data, STILLFAIL_ARCHIVE: tar }, script);
      assert.equal(rMask.status, 0, rMask.out);
      assert.equal(existsSync(userUnit), true, "/run /dev/null mask shadows /usr/lib unit");
      assert.match(rMask.said, /^systemctl --user restart stillfail-rescue\.service$/m);
    } finally {
      m.done();
    }
  }

  // 5. ExecStart --data vs Environment STILLFAIL_DATA precedence, systemd quoting/escaping, resets, and empty clears (matches main.rs parse_cli).
  for (const [label, body, shouldDefer] of [
    ["quoted-flag-and-value-match", (d: string) => `[Service]\nExecStart=/opt/rescue run "--data" "${d}"\n`, true],
    ["env-matches-quoted-exec-other", (d: string) => `[Service]\nEnvironment="STILLFAIL_DATA=${d}"\nExecStart=/opt/rescue run "--data" "/data/other"\n`, false],
    ["flag-text-inside-data-value", (d: string) => `[Service]\nExecStart=/opt/rescue run --data "/data/other --data ${d}"\n`, false],
    ["env-key-inside-other-value", (d: string) => `[Service]\nEnvironment="NOTE=STILLFAIL_DATA=${d}"\nExecStart=/opt/rescue run\n`, false],
    ["env-matches-exec-other", (d: string) => `[Service]\nEnvironment="STILLFAIL_DATA=${d}"\nExecStart=/opt/rescue run --data /data/other\n`, false],
    ["env-other-exec-matches", (d: string) => `[Service]\nEnvironment="STILLFAIL_DATA=/data/other"\nExecStart=/opt/rescue run --data ${d}\n`, true],
    ["last-data-flag-other", (d: string) => `[Service]\nExecStart=/opt/rescue run --data ${d} --data /data/other\n`, false],
    ["last-data-flag-matches", (d: string) => `[Service]\nExecStart=/opt/rescue run --data /data/other --data=${d}\n`, true],
    ["exec-reset-other", (d: string) => `[Service]\nExecStart=/opt/rescue run --data ${d}\nExecStart=\nExecStart=/opt/rescue run --data /data/other\n`, false],
    ["env-reset-bare", (d: string) => `[Service]\nEnvironment="STILLFAIL_DATA=${d}"\nEnvironment=\nExecStart=/opt/rescue run\n`, false],
    ["env-cleared-empty", (d: string) => `[Service]\nEnvironment="STILLFAIL_DATA=${d}"\nEnvironment="STILLFAIL_DATA="\nExecStart=/opt/rescue run\n`, false],
    ["continued-line-matches", (d: string) => `[Service]\nExecStart=/opt/rescue run \\\n  # a comment inside \\\n  ; and another\n    --data \\\n    ${d}\n`, true],
    ["continued-line-other", (d: string) => `[Service]\nEnvironment="STILLFAIL_DATA=${d}"\nExecStart=/opt/rescue run \\\n    --data /data/other\n`, false],
    ["continued-line-at-end-of-file", (d: string) => `[Service]\nExecStart=/opt/rescue run --data ${d} \\`, true],
    ["escaped-backslash-does-not-continue", (d: string) => `[Service]\nEnvironment=NOTE=x\\\\\nExecStart=/opt/rescue run --data ${d}\n`, true],
    ["comment-does-not-continue", (d: string) => `[Service]\n# note \\\nExecStart=/opt/rescue run --data ${d}\n`, true],
    ["masked", (d: string) => `[Service]\nExecStart=/opt/rescue run --data ${d}\n`, false],
    ["other-data", (d: string) => `[Service]\n# ExecStart=/opt/rescue run --data ${d}\nExecStart=/opt/rescue run --data /data/other\n`, false],
    ["prefix-collision", (d: string) => `[Service]\nExecStart=/opt/rescue run --data=${d}2\n`, false],
  ] as const) {
    const m = machine("linux", true);
    try {
      const data = join(m.root, "data");
      setupData(data);
      const tar = makeTarball(m.root, "v1");
      mkdirSync(m.sysLib, { recursive: true });
      writeFileSync(join(m.sysLib, "stillfail-rescue.service"), `[Service]\nExecStart=/opt/rescue run --data ${data}\n`);
      mkdirSync(m.sysEtc, { recursive: true });
      if (label === "masked") {
        symlinkSync("/dev/null", join(m.sysEtc, "stillfail-rescue.service"));
      } else {
        writeFileSync(join(m.sysEtc, "stillfail-rescue.service"), body(data));
      }
      const userUnit = join(m.home, ".config", "systemd", "user", "stillfail-rescue.service");
      const r = m.run([], { STILLFAIL_DATA: data, STILLFAIL_ARCHIVE: tar }, script);
      assert.equal(r.status, 0, `${label}: ${r.out}`);
      if (shouldDefer) {
        assertMissingLink(userUnit, `${label}: user unit must not be written`);
        assert.doesNotMatch(r.said, /^systemctl --user restart stillfail-rescue\.service$/m, label);
      } else {
        assert.equal(existsSync(userUnit), true, `${label}: user unit must be written`);
        assert.match(r.said, /^systemctl --user restart stillfail-rescue\.service$/m, label);
      }
    } finally {
      m.done();
    }
  }

  // 6. Cross-product fresh install (monoid origin):
  //    - must not create competing monoid-rescue.service;
  //    - cleans a stale stillfail-rescue.service that targets the SAME $data;
  //    - leaves a stale stillfail-rescue.service that targets a DIFFERENT directory untouched.
  for (const [sameTarget, expectRemoved] of [
    [true, true],
    [false, false],
  ] as const) {
    const m = machine("linux", true);
    try {
      const data = join(m.root, "data");
      setupData(data);
      const tar = makeTarball(m.root, "v1");
      mkdirSync(m.sysLib, { recursive: true });
      writeFileSync(join(m.sysLib, "stillfail-rescue.service"), `[Service]\nExecStart=/opt/rescue run --data ${data}\n`);
      const userDir = join(m.home, ".config", "systemd", "user");
      const wantsDir = join(userDir, "default.target.wants");
      mkdirSync(wantsDir, { recursive: true });
      const monoidUserUnit = join(userDir, "monoid-rescue.service");
      const stillfailUserUnit = join(userDir, "stillfail-rescue.service");
      const stillfailWants = join(wantsDir, "stillfail-rescue.service");
      writeFileSync(stillfailUserUnit, `[Service]\nEnvironment="STILLFAIL_DATA=${sameTarget ? data : "/tmp/unrelated"}"\n`);
      symlinkSync(stillfailUserUnit, stillfailWants);

      const r = m.run([], { STILLFAIL_DATA: data, STILLFAIL_ARCHIVE: tar }, installScript("https://app.monoid.build"));
      assert.equal(r.status, 0, r.out);
      assertMissingLink(monoidUserUnit, "must not create competing monoid-rescue.service");
      if (expectRemoved) {
        assertMissingLink(stillfailUserUnit, "cross-product user unit targeting same data must be removed");
        assertMissingLink(stillfailWants, "cross-product wants symlink must be removed");
        assert.match(r.said, /^systemctl --user disable --now stillfail-rescue\.service$/m);
      } else {
        assert.equal(existsSync(stillfailUserUnit), true, "user unit targeting another dir must stay untouched");
        assert.equal(lstatSync(stillfailWants).isSymbolicLink(), true, "unrelated wants symlink must stay untouched");
        assert.doesNotMatch(r.said, /systemctl --user (enable|restart|start|disable) (monoid|stillfail)-rescue\.service/);
      }
    } finally {
      m.done();
    }
  }

  // 7. User unit /dev/null mask is preserved (monoid-machine PR #320), while lingering wants symlink is removed.
  {
    const m = machine("linux", true);
    try {
      const data = join(m.root, "data");
      setupData(data);
      const tar = makeTarball(m.root, "v1");
      mkdirSync(m.sysLib, { recursive: true });
      writeFileSync(join(m.sysLib, "stillfail-rescue.service"), `[Service]\nExecStart=/opt/rescue run --data ${data}\n`);
      const userDir = join(m.home, ".config", "systemd", "user");
      const wantsDir = join(userDir, "default.target.wants");
      mkdirSync(wantsDir, { recursive: true });
      const userUnit = join(userDir, "stillfail-rescue.service");
      const wantsLink = join(wantsDir, "stillfail-rescue.service");
      symlinkSync("/dev/null", userUnit);
      symlinkSync(userUnit, wantsLink);

      const r = m.run([], { STILLFAIL_DATA: data, STILLFAIL_ARCHIVE: tar }, script);
      assert.equal(r.status, 0, r.out);
      assert.equal(lstatSync(userUnit).isSymbolicLink(), true, "user /dev/null mask must stay a symlink");
      assert.equal(readlinkSync(userUnit), "/dev/null", "user /dev/null mask must be preserved");
      assertMissingLink(wantsLink, "lingering wants symlink removed even for masked unit");
      assert.match(r.said, /^systemctl --user daemon-reload$/m);
      assert.doesNotMatch(r.said, /systemctl --user disable --now stillfail-rescue\.service/);
    } finally {
      m.done();
    }
  }

  // 8. When systemctl --user disable --now fails, keep the unit file for retry, remove wants symlink, and warn without aborting.
  {
    const m = machine("linux", true);
    try {
      const data = join(m.root, "data");
      setupData(data);
      const tar = makeTarball(m.root, "v1");
      mkdirSync(m.sysLib, { recursive: true });
      writeFileSync(join(m.sysLib, "stillfail-rescue.service"), `[Service]\nExecStart=/opt/rescue run --data ${data}\n`);
      writeFileSync(join(m.root, "stub", "systemctl"), '#!/bin/sh\necho "systemctl $*" >> "$HOME/said"\n[ "$1" = "--user" ] && [ "$2" = "disable" ] && exit 1\nexit 0\n', { mode: 0o755 });
      const userDir = join(m.home, ".config", "systemd", "user");
      const wantsDir = join(userDir, "default.target.wants");
      mkdirSync(wantsDir, { recursive: true });
      const userUnit = join(userDir, "stillfail-rescue.service");
      const wantsLink = join(wantsDir, "stillfail-rescue.service");
      writeFileSync(userUnit, `[Service]\nExecStart=/old/stillfail-rescue run --data ${data}\n`);
      symlinkSync(userUnit, wantsLink);

      const r = m.run([], { STILLFAIL_DATA: data, STILLFAIL_ARCHIVE: tar }, script);
      assert.equal(r.status, 0, r.out);
      assert.equal(existsSync(userUnit), true, "unit file must stay on disable --now failure for retry");
      assertMissingLink(wantsLink, "wants symlink removed to stop next-login autostart");
      assert.match(r.out, /warning: failed to disable user rescue unit stillfail-rescue\.service/);
    } finally {
      m.done();
    }
  }

  // 9. Legacy unit with no --data and no STILLFAIL_DATA: cleaned only for default $HOME/.stillfail, untouched for custom $data.
  //    Also verifies NOTE=STILLFAIL_DATA=<custom> is parsed as "none" (not a match) and an unreadable unit (000) is kept with a warning.
  for (const useDefaultData of [true, false] as const) {
    const m = machine("linux", true);
    try {
      const data = useDefaultData ? join(m.home, ".stillfail") : join(m.root, "custom");
      setupData(data);
      const tar = makeTarball(m.root, "v1");
      mkdirSync(m.sysLib, { recursive: true });
      writeFileSync(join(m.sysLib, "stillfail-rescue.service"), `[Service]\nExecStart=/opt/rescue run --data ${data}\n`);
      const userDir = join(m.home, ".config", "systemd", "user");
      mkdirSync(userDir, { recursive: true });
      const userUnit = join(userDir, "stillfail-rescue.service");
      writeFileSync(userUnit, useDefaultData ? "[Service]\nExecStart=/old/stillfail-rescue run\n" : `[Service]\nEnvironment="NOTE=STILLFAIL_DATA=${data}"\nExecStart=/old/stillfail-rescue run\n`);

      const r = m.run([], { STILLFAIL_DATA: data, STILLFAIL_ARCHIVE: tar }, script);
      assert.equal(r.status, 0, r.out);
      if (useDefaultData) {
        assertMissingLink(userUnit, "default-dir legacy unit without explicit data must be cleaned");
      } else {
        assert.equal(existsSync(userUnit), true, "custom-dir install must not delete unspecified legacy user unit");
      }
    } finally {
      m.done();
    }
  }
  if (process.getuid?.() !== 0) {
    const m = machine("linux", true);
    const userUnit = join(m.home, ".config", "systemd", "user", "stillfail-rescue.service");
    try {
      const data = join(m.home, ".stillfail");
      setupData(data);
      const tar = makeTarball(m.root, "v1");
      mkdirSync(m.sysLib, { recursive: true });
      writeFileSync(join(m.sysLib, "stillfail-rescue.service"), `[Service]\nExecStart=/opt/rescue run --data ${data}\n`);
      mkdirSync(join(m.home, ".config", "systemd", "user"), { recursive: true });
      writeFileSync(userUnit, `[Service]\nExecStart=/old/stillfail-rescue run --data ${data}\n`);
      chmodSync(userUnit, 0o000);

      const r = m.run([], { STILLFAIL_DATA: data, STILLFAIL_ARCHIVE: tar }, script);
      assert.equal(r.status, 0, r.out);
      assert.equal(existsSync(userUnit), true, "unreadable user unit must be preserved, not treated as unspecified default");
      assert.match(r.out, /warning: cannot read or parse user rescue unit stillfail-rescue\.service/);
      assert.doesNotMatch(r.said, /systemctl --user disable --now stillfail-rescue\.service/);
    } finally {
      if (existsSync(userUnit)) chmodSync(userUnit, 0o600);
      m.done();
    }
  }

  // 10. Default-dir install keeps a user unit (and its wants symlink) whose directory is set on a continued line, or
  //     cannot be told because of an unclosed quote or an escape the installer does not resolve.
  for (const [label, body, warns] of [
    ["continued line", () => "ExecStart=/opt/rescue run \\\n    --data /data/B\n", false],
    ["unclosed quote", (d: string) => `ExecStart=/opt/rescue run --data "${d}\n`, true],
    ["unclosed quote before the flag", () => "ExecStart=/opt/rescue 'run --data /data/B\n", true],
    ["hex escape", () => "ExecStart=/opt/rescue run --data /data/\\x41\n", true],
    ["hex escape in the flag", () => 'ExecStart=/opt/rescue run "--d\\x61ta" /data/B\n', true],
    ["escaped environment", () => 'Environment="STILLFAIL\\x5fDATA=/data/B"\nExecStart=/opt/rescue run\n', true],
  ] as const) {
    const m = machine("linux", true);
    try {
      const data = join(m.home, ".stillfail");
      setupData(data);
      const tar = makeTarball(m.root, "v1");
      mkdirSync(m.sysLib, { recursive: true });
      writeFileSync(join(m.sysLib, "stillfail-rescue.service"), `[Service]\nExecStart=/opt/rescue run --data ${data}\n`);
      const userDir = join(m.home, ".config", "systemd", "user");
      const userUnit = join(userDir, "stillfail-rescue.service");
      const wantsLink = join(userDir, "default.target.wants", "stillfail-rescue.service");
      mkdirSync(join(userDir, "default.target.wants"), { recursive: true });
      const unit = `[Service]\n${body(data)}`;
      writeFileSync(userUnit, unit);
      symlinkSync(userUnit, wantsLink);

      const r = m.run([], { STILLFAIL_DATA: data, STILLFAIL_ARCHIVE: tar }, script);
      assert.equal(r.status, 0, `${label}: ${r.out}`);
      assert.equal(readFileSync(userUnit, "utf8"), unit, `${label}: user unit must be preserved`);
      assert.equal(lstatSync(wantsLink).isSymbolicLink(), true, `${label}: wants symlink must be preserved`);
      assert.equal(/warning: cannot read or parse user rescue unit stillfail-rescue\.service/.test(r.out), warns, `${label}: ${r.out}`);
      assert.doesNotMatch(r.said, /systemctl --user (disable|enable|restart|start).* stillfail-rescue\.service/, label);
    } finally {
      m.done();
    }
  }

  // 11. STILLFAIL_CONTAINER=1 ignores system rescue unit and never invokes systemctl or deletes user unit files.
  {
    const m = machine("linux", true);
    try {
      const data = join(m.root, "data");
      setupData(data);
      const tar = makeTarball(m.root, "v1");
      mkdirSync(m.sysLib, { recursive: true });
      writeFileSync(join(m.sysLib, "stillfail-rescue.service"), `[Service]\nExecStart=/opt/rescue run --data ${data}\n`);
      const userDir = join(m.home, ".config", "systemd", "user");
      const userUnit = join(userDir, "stillfail-rescue.service");
      mkdirSync(userDir, { recursive: true });
      writeFileSync(userUnit, `[Service]\nExecStart=/old/stillfail-rescue run --data ${data}\n`);

      const r = m.run([], { STILLFAIL_DATA: data, STILLFAIL_ARCHIVE: tar, STILLFAIL_CONTAINER: "1" }, script);
      assert.equal(r.status, 0, r.out);
      assert.equal(existsSync(userUnit), true, "container mode must leave unit files untouched");
      assert.doesNotMatch(r.said, /systemctl|loginctl/);
    } finally {
      m.done();
    }
  }
});

test("install.lock reclaims stale locks on boot_id or process-signature mismatch and ages empty locks by mtime", () => {
  const m = machine("linux");
  const data = join(m.home, ".stillfail");
  const lockDir = join(data, "run", "install.lock");
  try {
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');

    // 1. Alive PID (this test process) with mismatched boot_id in meta -> reclaimed immediately.
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, "meta"), "00000000-0000-0000-0000-000000000000\nMon Jan 1 00:00:00 2020 /bin/other\n");
    writeFileSync(join(lockDir, "pid"), `${process.pid}\n`);
    const r1 = m.run();
    assert.equal(r1.status, 0, `stale boot_id lock must be reclaimed: ${r1.out}`);
    assert.equal(existsSync(lockDir), false, "lock dir cleaned up on exit");

    // 2. Alive PID with mismatched process signature (PID reuse) -> reclaimed immediately.
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, "meta"), "\nMon Jan 1 00:00:00 2020 /bin/unrelated-reused-pid\n");
    writeFileSync(join(lockDir, "pid"), `${process.pid}\n`);
    const r2 = m.run();
    assert.equal(r2.status, 0, `reused PID lock must be reclaimed: ${r2.out}`);
    assert.equal(existsSync(lockDir), false, "lock dir cleaned up on exit");

    // 3. Empty lock dir with old mtime (>30s ago) -> reclaimed immediately without waiting 30s.
    mkdirSync(lockDir, { recursive: true });
    const oldTime = new Date(Date.now() - 60_000);
    execFileSync("touch", ["-d", oldTime.toISOString(), lockDir]);
    const r3 = m.run();
    assert.equal(r3.status, 0, `aged empty lock dir must be reclaimed by mtime: ${r3.out}`);
    assert.equal(existsSync(lockDir), false, "lock dir cleaned up on exit");
  } finally {
    m.done();
  }
});

// Windows on ARM64's station (scripts/release.sh win32-arm64): its release, the test channel's, its Node (nodejs.org's
// ARM64 zip), each served as x64's are, and still.fail's for another cloud to read.
test("Windows on ARM64's station release, its kept archives and deltas, and its Node are served as x64's", () => {
  const sha = "0123456789abcdef".repeat(4);
  const zips = [
    "stillfail-station-win32-arm64.zip", "beta/stillfail-station-win32-arm64.zip",
    `station/archive/stable/8100-${sha}-win32-arm64.zip`, `station/archive/beta/8100-${sha}-win32-arm64.zip`,
    "node/node-v24.22.1-win-arm64.zip",
  ];
  for (const file of zips) {
    assert.equal(releaseType(file), "application/zip", file);
    assert.ok(sharedRelease(file), `${file}: still.fail's`);
  }
  assert.equal(releaseType(`station/archive/beta/8164-${sha}-win32-arm64.from-8163-${sha.slice(0, 16)}.delta`), "application/octet-stream");
  assert.equal(releaseType("node/node-v24.22.1-win-arm64.zip.sha256"), "text/plain; charset=utf-8");
  for (const bad of ["stillfail-station-win32-arm64.tar.gz", "beta/stillfail-station-win32-x86.zip", "node/node-v24.22.1-win-x86.zip",
    `station/archive/beta/8164-${sha}-win32-arm64.tar.gz`, "stillfail-station-win32-ia32.zip"]) {
    assert.equal(releaseType(bad), null, bad);
  }
});

test("non-handoff macOS restart rolls back app, LaunchAgent plist, and old Node when launchctl bootstrap fails", () => {
  const m = machine("mac");
  const data = join(m.home, ".stillfail");
  const plist = join(m.home, "Library", "LaunchAgents", "fail.still.station.plist");
  try {
    assert.equal(m.run(["tok"]).status, 0);
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
    writeFileSync(join(data, "app", "VERSION"), "old-mac\n");
    mkdirSync(join(data, "node", "v22.0.0"), { recursive: true });
    writeFileSync(join(data, "node", "v22.0.0", "marker"), "keep-me");
    const oldPlist = readFileSync(plist, "utf8").replace("</dict>", "  <!-- old-plist-marker -->\n</dict>");
    writeFileSync(plist, oldPlist);

    // Fail the first 5 bootstrap attempts (new release), then succeed on rollback bootstrap.
    const countFile = join(m.root, "boot-count");
    writeFileSync(
      join(m.root, "stub", "launchctl"),
      `#!/bin/sh\necho "launchctl $*" >> "$HOME/said"\n[ "$1" = print ] && exit 1\nif [ "$1" = bootstrap ]; then\n  n=$(cat "${countFile}" 2>/dev/null || echo 0)\n  n=$((n + 1))\n  echo "$n" > "${countFile}"\n  [ "$n" -le 5 ] && exit 1\nfi\nexit 0\n`,
      { mode: 0o755 },
    );
    writeFileSync(join(m.home, "said"), "");
    // Speed up sleep inside the bootstrap retry loop by stubbing sleep to no-op.
    writeFileSync(join(m.root, "stub", "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const upd = m.run([], {}, installScript("https://app.still.fail", "stable", "en"));
    assert.equal(upd.status, 1, upd.out);
    assert.match(upd.out, /rolled back to the previous version/);
    assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "old-mac\n", "previous app restored");
    assert.equal(existsSync(join(data, "app.old")), false, "no stray app.old left after restore");
    assert.equal(existsSync(join(data, "node", "v22.0.0", "marker")), true, "old Node preserved on rollback");
    assert.match(readFileSync(plist, "utf8"), /old-plist-marker/, "previous plist restored");
    assert.equal(Number(readFileSync(countFile, "utf8").trim()), 6, "5 failed attempts + 1 rollback bootstrap");
  } finally {
    m.done();
  }
});

test("non-handoff macOS launchd health gate waits past (never exited), commits on fresh startedAt, and rolls back on launcher-only or launchctl-print failure", () => {
  for (const mode of ["never-exited-then-ready", "launcher-alive-no-startedAt", "print-fails-no-startedAt"] as const) {
    const m = machine("mac");
    const data = join(m.home, ".stillfail");
    const plist = join(m.home, "Library", "LaunchAgents", "fail.still.station.plist");
    try {
      assert.equal(m.run(["tok"]).status, 0);
      mkdirSync(join(data, "mesh"), { recursive: true });
      mkdirSync(join(data, "run"), { recursive: true });
      writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
      writeFileSync(join(data, "app", "VERSION"), "old-mac-gate\n");
      writeFileSync(join(data, "run", "station.json"), JSON.stringify({ pid: process.pid, startedAt: 1700000000000 }));
      const oldPlist = readFileSync(plist, "utf8").replace("</dict>", "  <!-- old-mac-gate-plist -->\n</dict>");
      writeFileSync(plist, oldPlist);
      writeFileSync(join(m.root, "stub", "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

      const printCount = join(m.root, "print-count");
      const bootFlag = join(m.root, "booted");
      const stubBody =
        mode === "never-exited-then-ready"
          ? `if [ "$1" = bootstrap ]; then touch "${bootFlag}"; exit 0; fi
if [ "$1" = print ]; then
  [ -f "${bootFlag}" ] || exit 1
  n=$(cat "${printCount}" 2>/dev/null || echo 0)
  n=$((n + 1))
  echo "$n" > "${printCount}"
  if [ "$n" -eq 2 ]; then
    printf '{"pid": %s, "startedAt": 1700000009999}\\n' "${process.pid}" > "${join(data, "run", "station.json")}"
  fi
  echo "state = spawn scheduled"
  echo "last exit code = (never exited)"
  exit 0
fi
exit 0`
          : mode === "launcher-alive-no-startedAt"
            ? `if [ "$1" = bootstrap ]; then touch "${bootFlag}"; exit 0; fi
if [ "$1" = print ]; then
  [ -f "${bootFlag}" ] || exit 1
  echo "state = running"
  echo "pid = ${process.pid}"
  exit 0
fi
exit 0`
            : `if [ "$1" = print ]; then exit 1; fi
exit 0`;
      writeFileSync(join(m.root, "stub", "launchctl"), `#!/bin/sh\necho "launchctl $*" >> "$HOME/said"\n${stubBody}\n`, { mode: 0o755 });
      writeFileSync(join(m.home, "said"), "");

      const upd = m.run([], { STILLFAIL_START_WAIT: "3" }, installScript("https://app.still.fail", "stable", "en"));
      if (mode === "never-exited-then-ready") {
        assert.equal(upd.status, 0, upd.out);
        assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "new\n", "committed new release after (never exited) -> startedAt");
        assert.equal(existsSync(join(data, "app.old")), false, "app.old cleaned after verified readiness");
      } else {
        assert.equal(upd.status, 1, `${mode}: ${upd.out}`);
        assert.match(upd.out, /rolled back to the previous version/, mode);
        assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "old-mac-gate\n", `${mode}: rolled back without Node startedAt`);
        assert.match(readFileSync(plist, "utf8"), /old-mac-gate-plist/, `${mode}: previous plist restored`);
      }
    } finally {
      m.done();
    }
  }
});

for (const mode of ["same-version handoff", "failed handoff", "direct restart"] as const) {
  test(`install.sh rejects self-heal startedAt=0 during ${mode}`, () => {
    const m = machine("linux");
    const data = join(m.home, ".stillfail");
    const app = join(data, "app");
    const run = join(data, "run");
    const receipt = join(run, "station.json");
    const signals = join(run, "signals");
    const launcher = join(m.root, "stillfail-station");
    const same = mode === "same-version handoff";
    const direct = mode === "direct restart";
    const install = () => m.run([], { STILLFAIL_HANDOFF_WAIT: "2", STILLFAIL_START_WAIT: "2" }, installScript("https://app.still.fail", "stable", "en"));
    let oldPid: number | undefined;
    let newPid: number | undefined;
    try {
      assert.equal(m.run(["tok"]).status, 0);
      mkdirSync(join(data, "mesh"), { recursive: true });
      mkdirSync(run, { recursive: true });
      writeFileSync(join(data, "mesh", "cloud.json"), '{"origin":"https://app.still.fail"}');
      if (!same) {
        writeFileSync(join(app, "VERSION"), "old\n");
        // The replacement launcher stays alive even though no child station starts.
        newPid = startOldStation(data, "sh", "-c", `${holdLock}\nwait "$child"`);
        writeFileSync(join(run, "idle"), JSON.stringify({ pid: newPid, startedAt: 0, version: "" }));
        writeFileSync(join(m.root, "stub", "systemctl"), `#!/bin/sh
if [ "$2" = restart ]; then
  cat "${app}/VERSION" >> "${run}/restarts"
  cp "${run}/idle" "${receipt}"
fi
if [ "$2" = show ]; then echo active; fi
exit 0
`);
      }
      writeFileSync(launcher, `#!/bin/sh
cd "$STILLFAIL_DATA/run" || exit 1
${holdLock}
handover() {
  echo USR2 >> signals
  ${same ? `printf '{"pid":%s,"startedAt":1700000099999,"handoff":1,"drain":1,"renew":1}' "$$" > next` : "cp idle next"}
  mv next station.json
}
trap handover USR2
trap 'echo idle > drained' USR1
touch listening
while kill -0 "$child" 2>/dev/null; do wait "$child"; done
`, { mode: 0o755 });
      oldPid = startOldStation(data, launcher, "--data", data);
      waitForFixture(() => existsSync(join(run, "listening")), "launcher did not install signal handlers");
      writeFileSync(receipt, JSON.stringify({ pid: oldPid, startedAt: same ? 0 : 1700000000000, version: same ? "" : "old", handoff: 1, drain: 1, renew: direct ? undefined : 1 }));
      const result = install();
      assert.equal(existsSync(join(run, "handoff-failed")), false);
      if (direct) assert.equal(existsSync(signals), false);
      else assert.equal(readFileSync(signals, "utf8"), "USR2\n");
      if (same) {
        assert.equal(result.status, 0, result.out);
        assert.doesNotMatch(result.out, /already up to date/);
        assert.equal(JSON.parse(readFileSync(receipt, "utf8")).startedAt, 1700000099999);
        writeFileSync(join(app, "marker"), "keep");
        const again = install();
        assert.equal(again.status, 0, again.out);
        assert.match(again.out, /already up to date/);
        assert.equal(readFileSync(signals, "utf8"), "USR2\n");
        assert.ok(existsSync(join(app, "marker")));
      } else {
        assert.equal(result.status, 1, result.out);
        if (!direct) assert.match(result.out, /restarting instead/);
        assert.match(result.out, /systemd station did not become ready .*rolled back to the previous version/);
        assert.equal(readFileSync(join(run, "restarts"), "utf8"), "new\nold\n");
        assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "old\n");
        assert.equal(exited(newPid!), false);
      }
      assert.equal(existsSync(`${app}.old`), false);
    } finally {
      if (oldPid && !exited(oldPid)) stopFixture(oldPid);
      if (newPid) stopFixture(newPid);
      m.done();
    }
  });
}

test("non-handoff Linux systemd restart backs up unit before stopping, polls past activating, and rolls back when startedAt never advances", () => {
  for (const mode of ["restart-exit", "state-failed", "state-activating-timeout", "unreadable-unit"] as const) {
    const m = machine("linux", true);
    const data = join(m.home, ".stillfail");
    const unit = join(m.home, ".config", "systemd", "user", "stillfail-station.service");
    try {
      assert.equal(m.run(["tok"]).status, 0);
      mkdirSync(join(data, "mesh"), { recursive: true });
      writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
      writeFileSync(join(data, "app", "VERSION"), "old-systemd\n");
      mkdirSync(join(data, "node", "v22.0.0"), { recursive: true });
      writeFileSync(join(data, "node", "v22.0.0", "marker"), "keep-me");
      const oldUnit = `${readFileSync(unit, "utf8")}# old-unit-marker\n`;
      writeFileSync(unit, oldUnit);
      writeFileSync(join(m.root, "stub", "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

      if (mode === "unreadable-unit") {
        if (process.getuid?.() === 0) continue;
        chmodSync(unit, 0o000);
        writeFileSync(join(m.home, "said"), "");
        const upd = m.run([], { STILLFAIL_START_WAIT: "2" }, installScript("https://app.still.fail", "stable", "en"));
        chmodSync(unit, 0o644);
        assert.equal(upd.status, 1, upd.out);
        assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "old-systemd\n", "app untouched before stop/swap");
        assert.equal(existsSync(join(data, "app.old")), false, "never swapped when unit backup failed");
        assert.doesNotMatch(upd.said, /systemctl --user stop/, "never stopped station when unit backup failed");
        continue;
      }

      const restartCount = join(m.root, "restart-count");
      const stubBody =
        mode === "restart-exit"
          ? `if [ "$2" = restart ]; then\n  n=$(cat "${restartCount}" 2>/dev/null || echo 0)\n  n=$((n + 1))\n  echo "$n" > "${restartCount}"\n  [ "$n" -eq 1 ] && exit 1\nfi\nexit 0\n`
          : mode === "state-failed"
            ? `if [ "$2" = show ]; then echo failed; exit 0; fi\nexit 0\n`
            : `if [ "$2" = show ]; then echo activating; exit 0; fi\nexit 0\n`;
      writeFileSync(join(m.root, "stub", "systemctl"), `#!/bin/sh\necho "systemctl $*" >> "$HOME/said"\n${stubBody}`, { mode: 0o755 });
      writeFileSync(join(m.home, "said"), "");

      const upd = m.run([], { STILLFAIL_START_WAIT: "2" }, installScript("https://app.still.fail", "stable", "en"));
      assert.equal(upd.status, 1, `${mode}: ${upd.out}`);
      assert.match(upd.out, /rolled back to the previous version/, mode);
      assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "old-systemd\n", `${mode}: previous app restored`);
      assert.equal(existsSync(join(data, "app.old")), false, `${mode}: app.old moved back`);
      assert.equal(existsSync(join(data, "node", "v22.0.0", "marker")), true, `${mode}: old Node preserved`);
      assert.match(readFileSync(unit, "utf8"), /old-unit-marker/, `${mode}: previous unit restored`);
      assert.match(upd.said, /systemctl --user daemon-reload[\s\S]*systemctl --user restart stillfail-station\.service/, mode);
    } finally {
      try { chmodSync(unit, 0o644); } catch {}
      m.done();
    }
  }
});

test("non-handoff Linux nohup restart rolls back on both non-zero crash and premature exit 0 without startedAt", () => {
  for (const exitCode of [1, 0] as const) {
    const m = machine("linux", false);
    const data = join(m.home, ".stillfail");
    try {
      assert.equal(m.run(["tok"]).status, 0);
      finishFirstStart(data);
      mkdirSync(join(data, "mesh"), { recursive: true });
      writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
      writeFileSync(join(data, "app", "VERSION"), "old-nohup\n");
      writeFileSync(join(data, "app", "bin", "stillfail"), '#!/bin/sh\necho "old-bin $*" >> "$HOME/said"\nexec /bin/sleep 5\n', { mode: 0o755 });
      mkdirSync(join(data, "node", "v22.0.0"), { recursive: true });
      writeFileSync(join(data, "node", "v22.0.0", "marker"), "keep-me");
      writeFileSync(join(m.root, "stub", "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

      writeFileSync(join(m.root, "release", "stillfail", "bin", "stillfail"), `#!/bin/sh\necho "broken-bin $*" >> "$HOME/said"\nexit ${exitCode}\n`, { mode: 0o755 });
      execFileSync("tar", ["-czf", join(m.root, "release.tar.gz"), "-C", join(m.root, "release"), "stillfail"]);
      writeFileSync(join(m.home, "said"), "");

      const upd = m.run([], { STILLFAIL_START_WAIT: "2" }, installScript("https://app.still.fail", "stable", "en"));
      assert.equal(upd.status, 1, `exit=${exitCode}: ${upd.out}`);
      assert.match(upd.out, /rolled back to the previous version/, `exit=${exitCode}`);
      assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "old-nohup\n", `exit=${exitCode}: previous app restored`);
      assert.equal(existsSync(join(data, "node", "v22.0.0", "marker")), true, `exit=${exitCode}: old Node preserved`);
    } finally {
      stopFixture(join(data, "stillfail.pid"));
      m.done();
    }
  }
});

test("migrating from nohup to systemd removes the new unit and restarts restored old binary via nohup on failure", () => {
  const m = machine("linux", true);
  const data = join(m.home, ".stillfail");
  const unit = join(m.home, ".config", "systemd", "user", "stillfail-station.service");
  try {
    mkdirSync(join(data, "mesh"), { recursive: true });
    mkdirSync(join(data, "app", "bin"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
    writeFileSync(join(data, "app", "VERSION"), "old-nohup-mig\n");
    writeFileSync(join(data, "app", "bin", "stillfail"), `#!/bin/sh\necho "old-nohup-restarted" >> "${m.root}/restarted"\nexec /bin/sleep 5\n`, { mode: 0o755 });
    writeFileSync(join(data, "stillfail.pid"), "999999\n");
    writeFileSync(join(m.root, "stub", "systemctl"), `#!/bin/sh\necho "systemctl $*" >> "$HOME/said"\n[ "$2" = restart ] && exit 1\nexit 0\n`, { mode: 0o755 });
    writeFileSync(join(m.root, "stub", "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const upd = m.run([], { STILLFAIL_START_WAIT: "2" }, installScript("https://app.still.fail", "stable", "en"));
    assert.equal(upd.status, 1, upd.out);
    assert.match(upd.out, /rolled back to the previous version/);
    assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "old-nohup-mig\n");
    assert.equal(existsSync(unit), false, "newly created systemd unit removed on rollback");
    assert.ok(existsSync(join(data, "stillfail.pid")), "restored old station relaunched via nohup");
  } finally {
    if (existsSync(join(data, "stillfail.pid"))) {
      try { process.kill(Number(readFileSync(join(data, "stillfail.pid"), "utf8").trim()), "SIGKILL"); } catch {}
    }
    m.done();
  }
});

test("nohup rollback waits for slow-exiting candidate holding flock(run/station.lock), and macOS nohup->launchd stops old nohup before bootstrap", () => {
  const m = machine("linux", false);
  const data = join(m.home, ".stillfail");
  const bPidFile = join(m.root, "b-slow.pid");
  try {
    // 1. Linux nohup: candidate B holds real flock on run/station.lock and takes ~1.2s to exit on TERM;
    //    rollback must wait for B to exit so restored A acquires the lock and stays alive.
    assert.equal(m.run(["tok"]).status, 0);
    finishFirstStart(data);
    mkdirSync(join(data, "mesh"), { recursive: true });
    mkdirSync(join(data, "run"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
    writeFileSync(join(data, "app", "VERSION"), "good-A\n");
    const aAcquired = join(m.root, "a-locked");
    writeFileSync(
      join(data, "app", "bin", "stillfail"),
      `#!/bin/sh\nexec 9>"$STILLFAIL_DATA/run/station.lock"\nif ! flock -n 9; then exit 42; fi\n${holdLock}\ntouch "${aAcquired}"\nwait "$child"\n`,
      { mode: 0o755 },
    );
    writeFileSync(join(m.root, "release", "stillfail", "VERSION"), "slow-B\n");
    writeFileSync(
      join(m.root, "release", "stillfail", "bin", "stillfail"),
      `#!/bin/sh\ntrap 'sleep 1.2 9>&-; exit 0' TERM\nexec 9>"$STILLFAIL_DATA/run/station.lock"\nflock -n 9 || exit 43\necho $$ > "${bPidFile}"\nwhile :; do sleep 0.1 9>&-; done\n`,
      { mode: 0o755 },
    );
    execFileSync("tar", ["-czf", join(m.root, "release.tar.gz"), "-C", join(m.root, "release"), "stillfail"]);

    const r = m.run([], { STILLFAIL_START_WAIT: "1" }, installScript("https://app.still.fail", "stable", "en"));
    assert.notEqual(r.status, 0, "slow-B that never writes startedAt rolls back");
    assert.match(r.out, /rolled back to the previous version|已回滚到原版本/, r.out);
    assert.equal(existsSync(bPidFile), true);
    assert.ok(exited(pidFrom(bPidFile)), "slow-B exited before rollback finished");
    waitForFixture(() => existsSync(aAcquired), "restored A did not acquire flock(run/station.lock)");
    assert.ok(!exited(pidFrom(join(data, "stillfail.pid"))), "restored A is alive");
  } finally {
    stopFixture(bPidFile);
    stopFixture(join(data, "stillfail.pid"));
    m.done();
  }

  // 2. macOS migrating from running nohup (stillfail.pid) to launchd: old nohup receives TERM and exits before bootstrap.
  const mm = machine("mac");
  const mData = join(mm.home, ".stillfail");
  let oldMacPid = 0;
  try {
    mkdirSync(join(mData, "mesh"), { recursive: true });
    mkdirSync(join(mData, "app", "bin"), { recursive: true });
    writeFileSync(join(mData, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
    writeFileSync(join(mData, "app", "VERSION"), "mac-nohup-old\n");
    const macReady = join(mm.root, "mac-ready");
    const oldExited = join(mm.root, "mac-nohup-exited");
    const stub = join(mData, "app", "bin", "stillfail");
    writeFileSync(stub, `#!/bin/sh\ntrap 'touch "${oldExited}"; exit 0' TERM\ntouch "${macReady}"\nwhile :; do sleep 0.1; done\n`, { mode: 0o755 });
    oldMacPid = startOldStation(mData, stub, "start");
    writeFileSync(join(mData, "stillfail.pid"), `${oldMacPid}\n`);
    waitForFixture(() => existsSync(macReady), "old macOS station did not install its TERM trap");
    const mr = mm.run([], { STILLFAIL_START_WAIT: "0" });
    assert.equal(mr.status, 0, mr.out);
    assert.equal(existsSync(oldExited), true, "macOS launchd migration stopped existing nohup process before bootstrap");
    assert.equal(existsSync(join(mData, "stillfail.pid")), false, "stale stillfail.pid removed");

    // 3. Stale reused PID in stillfail.pid belonging to an unrelated process, a tail reading our binary path,
    //    an unrelated program named stillfail-station, or a sibling station with a shared path prefix (.stillfail-secondary)
    //    must NEVER receive TERM or KILL.
    const sibDir = join(mm.home, ".stillfail-secondary");
    mkdirSync(join(sibDir, "app", "mesh", "target", "release"), { recursive: true });
    const sibReady = join(mm.root, "sibReady");
    const sibBin = join(sibDir, "app", "mesh", "target", "release", "stillfail-station");
    const sibSignaled = join(mm.root, "sib-signaled");
    writeFileSync(sibBin, `#!/bin/sh\ntrap 'echo usr1 >> "${sibSignaled}"' USR1\ntrap 'echo usr2 >> "${sibSignaled}"' USR2\ntrap 'echo term >> "${sibSignaled}"; exit 0' TERM\ntouch "${sibReady}"\nwhile :; do sleep 0.2; done\n`, { mode: 0o755 });
    const bareSameName = join(mm.root, "stillfail-station");
    writeFileSync(bareSameName, "#!/bin/sh\nwhile :; do sleep 0.2; done\n", { mode: 0o755 });
    const sibProc = spawn(sibBin, ["--app", join(sibDir, "app"), "--data", sibDir], { stdio: "ignore" });
    const bystanders = [
      { label: "sleep", proc: spawn("sleep", ["30"], { stdio: "ignore" }) },
      { label: "tail-bin", proc: spawn("tail", ["-f", join(mData, "app", "bin", "stillfail")], { stdio: "ignore" }) },
      { label: "unrelated-same-basename", proc: spawn(bareSameName, [], { stdio: "ignore" }) },
      { label: "sibling-prefix-launcher", proc: sibProc },
    ];
    try {
      waitForFixture(() => existsSync(sibReady), "sibling station did not install its traps");
      for (const { label, proc } of bystanders) {
        writeFileSync(join(mData, "stillfail.pid"), `${proc.pid}\n`);
        const mr2 = mm.run([], { STILLFAIL_START_WAIT: "0" });
        assert.equal(mr2.status, 0, `${label}: ${mr2.out}`);
        let alive = false;
        try { process.kill(proc.pid!, 0); alive = true; } catch {}
        assert.equal(alive, true, `${label}: unrelated/sibling process whose PID collided with stale stillfail.pid was not signaled`);
      }
      // Also verify a stale run/station.json (drain:1, handoff:1, renew:1) whose PID was reused by a sibling station
      // sends ZERO USR1/USR2/TERM signals to that sibling station.
      mkdirSync(join(mData, "run"), { recursive: true });
      writeFileSync(join(mData, "run", "station.json"), `{"pid": ${sibProc.pid}, "startedAt": 1700000000001, "drain": 1, "handoff": 1, "renew": 1}\n`);
      const mr3 = mm.run([], { STILLFAIL_START_WAIT: "0" });
      assert.equal(mr3.status, 0, mr3.out);
      assert.equal(existsSync(sibSignaled), false, "sibling station PID in stale station.json received zero USR1/USR2/TERM signals");
    } finally {
      for (const { proc } of bystanders) { try { proc.kill("SIGKILL"); } catch {} }
    }
  } finally {
    if (oldMacPid) stopFixture(oldMacPid);
    mm.done();
  }

  // 4. Linux STILLFAIL_DATA containing spaces ("Station Data"): /proc/<pid>/cmdline NUL-delimited argv matching stops A and upgrades to B.
  const ms = machine("linux", false);
  const spaceData = join(ms.home, "Station Data");
  let spaceOldPid = 0;
  try {
    mkdirSync(join(spaceData, "mesh"), { recursive: true });
    mkdirSync(join(spaceData, "run"), { recursive: true });
    mkdirSync(join(spaceData, "app", "mesh", "target", "release"), { recursive: true });
    mkdirSync(join(spaceData, "app", "bin"), { recursive: true });
    writeFileSync(join(spaceData, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
    writeFileSync(join(spaceData, "app", "VERSION"), "space-A\n");
    const spaceReady = join(ms.root, "spaceReady");
    const spaceOldExe = join(spaceData, "app", "mesh", "target", "release", "stillfail-station");
    writeFileSync(
      spaceOldExe,
      `#!/bin/sh\nexec 9>"$STILLFAIL_DATA/run/station.lock"\nflock -n 9 || exit 44\ntrap 'sleep 0.4 9>&-; exit 0' TERM\ntouch "${spaceReady}"\nwhile :; do sleep 0.1 9>&-; done\n`,
      { mode: 0o755 },
    );
    spaceOldPid = startOldStation(spaceData, spaceOldExe, "run", "--app", join(spaceData, "app"), "--data", spaceData);
    writeFileSync(join(spaceData, "stillfail.pid"), `${spaceOldPid}\n`);
    writeFileSync(join(spaceData, "run", "station.json"), `{"pid": ${spaceOldPid}, "startedAt": 1700000000001}\n`);
    waitForFixture(() => existsSync(spaceReady), "station with spaces in its path did not take the lock");

    const bBooted = join(ms.root, "space-b-booted");
    writeFileSync(join(ms.root, "release", "stillfail", "VERSION"), "space-B\n");
    writeFileSync(
      join(ms.root, "release", "stillfail", "bin", "stillfail"),
      `#!/bin/sh\nexec 9>"$STILLFAIL_DATA/run/station.lock"\nflock -n 9 || exit 45\n${holdLock}\ntouch "${bBooted}"\nprintf '{"pid": %s, "startedAt": 1700000088888}\\n' "$$" > "$STILLFAIL_DATA/run/station.json"\nwait "$child"\n`,
      { mode: 0o755 },
    );
    execFileSync("tar", ["-czf", join(ms.root, "release.tar.gz"), "-C", join(ms.root, "release"), "stillfail"]);

    const sr = ms.run([], { STILLFAIL_DATA: spaceData, STILLFAIL_START_WAIT: "5" }, installScript("https://app.still.fail", "stable", "en"));
    assert.equal(sr.status, 0, `spaced STILLFAIL_DATA upgrade failed: ${sr.out}`);
    assert.equal(existsSync(bBooted), true, "spaced STILLFAIL_DATA stopped A and booted B");
    assert.equal(readFileSync(join(spaceData, "app", "VERSION"), "utf8"), "space-B\n");

    // 5. Symlinked STILLFAIL_DATA (e.g. after `stillfail move` leaves ~/.stillfail -> /mnt/disk/stillfail):
    //    launcher argv carries resolved realpath (--app <real>/app --data <symlink>), and is_our_station_pid matches it.
    const movedReal = join(ms.root, "moved-disk", "stillfail");
    const movedLink = join(ms.home, ".stillfail-moved");
    mkdirSync(join(movedReal, "mesh"), { recursive: true });
    mkdirSync(join(movedReal, "run"), { recursive: true });
    mkdirSync(join(movedReal, "app", "mesh", "target", "release"), { recursive: true });
    mkdirSync(join(movedReal, "app", "bin"), { recursive: true });
    symlinkSync(movedReal, movedLink);
    writeFileSync(join(movedReal, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
    writeFileSync(join(movedReal, "app", "VERSION"), "moved-A\n");
    const movedReady = join(ms.root, "movedReady");
    const movedRealExe = join(movedReal, "app", "mesh", "target", "release", "stillfail-station");
    writeFileSync(
      movedRealExe,
      `#!/bin/sh\nexec 9>"$STILLFAIL_DATA/run/station.lock"\nflock -n 9 || exit 46\ntrap 'exit 0' TERM\ntouch "${movedReady}"\nwhile :; do sleep 0.1 9>&-; done\n`,
      { mode: 0o755 },
    );
    const movedOldPid = startOldStation(movedLink, movedRealExe, "run", "--app", join(movedReal, "app"), "--data", movedLink);
    try {
      writeFileSync(join(movedReal, "stillfail.pid"), `${movedOldPid}\n`);
      writeFileSync(join(movedReal, "run", "station.json"), `{"pid": ${movedOldPid}, "startedAt": 1700000000002}\n`);
      waitForFixture(() => existsSync(movedReady), "moved station did not take the lock");
      const movedBooted = join(ms.root, "moved-b-booted");
      writeFileSync(join(ms.root, "release", "stillfail", "VERSION"), "moved-B\n");
      writeFileSync(
        join(ms.root, "release", "stillfail", "bin", "stillfail"),
        `#!/bin/sh\nexec 9>"$STILLFAIL_DATA/run/station.lock"\nflock -n 9 || exit 47\n${holdLock}\ntouch "${movedBooted}"\nprintf '{"pid": %s, "startedAt": 1700000099999}\\n' "$$" > "$STILLFAIL_DATA/run/station.json"\nwait "$child"\n`,
        { mode: 0o755 },
      );
      execFileSync("tar", ["-czf", join(ms.root, "release.tar.gz"), "-C", join(ms.root, "release"), "stillfail"]);
      const mrMoved = ms.run([], { STILLFAIL_DATA: movedLink, STILLFAIL_START_WAIT: "5" }, installScript("https://app.still.fail", "stable", "en"));
      assert.equal(mrMoved.status, 0, `symlinked STILLFAIL_DATA upgrade failed: ${mrMoved.out}`);
      assert.equal(existsSync(movedBooted), true, "symlinked STILLFAIL_DATA stopped resolved-path A and booted B");
      assert.equal(readFileSync(join(movedReal, "app", "VERSION"), "utf8"), "moved-B\n");
    } finally {
      stopFixture(movedOldPid);
      stopFixture(join(movedReal, "stillfail.pid"));
    }
  } finally {
    if (spaceOldPid) stopFixture(spaceOldPid);
    stopFixture(join(spaceData, "stillfail.pid"));
    ms.done();
  }
});

test("install.sh download() uses parallel byte ranges, resumes mid-chunk disconnects, and restarts cleanly on ETag change", async (t) => {
  const { createServer } = await import("node:http");
  const { execFile } = await import("node:child_process");
  const script = installScript("https://app.still.fail", "stable", "en");
  const startIdx = script.indexOf("dl_size()");
  const endIdx = script.indexOf("sha256_of()");
  assert.ok(startIdx > 0 && endIdx > startIdx, "download helpers found");
  const dlBlock = script.slice(startIdx, endIdx);

  const payloadV1 = Buffer.alloc(64 * 1024);
  for (let i = 0; i < payloadV1.length; i++) payloadV1[i] = (i * 13 + (i >> 7)) & 255;
  const payloadV2 = Buffer.alloc(64 * 1024);
  for (let i = 0; i < payloadV2.length; i++) payloadV2[i] = ((i * 29 + 7) ^ (i >> 5)) & 255;

  let activePayload = payloadV1;
  let activeEtag: string | null = '"etag-v1"';
  let dropOffsets = new Set<number>();
  let flipAfterRequests = 0;
  let requestCount = 0;
  let totalBytesSent = 0;
  const seenRanges: string[] = [];

  const server = createServer((req, res) => {
    requestCount++;
    if (flipAfterRequests > 0 && requestCount === flipAfterRequests) {
      activePayload = payloadV2;
      activeEtag = activeEtag ? '"etag-v2"' : null;
    }
    const range = req.headers.range;
    const ifRange = req.headers["if-range"];
    if (range) seenRanges.push(`${range}|${ifRange ?? ""}`);
    const baseHeaders: Record<string, string> = {
      "content-type": "application/octet-stream",
      "accept-ranges": "bytes",
    };
    if (activeEtag) baseHeaders.etag = activeEtag;
    if (range && (!ifRange || (activeEtag !== null && ifRange === activeEtag))) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (m) {
        const s = Number(m[1]);
        const e = m[2] ? Math.min(Number(m[2]), activePayload.length - 1) : activePayload.length - 1;
        if (s >= activePayload.length || s > e) {
          res.writeHead(416, { "content-range": `bytes */${activePayload.length}` }).end();
          return;
        }
        const slice = activePayload.subarray(s, e + 1);
        res.writeHead(206, {
          ...baseHeaders,
          "content-range": `bytes ${s}-${e}/${activePayload.length}`,
          "content-length": String(slice.length),
        });
        if (dropOffsets.has(s) && slice.length > 4096) {
          dropOffsets.delete(s);
          totalBytesSent += 4096;
          res.write(slice.subarray(0, 4096), () => res.socket?.destroy());
          return;
        }
        totalBytesSent += slice.length;
        res.end(slice);
        return;
      }
    }
    res.writeHead(200, {
      ...baseHeaders,
      "content-length": String(activePayload.length),
    });
    if (dropOffsets.has(-1)) {
      dropOffsets.delete(-1);
      totalBytesSent += 8192;
      res.write(activePayload.subarray(0, 8192), () => res.socket?.destroy());
      return;
    }
    totalBytesSent += activePayload.length;
    res.end(activePayload);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/releases/test.tar.xz`;
  const dir = mkdtempSync(join(tmpdir(), "dl-range-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runner = join(dir, "run.sh");
  writeFileSync(runner, `#!/bin/sh\nset -eu\ntmp="${dir}/tmp"\nmkdir -p "$tmp"\n${dlBlock}\ndownload "$1" "$2" -fL --progress-bar\n`, { mode: 0o755 });

  const runDl = (out: string, env: Record<string, string>) =>
    new Promise<{ code: number; out: string }>((resolve) =>
      execFile("sh", [runner, url, out], { env: { ...process.env, STILLFAIL_DOWNLOAD_PAUSES: "0 0 0", ...env }, timeout: 30_000 }, (e, stdout, stderr) =>
        resolve({ code: e ? ((e as { code?: number }).code ?? 1) : 0, out: stdout + stderr }),
      ),
    );

  // 1. Parallel 4-chunk download with mid-chunk disconnects at chunks 1 (16384) and 2 (32768).
  activePayload = payloadV1;
  activeEtag = '"etag-v1"';
  dropOffsets = new Set([16384, 32768]);
  flipAfterRequests = 0;
  requestCount = 0;
  totalBytesSent = 0;
  seenRanges.length = 0;
  const out1 = join(dir, "out1.bin");
  const r1 = await runDl(out1, { STILLFAIL_DOWNLOAD_JOBS: "4", STILLFAIL_DOWNLOAD_MIN_PARALLEL: "16384" });
  assert.equal(r1.code, 0, r1.out);
  assert.equal(sha256Of(out1), createHash("sha256").update(payloadV1).digest("hex"), "parallel assembled bytes match");
  // Verify chunk 1 resumed at 16384+4096=20480 and chunk 2 at 32768+4096=36864 with If-Range.
  assert.ok(seenRanges.some((x) => x.startsWith("bytes=20480-32767|\"etag-v1\"")), `expected resume at 20480: ${seenRanges.join(", ")}`);
  assert.ok(seenRanges.some((x) => x.startsWith("bytes=36864-49151|\"etag-v1\"")), `expected resume at 36864: ${seenRanges.join(", ")}`);

  // 2. ETag changes mid-download: If-Range mismatch triggers 200 and clean restart onto v2.
  activePayload = payloadV1;
  activeEtag = '"etag-v1"';
  dropOffsets = new Set();
  flipAfterRequests = 3;
  requestCount = 0;
  totalBytesSent = 0;
  seenRanges.length = 0;
  const out2 = join(dir, "out2.bin");
  const r2 = await runDl(out2, { STILLFAIL_DOWNLOAD_JOBS: "4", STILLFAIL_DOWNLOAD_MIN_PARALLEL: "16384" });
  assert.equal(r2.code, 0, r2.out);
  assert.equal(sha256Of(out2), createHash("sha256").update(payloadV2).digest("hex"), "ETag change restarted cleanly to v2");

  // 3. Single-stream resume when STILLFAIL_DOWNLOAD_JOBS=1 and initial 200 drops after 8192 bytes.
  activePayload = payloadV1;
  activeEtag = '"etag-v1"';
  dropOffsets = new Set([-1]);
  flipAfterRequests = 0;
  requestCount = 0;
  totalBytesSent = 0;
  seenRanges.length = 0;
  const out3 = join(dir, "out3.bin");
  const r3 = await runDl(out3, { STILLFAIL_DOWNLOAD_JOBS: "1" });
  assert.equal(r3.code, 0, r3.out);
  assert.equal(sha256Of(out3), createHash("sha256").update(payloadV1).digest("hex"), "single-stream resumed bytes match");
  assert.ok(seenRanges.some((x) => x.startsWith("bytes=8192-|\"etag-v1\"")), `expected single-stream resume at 8192: ${seenRanges.join(", ")}`);

  // 4. Single-stream ETag change (probe gets v1, resume gets 200 v2 -> curl -C exits 33 -> restarts cleanly onto v2).
  activePayload = payloadV1;
  activeEtag = '"etag-v1"';
  dropOffsets = new Set();
  flipAfterRequests = 2;
  requestCount = 0;
  seenRanges.length = 0;
  const out4 = join(dir, "out4.bin");
  const r4 = await runDl(out4, { STILLFAIL_DOWNLOAD_JOBS: "4", STILLFAIL_DOWNLOAD_MIN_PARALLEL: "999999" });
  assert.equal(r4.code, 0, r4.out);
  assert.equal(sha256Of(out4), createHash("sha256").update(payloadV2).digest("hex"), "single-stream ETag change restarted cleanly to v2");

  // 5. Missing ETag never splices byte 0 of v1 with remaining bytes of v2.
  activePayload = payloadV1;
  activeEtag = null;
  dropOffsets = new Set();
  flipAfterRequests = 2;
  requestCount = 0;
  seenRanges.length = 0;
  const out5 = join(dir, "out5.bin");
  const r5 = await runDl(out5, { STILLFAIL_DOWNLOAD_JOBS: "4", STILLFAIL_DOWNLOAD_MIN_PARALLEL: "16384" });
  assert.equal(r5.code, 0, r5.out);
  assert.equal(sha256Of(out5), createHash("sha256").update(payloadV2).digest("hex"), "missing ETag fetched complete v2 without splicing");
});

test("install.sh dl_size() stays numeric and silent when a segment vanishes mid-read", async (t) => {
  const { execFile } = await import("node:child_process");
  const script = installScript("https://app.still.fail", "beta", "zh");
  const startIdx = script.indexOf("dl_size()");
  const endIdx = script.indexOf("dl_retryable()");
  assert.ok(startIdx > 0 && endIdx > startIdx, "dl_size helper found");
  const dlSizeFn = script.slice(startIdx, endIdx);

  const dir = mkdtempSync(join(tmpdir(), "dl-size-toctou-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bigFile = join(dir, "big.bin");
  writeFileSync(bigFile, Buffer.alloc(1_048_576));
  const segFile = join(dir, "seg.1");
  writeFileSync(segFile, "partial-segment");

  const cleanEnv = { ...process.env };
  delete cleanEnv.BASH_ENV;
  delete cleanEnv.ENV;
  const runShell = (shell: string, body: string, args: string[]) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
      execFile(
        shell,
        [...(shell === "bash" ? ["--noprofile", "--norc"] : []), "-c", `set -eu\n${body}`, "_", ...args],
        { env: cleanEnv, timeout: 10_000 },
        (e, stdout, stderr) => resolve({ code: e ? ((e as { code?: number }).code ?? 1) : 0, stdout, stderr }),
      ),
    );

  // 1. POSIX sh: exact decimal size for >= 1 MiB file, 0 for missing path, and silent 0 when open() fails after [ -f ].
  const shRes = await runShell(
    "sh",
    `${dlSizeFn}
big=$(dl_size "$1")
miss=$(dl_size "$2")
dl_got=10
dl_got=$((dl_got + $(dl_size "$2")))
printf '%s %s %s\n' "$big" "$miss" "$dl_got"
`,
    [bigFile, join(dir, "missing.seg")],
  );
  assert.equal(shRes.code, 0, shRes.stderr);
  assert.equal(shRes.stderr, "", "POSIX sh dl_size emitted no stderr");
  assert.equal(shRes.stdout.trim(), "1048576 0 10");

  // 2. Deterministic TOCTOU under bash: seg.1 is unlinked right after `[ -f "$1" ]` succeeds and before `< "$1"` opens it.
  const bashRes = await runShell(
    "bash",
    `${dlSizeFn}
f=$1
[() {
  if test "$1" = "-f" && test "$2" = "$f"; then
    rm -f "$f"
    return 0
  fi
  builtin [ "$@"
}
dl_got=42
sz=$(dl_size "$f")
dl_got=$((dl_got + \${sz:-0}))
printf '%s %s\n' "$sz" "$dl_got"
`,
    [segFile],
  );
  assert.equal(bashRes.code, 0, bashRes.stderr);
  assert.equal(bashRes.stderr, "", "vanished segment must not leak shell redirect errors");
  assert.equal(bashRes.stdout.trim(), "0 42");
  assert.equal(existsSync(segFile), false, "TOCTOU hook must have unlinked seg.1 mid-dl_size");
});


