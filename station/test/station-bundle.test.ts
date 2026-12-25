import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("a station release includes every worker built, including workers in new directories", { skip: process.platform === "win32" }, () => {
  const root = mkdtempSync(join(tmpdir(), "station-bundle-"));
  const file = (path: string, content = "fixture") => {
    const absolute = join(root, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  };
  try {
    mkdirSync(join(root, "scripts"), { recursive: true });
    cpSync(fileURLToPath(new URL("../../scripts/station-bundle.sh", import.meta.url)), join(root, "scripts/station-bundle.sh"));
    for (const path of ["bin/stillfail", "bin/stillfail.cmd", "bin/stillfail.ps1", ".node-version", "natives/stillfail-station",
      "natives/stillfail-station-w.exe", "natives/stillfail-runner", "natives/stillfail-rescue", "natives/stillfail-rescue.exe",
      "natives/stillfail-screen.exe", "natives/stillfail-screen-linux", "natives/agent-desktop.exe", "natives/ghostty-vt.dll",
      "natives/stillfail-pion", "natives/stillfail-pion.exe", "natives/stillfail-station-pion", "natives/stillfail-station-pion.exe", "natives/stillfail-cli", "natives/stillfail-cli.exe",
      "natives/stillfail-updater", "natives/mar", "natives/stillfail-updater.exe", "natives/mar.exe", "natives/still.fail Helper.app/Contents/MacOS/helper", "natives/monoid Helper.app/Contents/MacOS/helper"]) file(path);
    // A release may run after a different build in the same checkout; its files must not leak into this one.
    file("station/dist/stale/old-worker.js");
    file("mock-bin/node", `#!/bin/sh
set -eu
if [ "$2" = files ]; then script=$1; target=$3; shift 3; for part do "$0" "$script" file "$part" "$target"; done; exit 0; fi
case "$1" in
  */native.ts) [ "$2" != check-win ] || { printf '%s %s %s %s\\n' "$3" "$4" "$5" "$6" >> "$BUNDLE_TEST_ROOT/check-win.log"; exit 0; }; case "$3" in
    launcher) name=stillfail-station ;; runner) name=stillfail-runner ;; rescue) name=stillfail-rescue; case "$4" in win32-*) name=stillfail-rescue.exe ;; esac ;;
    helper) name='still.fail Helper.app' ;; pion-reader) name=stillfail-pion; case "$4" in win32-*) name=stillfail-pion.exe ;; esac ;; station-pion) name=stillfail-station-pion; case "$4" in win32-*) name=stillfail-station-pion.exe ;; esac ;; cli) name=stillfail-cli; case "$4" in win32-*) name=stillfail-cli.exe ;; esac ;; updater) name=stillfail-updater; case "$4" in win32-*) name=stillfail-updater.exe ;; esac ;; mar) name=mar; case "$4" in win32-*) name=mar.exe ;; esac ;; screen) name=stillfail-screen.exe ;; screen-linux) name=stillfail-screen-linux ;; agent-desktop) name=agent-desktop.exe ;;
    *) exit 1 ;;
  esac; printf '%s/natives/%s\\n' "$BUNDLE_TEST_ROOT" "$name" ;;
  */installers.ts) : ;;
  *) exit 1 ;;
esac
`);
    file("mock-bin/pnpm", `#!/bin/sh
set -eu
for name in future/another-worker.js \\
  skills/example.md dsh-bridge.mjs cursor-bridge.mjs copilot-bridge.mjs sandbox-bridge.mjs colab-sandbox.mjs browser-run.mjs scrcpy-server linux-portal.py linux-x11.py linux-gamepad.py airplay-worker.py; do
  mkdir -p "dist/$(dirname "$name")"
  printf '%s' "$name" > "dist/$name"
done
`);
    file("mock-bin/git", `#!/bin/sh\nprintf '123\\n'\n`);
    for (const executable of ["node", "pnpm", "git"]) execFileSync("chmod", ["+x", join(root, "mock-bin", executable)]);
    const env: NodeJS.ProcessEnv = { ...process.env, BUNDLE_TEST_ROOT: root, PATH: `${join(root, "mock-bin")}:${process.env.PATH ?? ""}` };
    delete env.STILLFAIL_SIGN_STATION;
    for (const platform of ["darwin-arm64", "linux-x64", "linux-arm64", "win32-x64", "win32-arm64"]) {
      const win = platform.startsWith("win32-");
      rmSync(join(root, "check-win.log"), { force: true });
      execFileSync("/bin/sh", [join(root, "scripts/station-bundle.sh"), join(root, "out"), platform], { env });
      const station = join(root, "out/stillfail/station");
      for (const worker of ["future/another-worker.js", "colab-sandbox.mjs", "browser-run.mjs", "airplay-worker.py", "skills/example.md"]) {
        assert.equal(readFileSync(join(station, worker), "utf8"), worker, `${platform}: ${worker}`);
      }
      assert.equal(existsSync(join(station, "stale/old-worker.js")), false, `${platform}: nothing left from an earlier build`);
      assert.ok(existsSync(join(root, "out/stillfail/NODE_VERSION")), `${platform}: the Node its scripts run on`);
      for (const gone of ["main.js", "admin-cli.js", "pion-rules", "mesh.node"]) assert.equal(existsSync(join(station, gone)), false, `${platform}: no Node station (${gone})`);
      assert.equal(existsSync(join(station, "linux-portal.py")), platform.startsWith("linux-"));
      assert.equal(existsSync(join(station, "linux-gamepad.py")), platform.startsWith("linux-"));
      assert.equal(existsSync(join(station, "stillfail-screen-linux")), platform.startsWith("linux-"), `${platform}: native Linux screen helper`);
      // Multi-call Pion binary (`stillfail-station-pion`, symlinked as `stillfail-pion` on Unix; Windows resolves `stillfail-station-pion.exe` directly).
      assert.ok(existsSync(join(station, win ? "stillfail-station-pion.exe" : "stillfail-station-pion")), `${platform}: the Pion station`);
      assert.equal(existsSync(join(station, win ? "stillfail-pion.exe" : "stillfail-pion")), !win, `${platform}: Unix symlink, no Windows duplicate`);
      assert.ok(existsSync(join(station, win ? "stillfail-cli.exe" : "stillfail-cli")), `${platform}: stillfail-cli, each job's stillfail-job`);
      assert.ok(existsSync(join(station, win ? "stillfail-updater.exe" : "stillfail-updater")), `${platform}: stillfail-updater`);
      assert.ok(existsSync(join(station, win ? "mar.exe" : "mar")), `${platform}: mar`);
      if (win) assert.ok(!existsSync(join(station, "mar")), `${platform}: unexpected mar without .exe`);
      assert.ok(existsSync(join(root, "out/stillfail/rescue", win ? "stillfail-rescue.exe" : "stillfail-rescue")), `${platform}: the rescue daemon seed`);
      for (const product of ["still.fail", "monoid"]) assert.equal(existsSync(join(station, `${product} Helper.app`, "Contents/MacOS/helper")), platform === "darwin-arm64", `${platform}: ${product} Helper`);
      assert.equal(existsSync(join(station, "stillfail-screen.exe")), win, `${platform}: the Windows screen helper`);
      assert.equal(existsSync(join(station, "agent-desktop.exe")), win, `${platform}: agent-desktop`);
      // Windows on ARM64's runner links ghostty-vt.dll (scripts/native.ts withGhosttyVt): beside it
      assert.equal(existsSync(join(station, "ghostty-vt.dll")), platform === "win32-arm64", `${platform}: the runner's ghostty-vt.dll`);
      // every Windows bundle's programs checked for their machine (scripts/native.ts check-win)
      assert.equal(existsSync(join(root, "check-win.log")) ? readFileSync(join(root, "check-win.log"), "utf8") : "", win ? `${join(root, "out/stillfail")} ${platform} --redist agent-desktop.exe\n` : "", `${platform}: check-win`);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// scripts/release.sh builds the station once and bundles the platforms side by side (STILLFAIL_STATION_BUILT=1): a
// bundle takes the existing station/dist.
test("a bundle told the station is built reuses station/dist", { skip: process.platform === "win32" }, () => {
  const root = mkdtempSync(join(tmpdir(), "station-bundle-built-"));
  const file = (path: string, content = "fixture") => {
    const absolute = join(root, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  };
  try {
    mkdirSync(join(root, "scripts"), { recursive: true });
    cpSync(fileURLToPath(new URL("../../scripts/station-bundle.sh", import.meta.url)), join(root, "scripts/station-bundle.sh"));
    for (const path of ["bin/stillfail", ".node-version", "natives/stillfail-station", "natives/stillfail-runner",
      "natives/stillfail-rescue", "natives/stillfail-pion", "natives/stillfail-station-pion", "natives/stillfail-cli", "natives/stillfail-updater", "natives/mar", "natives/stillfail-screen-linux",
      "station/dist/browser-run.mjs", "station/dist/skills/example.md"]) file(path);
    file("station/dist/colab-sandbox.mjs", "built before");
    file("mock-bin/node", `#!/bin/sh
set -eu
if [ "$2" = files ]; then script=$1; target=$3; shift 3; for part do "$0" "$script" file "$part" "$target"; done; exit 0; fi
case "$1" in
  */native.ts) [ "$2" != check-win ] || { printf '%s %s %s %s\\n' "$3" "$4" "$5" "$6" >> "$BUNDLE_TEST_ROOT/check-win.log"; exit 0; }; case "$3" in
    launcher) name=stillfail-station ;; runner) name=stillfail-runner ;; rescue) name=stillfail-rescue ;; pion-reader) name=stillfail-pion ;; station-pion) name=stillfail-station-pion ;; cli) name=stillfail-cli ;; updater) name=stillfail-updater ;; mar) name=mar ;;
    screen-linux) name=stillfail-screen-linux ;; *) exit 1 ;;
  esac; printf '%s/natives/%s\\n' "$BUNDLE_TEST_ROOT" "$name" ;;
  */installers.ts) : ;;
  *) exit 1 ;;
esac
`);
    file("mock-bin/pnpm", `#!/bin/sh\necho "station built again" >&2\nexit 9\n`);
    file("mock-bin/git", `#!/bin/sh\nprintf '123\\n'\n`);
    for (const executable of ["node", "pnpm", "git"]) execFileSync("chmod", ["+x", join(root, "mock-bin", executable)]);
    const env: NodeJS.ProcessEnv = { ...process.env, BUNDLE_TEST_ROOT: root, STILLFAIL_STATION_BUILT: "1", PATH: `${join(root, "mock-bin")}:${process.env.PATH ?? ""}` };
    delete env.STILLFAIL_SIGN_STATION;
    const bundle = () => spawnSync("/bin/sh", [join(root, "scripts/station-bundle.sh"), join(root, "out"), "linux-x64"], { env, encoding: "utf8" });
    const laid = bundle();
    assert.equal(laid.status, 0, laid.stderr);
    assert.equal(readFileSync(join(root, "out/stillfail/station/colab-sandbox.mjs"), "utf8"), "built before");
    assert.equal(readFileSync(join(root, "station/dist/colab-sandbox.mjs"), "utf8"), "built before", "station/dist left as it was");

    // What a release must hold, taken away, and what it must not, left there: refused, naming it.
    const refused = (said: RegExp) => {
      const r = bundle();
      assert.equal(r.status, 1, `${said}: ${r.stdout}`);
      assert.match(r.stderr, said);
    };
    for (const name of ["colab-sandbox.mjs", "browser-run.mjs", "skills"]) {
      const at = join(root, "station/dist", name);
      renameSync(at, join(root, "aside"));
      refused(new RegExp(`Missing station/dist/${name.replace(".", "\\.")}\\. Run pnpm --dir station run build before`));
      renameSync(join(root, "aside"), at);
    }
    rmSync(join(root, "station/dist/skills/example.md"));
    refused(/the release lacks station\/skills/);
    file("station/dist/skills/example.md");
    file(".node-version", "");
    refused(/the release lacks NODE_VERSION/);
    file(".node-version");
    file("natives/stillfail-station-pion", "");
    refused(/the release lacks station\/stillfail-station-pion/);
    file("natives/stillfail-station-pion");
    for (const name of ["main.js", "admin-cli.js", "pion-rules/rules.wasm", "mesh.node"]) {
      file(`station/dist/${name}`);
      const top = name.split("/")[0]!;
      refused(new RegExp(`holds the retired Node station's station/${top.replace(".", "\\.")}\\.`));
      rmSync(join(root, "station/dist", top), { recursive: true });
    }
    const dist = join(root, "station/dist");
    const swapped = (name: string, put: (at: string) => void, said: RegExp) => {
      const at = join(dist, name);
      renameSync(at, join(root, "aside"));
      put(at);
      refused(said);
      rmSync(at, { recursive: true, force: true });
      renameSync(join(root, "aside"), at);
    };
    // (a directory in a file's place, a file in a directory's)
    swapped("colab-sandbox.mjs", (at) => mkdirSync(at), /Missing station\/dist\/colab-sandbox\.mjs\./);
    swapped("skills", (at) => writeFileSync(at, ""), /Missing station\/dist\/skills\./);
    // (a link to nothing is there too)
    symlinkSync(join(root, "nothing"), join(dist, "main.js"));
    refused(/holds the retired Node station's station\/main\.js\./);
    rmSync(join(dist, "main.js"));
    const again = bundle();
    assert.equal(again.status, 0, again.stderr);

    // Built by the bundle itself, nothing is looked at before: what the build left wrong is refused at the end.
    cpSync(dist, join(root, "whole"), { recursive: true });
    file("mock-bin/pnpm", `#!/bin/sh\nexec cp -R "$BUNDLE_TEST_ROOT/made" dist\n`);
    env.STILLFAIL_STATION_BUILT = "";
    const made = (name: string, put: (at: string) => void, said: RegExp) => {
      rmSync(join(root, "made"), { recursive: true, force: true });
      cpSync(join(root, "whole"), join(root, "made"), { recursive: true });
      rmSync(join(root, "made", name), { recursive: true });
      put(join(root, "made", name));
      refused(said);
    };
    for (const name of ["colab-sandbox.mjs", "browser-run.mjs"]) {
      const said = new RegExp(`the release lacks station/${name.replace(".", "\\.")}`);
      made(name, () => {}, said);
      // (with something in it: some file systems say an empty directory has no size)
      made(name, () => file(`made/${name}/x`), said);
    }
    made("skills", () => {}, /the release lacks station\/skills/);
    made("skills", (at) => writeFileSync(at, ""), /the release lacks station\/skills/);
    rmSync(join(root, "made"), { recursive: true });
    cpSync(join(root, "whole"), join(root, "made"), { recursive: true });
    const built = bundle();
    assert.equal(built.status, 0, built.stderr);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("files a module finds beside itself are named as they lie beside main.js, where every module is bundled", () => {
  // package.json's build copies them flat beside the main.js of build:node, so a path into another directory of src only
  // works from the source (2026-11-04: the chat's own phone screen looked for ../screens/scrcpy-server and found none).
  const src = fileURLToPath(new URL("../src/", import.meta.url));
  const wrong: string[] = [];
  for (const name of readdirSync(src, { recursive: true, encoding: "utf8" })) {
    if (!name.endsWith(".ts")) continue;
    readFileSync(join(src, name), "utf8").split("\n").forEach((line, i) => {
      // Built from the source only: mesh's library from a local cargo build, and skills found by where the module runs.
      if (line.includes("native/mesh/target/") || line.includes('import.meta.url.endsWith(".ts")')) return;
      for (const m of line.matchAll(/new URL\("([^"]*)", import\.meta\.url\)/g)) {
        if (!/^\.\/[^/]+\/?$/.test(m[1])) wrong.push(`${name}:${i + 1} ${m[1]}`);
      }
    });
  }
  assert.deepEqual(wrong, []);
});
