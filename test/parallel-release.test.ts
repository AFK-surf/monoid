import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

const source = (path: string) => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const app = "pion/app/scripts/";
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "parallel-release-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = (path: string, body: string) => writeFileSync(join(dir, path), body, { mode: 0o755 });
  // The two processes must meet at the FIFO. A serial implementation cannot pass.
  file("meet", `#!/usr/bin/env python3
import os, signal, sys
signal.alarm(10)
with open("barrier", sys.argv[1]) as pipe:
    if sys.argv[1] == "w": pipe.write("ok")
    else: assert pipe.read() == "ok"
open(sys.argv[2] + ".done", "w").close()
sys.exit(int(sys.argv[2] == os.environ["FAIL"]))
`);
  const run = (script: string, fail = "") => spawnSync("bash", ["-eo", "pipefail", "-c", "mkfifo barrier\n" + script], {
    cwd: dir, encoding: "utf8", env: { PATH: dir + ":" + process.env.PATH, HOME: dir, FAIL: fail, RUNNER_TEMP: dir },
  });
  return { dir, file, run };
}

for (const fail of ["", "crt", "machine", "stored"]) {
  test(`win.sh checks both sets of PE headers before packing, and that station.zip was compressed (failure: ${fail || "none"})`, t => {
    const { dir, file, run } = fixture(t);
    file("dumpbin.exe", `#!/bin/bash
set -eo pipefail
case "$3" in
  */setup-bare.exe)
    if [ "$2" = -headers ]; then meet r machine; else meet w crt; fi ;;
esac
if [ "$2" = -headers ]; then echo "8664 machine (x64)"; else echo KERNEL32.dll; fi
`);
    const result = run(`
      export STILLFAIL_IN_WIN_SH=1 INVAR_BUILD=12 STILLFAIL_NO_STATION=1 STILLFAIL_VARIANT=beta
      . "${new URL("../pion/app/scripts/win.sh", import.meta.url).pathname}"
      mkdir -p windows out/setup-bare
      cp "$A/variants.json" .
      cp "$A"/windows/AppIcon-*.ico windows/
      A=$PWD
      cygpath() { echo "$2"; }
      rc.exe() { touch "$3"; }
      cl.exe() { for arg in "$@"; do case "$arg" in -Fe*) touch "\${arg#-Fe}" ;; esac; done; }
      setup_bare() { :; }
      printf '#!/bin/bash\\ntouch "$2"\\necho "setup: \${FAIL/#stored/stored station.zip}: 9 bytes"\\n' > out/setup-bare/setup-bare.exe
      chmod +x out/setup-bare/setup-bare.exe
      INVAR_UPDATER_BIN=$PWD/updater
      touch "$INVAR_UPDATER_BIN"
      [ "$(built_dir)" = "$A/out/pion-ui/windows" ]
      [ "$(ARCH=arm64 built_dir)" = "$A/out/pion-ui/windows-arm64" ]
      res
      [ "$STILLFAIL_WIN_RES" = "$A/out/win-res/app.linked.res" ]
      STILLFAIL_WIN_BUILT_DIR="$A/new build/" STILLFAIL_WIN_RES_DIR="$A/new res/"
      res
      [ "$STILLFAIL_WIN_RES" = "$A/new res/app.linked.res" ]
      [ "$(built_dir)" = "$A/new build" ]
      mkdir "$A/new build"
      touch "$A/new build/"{stillfail.exe,stillfail_shell.dll,ghostty-vt.dll}
      echo 'exit 0' > check-zero-hermes.sh
      AD=$PWD
      cp "${new URL("../pion/app/scripts/mac-icon.swift", import.meta.url).pathname}" .
      setup
    `, fail);
    const log = result.stdout + result.stderr;
    for (const name of ["crt", "machine"]) {
      assert.ok(existsSync(join(dir, name + ".done")), log);
      assert.ok(!existsSync(join(dir, "out/setup/check-" + name + ".log")), log);
    }
    assert.equal(result.status, fail ? 1 : 0, log);
    assert.equal(existsSync(join(dir, "out/setup/setup.env")), !fail || fail === "stored");
    assert.equal(log.includes("the installer carries station.zip uncompressed"), fail === "stored", log);
  });
}

for (const platform of ["desktop-win", "desktop"]) {
  const win = platform === "desktop-win";
  const paths = win ? ["sign", "zst"] : ["zip", "dmg"];
  for (const fail of ["", ...paths]) {
    test(`${platform} waits for both packages before feeds (failure: ${fail || "none"})`, t => {
      const { dir, file, run } = fixture(t);
      mkdirSync(join(dir, app), { recursive: true });
      mkdirSync(join(dir, "scripts"));
      file("scripts/release.sh", source("scripts/release.sh"));
      file("git", "#!/bin/sh\nexit 0\n");
      file("uname", win ? "#!/bin/sh\necho MSYS\n" : '#!/bin/sh\nif [ "$1" = -s ]; then echo Darwin; else echo arm64; fi\n');
      file(app + "win.sh", `set -eu
        [ "$1" = setup ] && [ "$STILLFAIL_SETUP_OUT" = "$PWD/custom" ] || exit 2
        mkdir -p "$STILLFAIL_SETUP_OUT"
        printf 'APP_ID=fail.still.desktop.beta\\nEXE=youdid.wtf\\nVERSION=0.1.42\\n' > custom/setup.env
        touch "custom/$STILLFAIL_SETUP_NAME"
        echo raw > "$STILLFAIL_SETUP_RAW"
      `);
      file("node", `#!/bin/bash
        set -eu
        if [ "$2" = --zst ]; then
          [ -s "$3" ]
          meet w zst
          touch "$4"
        else
          if [ "$5" = stillfail-desktop-win ]; then
            [ "$8" = --raw ] && [ -s "$9" ] || exit 2
            meet r sign
          fi
          touch "$3.sig"
        fi
      `);
      file(app + "beta.sh", 'mkdir -p "$RELEASE_DIR/mac" && touch "$RELEASE_DIR/mac/app-beta."{zip,dmg}');
      file("ditto", '#!/bin/bash\nset -e\nmeet r zip\nmkdir -p "$4/Test.app"\n');
      file("hdiutil", "#!/bin/bash\nmeet w dmg\n");
      file("codesign", "#!/bin/sh\necho Identifier=fail.still.desktop.beta\necho TeamIdentifier=D9AAN3VJK8\n");
      file("plutil", "#!/bin/sh\necho 42\n");
      file("xcrun", "#!/bin/sh\nexit 0\n");
      file("spctl", "#!/bin/sh\nexit 0\n");
      file("scripts/win-feeds.sh", 'touch "$5" "$6"');
      file("scripts/mac-feeds.sh", 'touch "$4" "$5"');
      const result = run(`
        export STILLFAIL_BUILD=42 STILLFAIL_WIN_BUILT=beta:42 STILLFAIL_SETUP_OUT="$PWD/custom/"
        export RELEASE_DIR="$PWD/out" SF_MAC_DMG_RETRY_SLEEPS=" "
        sh scripts/release.sh --beta ${platform}
      `, fail);
      const log = result.stdout + result.stderr;
      for (const path of paths) assert.ok(existsSync(join(dir, path + ".done")), log);
      assert.equal(result.status, fail ? 1 : 0, log);
      assert.equal(existsSync(join(dir, "out", win ? "win" : "mac", "beta/latest.json")), !fail, log);
      if (win) {
        assert.equal(existsSync(join(dir, "custom/stillfail-beta-0.1.42-x64-win.exe.raw")), !!fail, log);
        assert.equal(existsSync(join(dir, "out/desktop/stillfail-beta-0.1.42-x64-win.exe.raw.zst")), !fail, log);
      } else if (!fail) {
        assert.ok(existsSync(join(dir, "out/desktop/stillfail-beta-0.1.42-arm64-mac.dmg")), log);
      }
    });
  }
}

test("only the build immediately before signing can defer the Hermes checks", () => {
  const mac = source(app + "mac-app.sh");
  const guards = mac.match(/^ *if \[ "\$\{STILLFAIL_SKIP_BUILD_HERMES_CHECK:-\}" != 1 \]; then\n +core_of_bundle .*\n *fi$/gm);
  assert.equal(guards?.length, 2);
  const sign = mac.match(/^sign\(\) \{[\s\S]*?^\}/m)?.[0];
  assert.ok(sign);
  assert.match(source(app + "beta.sh"), /STILLFAIL_SKIP_BUILD_HERMES_CHECK=1 bash .*mac-app\.sh" build/);
  const bodies: string[] = [...guards!, sign + "\nsign"];
  for (const skip of ["", "1"]) {
    for (const body of bodies) {
      const result = spawnSync("bash", ["-eo", "pipefail", "-c", `
        now() { echo 0; }
        core_of_bundle() { echo checked; return 1; }
        ${body}
      `], { encoding: "utf8", env: { STILLFAIL_SKIP_BUILD_HERMES_CHECK: skip } });
      const checked: boolean = !skip || body.startsWith("sign()");
      assert.equal(result.status, checked ? 1 : 0, result.stderr);
      assert.equal(result.stdout.trim(), checked ? "checked" : "");
    }
  }
});
