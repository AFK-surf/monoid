import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { storedZip } from "../scripts/delta.ts";
import { trustedKeys, verifyFeed } from "../shared/release-signed.ts";

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const platforms = ["darwin-arm64", "linux-x64", "linux-arm64", "win32-x64", "win32-arm64"];

test("beta station signs all five archives and preserves all eight markers for put retries", { skip: process.platform !== "linux" }, t => {
  const root = mkdtempSync(join(tmpdir(), "station-split-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = (name: string) => join(root, name);
  for (const dir of [".github", "scripts", "shared", "station", "cloud", "bin", "node"]) mkdirSync(path(dir));
  for (const name of [".github/release.sh", ".node-version", "scripts/release.sh", "scripts/release-put.sh",
    "scripts/release-sign.ts", "scripts/release-included.ts", "scripts/changelog.ts", "scripts/delta.ts",
    "scripts/node-dist.sh", "shared/delta.ts", "shared/release-keys.ts", "shared/release-signed.ts"]) {
    copyFileSync(new URL("../" + name, import.meta.url), path(name));
  }
  // Replace the native build, Apple host and network at their boundaries. Use the real compressors and signer.
  const tool = (name: string, body: string) => writeFileSync(path("bin/" + name), "#!/bin/sh\nset -eu\n" + body, { mode: 0o755 });
  const xz = execFileSync("sh", ["-c", "command -v xz"], { encoding: "utf8" }).trim();
  tool("xz", `echo "$1 $2" >> "$STORE/threads"; exec "${xz}" "$@"`);
  tool("uname", 'case "$1" in -s) echo "$SYSTEM" ;; -m) echo arm64 ;; esac');
  tool("curl", 'echo "$*" >> "$STORE/curl-calls"; [ "$1" = -fs ] && [ "$2" = -r ]');
  tool("pnpm", `
case "$1" in install|run) test "$RELEASE_DIR" != "$STORE/linux"; exit 0 ;; esac
file="$STORE/$6"
case "$5" in
  put) mkdir -p "$(dirname "$file")"; cp "$8" "$file"; echo "$6" >> "$STORE/uploads" ;;
  get) [ -f "$file" ] || { echo "The specified key does not exist." >&2; exit 1; }; cp "$file" "$8" ;;
  *) exit 1 ;;
esac`);
  writeFileSync(path("scripts/native.ts"), `
import { appendFileSync } from "node:fs";
const [cmd, ...args] = process.argv.slice(2);
if (cmd !== "fetch" && cmd !== "fetch-many") throw new Error(cmd);
for (const spec of cmd === "fetch" ? [args.join(":")] : args) appendFileSync("fetches", spec + "\\n");
`);
  writeFileSync(path("scripts/station-bundle.sh"), `set -eu
if [ "$2" = darwin-arm64 ]; then test "$STILLFAIL_SIGN_STATION" = 1; fi
mkdir -p "$1/stillfail"
echo "$2" > "$1/stillfail/platform"
`);
  const env: NodeJS.ProcessEnv = { PATH: path("bin") + ":" + process.env.PATH, HOME: root, STORE: root,
    SYSTEM: "Linux", STATION_TS_TARGET_DIR: root, STILLFAIL_BUILD: "123", RELEASE_DIR: path("mac") };
  const run = (cmd: string, ...args: string[]) => execFileSync(cmd, args, { cwd: root, env, encoding: "utf8", stdio: "pipe" }).trim();
  const put = (...args: string[]) => run("sh", "scripts/release-put.sh", ...args);
  const reject = (args: string[], diagnostic: RegExp) => {
    const r = spawnSync("sh", args, { cwd: root, env, encoding: "utf8" });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, diagnostic);
    assert.ok(!existsSync(join(env.RELEASE_DIR!, "station-beta.json")));
  };
  run("git", "init", "-q");
  run("git", "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "test(station): pack (#42)");
  const mac = [".github/release.sh", "station", "--station-mac"];
  const other = [".github/release.sh", "station", "--station-other"];
  const merge = [".github/release.sh", "station", "--station-merge"];
  for (const platform of ["darwin-arm64", "desktop"]) reject(["scripts/release.sh", "--beta", platform], /Apple silicon/);
  reject(["scripts/release.sh", "--station-other"], /require --beta/);
  reject(["scripts/release.sh", "--beta", "--station-other", "darwin-arm64"], /without other targets/);
  reject(mac, /no signing keychain/);
  env.MACOS_DEVELOPER_ID_KEYCHAIN_B64_1 = "fixture";
  reject(mac, /no signing keychain/);
  env.KEYCHAIN_PASSWORD_AFK = "fixture";
  reject(mac, /Apple silicon/);
  env.SYSTEM = "Darwin";
  run("sh", ...mac);
  const archive = (p: string) => "beta/stillfail-station-" + p + (p.startsWith("win32") ? ".zip" : ".tar.gz");
  const stage = (dir: string, targets: string[]) => {
    assert.deepEqual(readdirSync(path(dir)), ["beta"]);
    const fetches = readFileSync(path("fetches"), "utf8").trim().split("\n");
    assert.deepEqual(new Set(fetches.map(f => f.split(":")[1])), new Set(targets));
    for (const p of targets) {
      assert.ok(fetches.includes("cli:" + p) && fetches.includes("updater:" + p));
      assert.ok(!fetches.includes("reader:" + p));
      const key = p === "darwin-arm64" ? "MAC" : p.toUpperCase().replace("-", "_");
      env["STATION_" + key + "_SHA256"] = sha(readFileSync(path(dir + "/" + archive(p))));
    }
    rmSync(path("fetches"));
    put("--stage", path(dir));
    env.STILLFAIL_HAND_SHA256_OUT = path("digest");
    const hand = put("--hand", dir);
    delete env.STILLFAIL_HAND_SHA256_OUT;
    env.STILLFAIL_HAND_EXPECT_SHA256 = "0".repeat(64);
    reject(["scripts/release-put.sh", "--unhand", "linux", hand], /handoff digest mismatch/);
    env.STILLFAIL_HAND_EXPECT_SHA256 = readFileSync(path("digest"), "utf8").trim();
    put("--unhand", "linux", hand);
    delete env.STILLFAIL_HAND_EXPECT_SHA256;
  };
  stage("mac", platforms.slice(0, 1));
  delete env.MACOS_DEVELOPER_ID_KEYCHAIN_B64_1;
  delete env.KEYCHAIN_PASSWORD_AFK;
  env.SYSTEM = "Linux";
  env.RELEASE_DIR = path("other");
  run("sh", ...other);
  assert.equal(readFileSync(path("threads"), "utf8"), "-6 -T0\n-6 -T0\n-6 -T0\n");
  stage("other", platforms.slice(1));
  env.RELEASE_DIR = path("linux");
  reject(merge, /stillfail-station-darwin-arm64.tar.gz/);
  const markers = platforms.flatMap(p => p.startsWith("win32") ? [archive(p)] : [archive(p), archive(p).replace(/gz$/, "xz")])
    .map(file => file.slice(5) + ".staged").sort();
  const restore = () => {
    for (const p of platforms) {
      env.STILLFAIL_UNSTAGE_MATCH = archive(p);
      put("--unstage", path("linux"));
    }
    delete env.STILLFAIL_UNSTAGE_MATCH;
  };
  // Exercise STILLFAIL_UNSTAGE_MATCH + --unstage across all 5 platforms once; later loops only put back
  // archives that take_archive moved out of linux/beta/ and the single mutated marker or archive.
  restore();
  const savedArchives = new Map(platforms.map(p => [p, readFileSync(path("linux/" + archive(p)))]));
  const restoreArchives = () => {
    for (const [p, bytes] of savedArchives) {
      const file = path("linux/" + archive(p));
      if (!existsSync(file)) writeFileSync(file, bytes);
    }
  };
  for (const marker of markers) {
    restoreArchives();
    const file = path("linux/beta/" + marker);
    const saved = readFileSync(file);
    writeFileSync(file, "");
    reject(merge, new RegExp("missing " + marker));
    writeFileSync(file, saved);
  }
  for (const p of platforms) {
    restoreArchives();
    const file = path("linux/" + archive(p));
    const saved = savedArchives.get(p)!;
    const bad = Buffer.from(saved);
    bad[0] = bad[0]! ^ 1;
    writeFileSync(file, bad);
    reject(merge, new RegExp(p + " archive digest mismatch"));
    writeFileSync(file, saved);
  }
  restoreArchives();
  const keys = ["keygen", "keygen-pq"].map(cmd => run("node", "scripts/release-sign.ts", cmd, cmd).split(" ")[0]);
  env.RELEASE_SIGNING_KEY = readFileSync(path("keygen"), "utf8");
  env.RELEASE_SIGNING_KEY_PQ = readFileSync(path("keygen-pq"), "utf8");
  run("sh", ...merge);
  assert.ok(!existsSync(path("fetches")));
  assert.ok(!existsSync(path("curl-calls")), "merge without NODE_VERSION must not fetch or probe Node distributions");
  assert.deepEqual(readdirSync(path("linux/beta")).sort(), markers);
  put("--stage", path("linux"));
  const combined = put("--hand", "linux");
  const uploads = readFileSync(path("uploads"), "utf8").trim().split("\n");
  assert.equal(uploads.length, 11); // Eight archives and three hands. The included JSON travels with the feed.
  assert.equal(uploads.filter(x => x.includes("darwin-arm64")).length, 2);
  for (const dest of ["first", "retry"]) {
    put("--unhand", dest, combined);
    env.STILLFAIL_STAGED_LIST = path(dest + ".keys");
    put(path(dest));
    const staged = readFileSync(env.STILLFAIL_STAGED_LIST, "utf8").trim().split("\n");
    assert.deepEqual(new Set(staged.map(k => "stillfail-releases/" + k)), new Set(uploads.filter(k => !k.includes("/hand-"))));
  }
  const read = (name: string) => readFileSync(path("stillfail-releases/" + name));
  const feed = JSON.parse(read("station-beta.json").toString());
  const trusted = trustedKeys({ STILLFAIL_RELEASE_KEYS: keys.join(",") });
  const release = verifyFeed(feed, trusted);
  assert.deepEqual(feed.signatures.map((s: { alg: string }) => s.alg), ["ed25519", "ml-dsa-87"]);
  assert.deepEqual(Object.keys(release.builds), platforms);
  assert.equal(release.build, 123);
  assert.equal(release.node, "");
  assert.equal(release.commit, run("git", "rev-parse", "HEAD"));
  assert.ok(release.included);
  const included = read(release.included.file);
  assert.equal(sha(included), release.included.sha256);
  assert.equal(included.length, release.included.size);
  assert.deepEqual(JSON.parse(included.toString()).prs, [42]);
  for (const p of platforms) {
    const win = p.startsWith("win32");
    const bytes = read("beta/stillfail-station-" + p + (win ? ".zip" : ".tar.gz"));
    const raw = win ? storedZip(bytes) : gunzipSync(bytes);
    assert.deepEqual(release.builds[p], { sha256: sha(bytes), size: bytes.length, rawSha256: sha(raw),
      rawSize: raw.length, nodeSha256: "0".repeat(64) });
  }
});

test("release.sh skips Node without NODE_VERSION and still publishes Node for legacy archives with NODE_VERSION", { skip: process.platform !== "linux" }, t => {
  const root = mkdtempSync(join(tmpdir(), "station-node-detect-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = (name: string) => join(root, name);
  for (const dir of [".github", "scripts", "shared", "station", "cloud", "bin", "node", "out"]) mkdirSync(path(dir), { recursive: true });
  for (const name of [".github/release.sh", ".node-version", "scripts/release.sh", "scripts/release-sign.ts",
    "scripts/release-included.ts", "scripts/changelog.ts", "scripts/delta.ts", "scripts/node-dist.sh",
    "shared/delta.ts", "shared/release-keys.ts", "shared/release-signed.ts"]) {
    copyFileSync(new URL("../" + name, import.meta.url), path(name));
  }
  const version = readFileSync(path(".node-version"), "utf8").trim();
  const tool = (name: string, body: string) => writeFileSync(path("bin/" + name), "#!/bin/sh\nset -eu\n" + body, { mode: 0o755 });
  tool("uname", 'case "$1" in -s) echo "${SYSTEM:-Darwin}" ;; -m) echo arm64 ;; esac');
  tool("pnpm", 'exit 0');
  tool("curl", 'echo "$*" >> "$STORE/curl-calls"; [ "$1" = -fs ] && [ "$2" = -r ]');
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "test(station): node detect"], { cwd: root });
  const keys = ["keygen", "keygen-pq"].map(cmd => execFileSync("node", ["scripts/release-sign.ts", cmd, cmd], { cwd: root, encoding: "utf8" }).trim().split(" ")[0]);
  const trusted = trustedKeys({ STILLFAIL_RELEASE_KEYS: keys.join(",") });
  const baseEnv: NodeJS.ProcessEnv = {
    PATH: path("bin") + ":" + process.env.PATH,
    HOME: root,
    STORE: root,
    STATION_TS_TARGET_DIR: root,
    STILLFAIL_BUILD: "789",
    RELEASE_SIGNING_KEY: readFileSync(path("keygen"), "utf8"),
    RELEASE_SIGNING_KEY_PQ: readFileSync(path("keygen-pq"), "utf8"),
  };

  // 1. Single-job non---station-merge without NODE_VERSION skips Node and signs nodeSha256=0*64.
  writeFileSync(path("scripts/station-bundle.sh"), `set -eu\nmkdir -p "$1/stillfail"\necho "$2" > "$1/stillfail/platform"\n`);
  const singleDir = path("single");
  mkdirSync(singleDir, { recursive: true });
  const singleRes = spawnSync("sh", ["scripts/release.sh", "--beta", "linux-x64"], {
    cwd: root, encoding: "utf8", env: { ...baseEnv, RELEASE_DIR: singleDir },
  });
  assert.equal(singleRes.status, 0, singleRes.stderr + singleRes.stdout);
  assert.ok(!existsSync(path("curl-calls")), "single job without NODE_VERSION must not touch Node dist");
  const singleFeed = verifyFeed(JSON.parse(readFileSync(join(singleDir, "station-beta.json"), "utf8")), trusted);
  assert.equal(singleFeed.node, "");
  assert.equal(singleFeed.builds["linux-x64"]!.nodeSha256, "0".repeat(64));

  // 2. --station-merge with legacy archives carrying ./stillfail/NODE_VERSION (tar.gz) and stillfail/NODE_VERSION (zip) still publishes Node.
  const mergeDir = path("merge");
  mkdirSync(join(mergeDir, "beta"), { recursive: true });
  for (const p of platforms) {
    const stage = path("stage-" + p);
    mkdirSync(join(stage, "stillfail"), { recursive: true });
    writeFileSync(join(stage, "stillfail/platform"), p + "\n");
    if (p === "linux-x64" || p === "win32-x64") {
      writeFileSync(join(stage, "stillfail/NODE_VERSION"), version + "\n");
    }
    const win = p.startsWith("win32");
    const archName = "stillfail-station-" + p + (win ? ".zip" : ".tar.gz");
    if (win) {
      execFileSync("zip", ["-qr", join(mergeDir, "beta", archName), "stillfail"], { cwd: stage });
    } else {
      const tarBytes = execFileSync("tar", ["-cf", "-", "-C", stage, p === "linux-x64" ? "./stillfail" : "stillfail"]);
      writeFileSync(join(mergeDir, "beta", archName), execFileSync("gzip", ["-c"], { input: tarBytes }));
      writeFileSync(join(mergeDir, "beta", archName.replace(/gz$/, "xz")), execFileSync("xz", ["-zc"], { input: tarBytes }));
      writeFileSync(join(mergeDir, "beta", archName.replace(/gz$/, "xz") + ".staged"), "ok");
    }
    const archBytes = readFileSync(join(mergeDir, "beta", archName));
    writeFileSync(join(mergeDir, "beta", archName + ".staged"), "ok");
    const key = p === "darwin-arm64" ? "MAC" : p.toUpperCase().replace("-", "_");
    baseEnv["STATION_" + key + "_SHA256"] = sha(archBytes);
    if (p === "linux-x64" || p === "win32-x64") {
      const dist = "node-v" + version + "-" + p.replace("win32-", "win-");
      if (win) {
        mkdirSync(path(dist), { recursive: true });
        writeFileSync(path(dist + "/node.exe"), p);
        execFileSync("zip", ["-q", "node/" + dist + ".zip", dist + "/node.exe"], { cwd: root });
      } else {
        mkdirSync(path("node/" + dist + "/bin"), { recursive: true });
        writeFileSync(path("node/" + dist + "/bin/node"), p, { mode: 0o755 });
        writeFileSync(path("node/" + dist + "/LICENSE"), "fixture");
      }
    }
  }
  const mergeRes = spawnSync("sh", [".github/release.sh", "station", "--station-merge"], {
    cwd: root, encoding: "utf8", env: { ...baseEnv, RELEASE_DIR: mergeDir, SYSTEM: "Linux" },
  });
  assert.equal(mergeRes.status, 0, mergeRes.stderr + mergeRes.stdout);
  const mergeFeed = verifyFeed(JSON.parse(readFileSync(join(mergeDir, "station-beta.json"), "utf8")), trusted);
  assert.equal(mergeFeed.node, version);
  assert.equal(mergeFeed.builds["linux-x64"]!.nodeSha256, sha(Buffer.from("linux-x64")));
  assert.equal(mergeFeed.builds["win32-x64"]!.nodeSha256, sha(Buffer.from("win32-x64")));
  assert.equal(mergeFeed.builds["darwin-arm64"]!.nodeSha256, "0".repeat(64));
  assert.equal(mergeFeed.builds["linux-arm64"]!.nodeSha256, "0".repeat(64));
  assert.equal(mergeFeed.builds["win32-arm64"]!.nodeSha256, "0".repeat(64));
});

test("wait-natives.sh marks platforms ready progressively and fails fast on dead publisher, timeout, or error", { skip: process.platform !== "linux" }, t => {
  const root = mkdtempSync(join(tmpdir(), "wait-natives-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "bin"));
  copyFileSync(new URL("../scripts/wait-natives.sh", import.meta.url), join(root, "scripts/wait-natives.sh"));
  writeFileSync(join(root, "scripts/native.ts"), `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const [, , cmd, ...args] = process.argv;
if (cmd !== "missing") throw new Error("unexpected " + cmd);
const stateFile = process.env.STATE_FILE!;
const count = existsSync(stateFile) ? Number(readFileSync(stateFile, "utf8")) : 0;
writeFileSync(stateFile, String(count + 1));
appendFileSync(process.env.CALLS_FILE!, JSON.stringify(args) + "\\n");
if (process.env.MODE === "error") process.exit(2);
if (process.env.MODE === "progressive") {
  const ready = process.env.READY_DIR!;
  if (count === 0) {
    if (!existsSync(ready + "/win32-arm64.ready")) throw new Error("expected win32-arm64 ready before poll 1");
    console.log("station-pion:linux-arm64");
  }
  // poll 1 returns nothing -> linux-arm64 becomes ready
} else {
  for (const spec of args) console.log(spec);
}
`);
  writeFileSync(join(root, "bin/gh"), `#!/usr/bin/env bash
set -euo pipefail
echo '{"workflow_runs":[{"id":1,"head_sha":"abc","status":"completed","conclusion":"failure"}]}'
`, { mode: 0o755 });
  const nowSec = () => Math.floor(Date.now() / 1000);
  const runWait = (mode: string, readyDir: string, extraArgs: string[], targets: string[]) => {
    const stateFile = join(root, mode + ".state");
    const callsFile = join(root, mode + ".calls");
    const res = spawnSync("bash", ["scripts/wait-natives.sh", "--ready-dir", readyDir, ...extraArgs, "--", ...targets], {
      cwd: root,
      encoding: "utf8",
      env: {
        PATH: join(root, "bin") + ":" + process.env.PATH,
        GITHUB_REPOSITORY: "AFK-surf/monoid",
        GITHUB_SHA: "abc",
        MODE: mode,
        READY_DIR: readyDir,
        STATE_FILE: stateFile,
        CALLS_FILE: callsFile,
      },
    });
    const calls = existsSync(callsFile)
      ? readFileSync(callsFile, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[])
      : [];
    return { res, calls };
  };

  // Progressive readiness: win32-arm64 immediate, linux-x64 after poll 0, linux-arm64 after poll 1 (shrunk args).
  const progDir = join(root, "prog-ready");
  const prog = runWait(
    "progressive",
    progDir,
    ["--deadline", String(nowSec() + 60), "--platforms", "linux-x64 linux-arm64 win32-arm64", "--poll-interval", "0"],
    ["station-pion:linux-x64", "station-pion:linux-arm64"],
  );
  assert.equal(prog.res.status, 0, prog.res.stderr + prog.res.stdout);
  assert.deepEqual(prog.calls, [
    ["station-pion:linux-x64", "station-pion:linux-arm64"],
    ["station-pion:linux-arm64"],
  ]);
  for (const name of ["win32-arm64.ready", "linux-x64.ready", "linux-arm64.ready", ".done"]) {
    assert.ok(existsSync(join(progDir, name)), `missing ${name}`);
  }
  assert.ok(!existsSync(join(progDir, ".failed")));

  // Liveness fast-fail once grace passes and both publishers are inactive.
  const deadDir = join(root, "dead-ready");
  const dead = runWait(
    "dead",
    deadDir,
    ["--deadline", String(nowSec() + 60), "--platforms", "linux-x64", "--grace", "0", "--liveness-interval", "0", "--poll-interval", "0"],
    ["mesh:linux-x64"],
  );
  assert.equal(dead.res.status, 1);
  assert.match(dead.res.stdout + dead.res.stderr, /::error::no active main native publisher remains/);
  assert.equal(dead.calls.length, 2, "must re-check missing before failing");
  assert.ok(existsSync(join(deadDir, ".failed")));
  assert.ok(!existsSync(join(deadDir, ".done")));

  // Deadline timeout writes .failed and exits 1.
  const timeoutDir = join(root, "timeout-ready");
  const timed = runWait(
    "timeout",
    timeoutDir,
    ["--deadline", String(nowSec() + 5), "--platforms", "linux-x64", "--grace", "60", "--poll-interval", "0"],
    ["mesh:linux-x64"],
  );
  assert.equal(timed.res.status, 1);
  assert.match(timed.res.stdout + timed.res.stderr, /::error::timed out waiting for station native archives: mesh:linux-x64/);
  assert.ok(existsSync(join(timeoutDir, ".failed")));
  assert.ok(!existsSync(join(timeoutDir, ".done")));

  // Non-zero exit from native.ts missing triggers EXIT trap and writes .failed.
  const errDir = join(root, "error-ready");
  const errored = runWait(
    "error",
    errDir,
    ["--deadline", String(nowSec() + 60), "--platforms", "linux-x64", "--poll-interval", "0"],
    ["mesh:linux-x64"],
  );
  assert.notEqual(errored.res.status, 0);
  assert.ok(existsSync(join(errDir, ".failed")));
  assert.ok(!existsSync(join(errDir, ".done")));
});

test("release.sh --station-other pipelines per-platform readiness and fails closed on .failed or fetch error", { skip: process.platform !== "linux" }, t => {
  const setup = () => {
    const root = mkdtempSync(join(tmpdir(), "station-pipeline-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const dir of [".github", "scripts", "shared", "station", "cloud", "bin", "ready", "out"]) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    for (const name of [".github/release.sh", ".node-version", "scripts/release.sh"]) {
      copyFileSync(new URL("../" + name, import.meta.url), join(root, name));
    }
    const tool = (name: string, body: string) => writeFileSync(join(root, "bin", name), "#!/bin/sh\nset -eu\n" + body, { mode: 0o755 });
    tool("uname", 'case "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac');
    tool("pnpm", 'if [ "$1" = run ] && [ "$2" = build ]; then echo built >> "$STORE/builds"; fi; exit 0');
    writeFileSync(join(root, "scripts/native.ts"), `
import { appendFileSync } from "node:fs";
const [cmd, ...args] = process.argv.slice(2);
if (cmd !== "fetch-many") throw new Error("unexpected " + cmd);
const phase = process.env.STILLFAIL_STATION_BUILT === "1" ? "post" : "pre";
appendFileSync(process.env.STORE + "/fetches", phase + ":" + args.join(",") + "\\n");
if (process.env.FAIL_FETCH && args.includes(process.env.FAIL_FETCH)) process.exit(1);
`);
    writeFileSync(join(root, "scripts/station-bundle.sh"), `set -eu
echo "$2" >> "$STORE/bundles"
if [ "$2" = linux-x64 ] && [ -n "\${UNLOCK_WIN32:-}" ]; then
  : > "$STILLFAIL_NATIVE_READY_DIR/win32-x64.ready"
fi
mkdir -p "$1/stillfail"
echo "$2" > "$1/stillfail/platform"
`);
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "test"], { cwd: root });
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: join(root, "bin") + ":" + process.env.PATH,
      HOME: root,
      STORE: root,
      STILLFAIL_BUILD: "456",
      RELEASE_DIR: join(root, "out"),
      STILLFAIL_NATIVE_READY_DIR: join(root, "ready"),
    };
    return { root, baseEnv };
  };

  // Case A: skip unpublished items in prefetch, pack linux-x64 while win32-x64 waits, strictly fetch needed items only.
  {
    const { root, baseEnv } = setup();
    for (const p of ["linux-x64", "linux-arm64", "win32-arm64"]) writeFileSync(join(root, "ready", p + ".ready"), "");
    const r = spawnSync("sh", [".github/release.sh", "station", "--station-other"], {
      cwd: root,
      encoding: "utf8",
      env: { ...baseEnv, STILLFAIL_MISSING_NATIVES: "station-pion:linux-x64 shell-station:linux-x64 runner:win32-x64", UNLOCK_WIN32: "1" },
    });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const fetches = readFileSync(join(root, "fetches"), "utf8").trim().split("\n");
    const pre = fetches.find(l => l.startsWith("pre:"))!.slice(4).split(",");
    assert.ok(!pre.includes("station-pion:linux-x64"), "prefetch must skip missing station-pion:linux-x64");
    assert.ok(!pre.includes("runner:win32-x64"), "prefetch must skip missing runner:win32-x64");
    assert.ok(pre.includes("runner:linux-x64") && pre.includes("cli:win32-arm64"));
    const post = fetches.filter(l => l.startsWith("post:")).map(l => l.slice(5)).sort();
    assert.deepEqual(post, ["runner:win32-x64", "station-pion:linux-x64"]);
    const bundles = readFileSync(join(root, "bundles"), "utf8").trim().split("\n").sort();
    assert.deepEqual(bundles, ["linux-arm64", "linux-x64", "win32-arm64", "win32-x64"]);
  }

  // Case B: strict fetch-many failure after .ready aborts before bundling that platform.
  {
    const { root, baseEnv } = setup();
    for (const p of ["linux-x64", "linux-arm64", "win32-x64", "win32-arm64"]) writeFileSync(join(root, "ready", p + ".ready"), "");
    const r = spawnSync("sh", [".github/release.sh", "station", "--station-other"], {
      cwd: root,
      encoding: "utf8",
      env: { ...baseEnv, STILLFAIL_MISSING_NATIVES: "runner:win32-x64", FAIL_FETCH: "runner:win32-x64" },
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /failed to fetch missing native archives for win32-x64: runner:win32-x64/);
    const bundles = existsSync(join(root, "bundles")) ? readFileSync(join(root, "bundles"), "utf8").trim().split("\n") : [];
    assert.ok(!bundles.includes("win32-x64"), "must not fall back to station-bundle.sh after fetch-many failure");
  }

  // Case C: .failed marker fails fast before bundling any platform.
  {
    const { root, baseEnv } = setup();
    writeFileSync(join(root, "ready/.failed"), "");
    const r = spawnSync("sh", [".github/release.sh", "station", "--station-other"], {
      cwd: root,
      encoding: "utf8",
      env: { ...baseEnv, STILLFAIL_MISSING_NATIVES: "runner:linux-x64" },
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /native wait failed before bundling/);
    assert.ok(!existsSync(join(root, "bundles")), "must never bundle after .failed");
  }

  // Case D: even if every prefetchable archive is missing, the station's build still runs once before per-platform fetch/bundle.
  {
    const { root, baseEnv } = setup();
    const allMissing: string[] = [];
    for (const p of ["linux-x64", "linux-arm64", "win32-x64", "win32-arm64"]) {
      writeFileSync(join(root, "ready", p + ".ready"), "");
      const parts = ["launcher", "runner", "rescue", "cli", "updater", "station-pion", "mar",
        ...(p.startsWith("linux-") ? ["screen-linux"] : ["screen", "agent-desktop"])];
      for (const part of parts) allMissing.push(`${part}:${p}`);
    }
    const r = spawnSync("sh", [".github/release.sh", "station", "--station-other"], {
      cwd: root,
      encoding: "utf8",
      env: { ...baseEnv, STILLFAIL_MISSING_NATIVES: allMissing.join(" ") },
    });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.equal(readFileSync(join(root, "builds"), "utf8").trim(), "built");
    const fetches = readFileSync(join(root, "fetches"), "utf8").trim().split("\n");
    assert.ok(fetches.every(l => l.startsWith("post:")), "no prefetch when all entries are missing");
    assert.equal(fetches.length, 4);
  }
});

test("beta station --station-mac-sign and --station-mac-pack split signing from Linux bundling with hardlink dedup and symlink", { skip: process.platform !== "linux" }, t => {
  const root = mkdtempSync(join(tmpdir(), "station-mac-split-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = (name: string) => join(root, name);
  for (const dir of [".github", "scripts", "shared", "station/dist/skills", "bin", "cloud", "natives/helper"]) {
    mkdirSync(path(dir), { recursive: true });
  }
  for (const name of [".github/release.sh", ".node-version", "scripts/release.sh", "scripts/release-put.sh", "scripts/station-bundle.sh"]) {
    copyFileSync(new URL("../" + name, import.meta.url), path(name));
  }
  writeFileSync(path("bin/stillfail"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  for (const name of ["browser-run.mjs", "skills/example.md"]) writeFileSync(path("station/dist/" + name), "// asset\n");
  writeFileSync(path("station/dist/linux-portal.py"), "# linux only\n");
  writeFileSync(path("scripts/installers.ts"), `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const [dir] = process.argv.slice(2);
writeFileSync(join(dir, "install.en.sh"), "#!/bin/sh\\n");
`);
  // Mock the 8 darwin-arm64 native parts (including both Helper.app bundles with shared identical binary for #15929 hardlink dedup).
  for (const [name, body] of [
    ["launcher", "launcher-bin"],
    ["stillfail-runner", "runner-bin"],
    ["stillfail-rescue", "rescue-bin"],
    ["stillfail-cli", "cli-bin"],
    ["stillfail-updater", "updater-bin"],
    ["mar", "mar-bin"],
    ["stillfail-station-pion", "station-pion-bin"],
  ] as const) {
    writeFileSync(path("natives/" + name), body, { mode: 0o755 });
  }
  for (const appName of ["still.fail Helper.app", "monoid Helper.app"]) {
    mkdirSync(path(`natives/helper/${appName}/Contents/MacOS`), { recursive: true });
    writeFileSync(path(`natives/helper/${appName}/Contents/Info.plist`), `<plist>${appName}</plist>`);
    writeFileSync(path(`natives/helper/${appName}/Contents/MacOS/agent-desktop`), "shared-agent-desktop-bytes", { mode: 0o755 });
    writeFileSync(path(`natives/helper/${appName}/Contents/MacOS/agent-desktop-macos-helper`), "shared-helper-bytes", { mode: 0o755 });
  }
  writeFileSync(path("scripts/native.ts"), `
import { appendFileSync } from "node:fs";
import { join } from "node:path";
const [cmd, ...args] = process.argv.slice(2);
if (cmd === "fetch-many") {
  appendFileSync("fetches", args.join(",") + "\\n");
} else if (cmd === "files") {
  const [platform, ...parts] = args;
  if (platform !== "darwin-arm64") throw new Error("unexpected platform " + platform);
  const map: Record<string, string> = {
    launcher: "natives/launcher",
    runner: "natives/stillfail-runner",
    rescue: "natives/stillfail-rescue",
    cli: "natives/stillfail-cli",
    updater: "natives/stillfail-updater",
    mar: "natives/mar",
    "station-pion": "natives/stillfail-station-pion",
    helper: "natives/helper/still.fail Helper.app",
  };
  for (const p of parts) console.log(join(process.cwd(), map[p]!));
} else {
  throw new Error("unexpected native.ts cmd: " + cmd);
}
`);
  writeFileSync(path(".github/sign-station.sh"), `#!/bin/sh
set -eu
echo "$#" > "${path("signed-args")}"
while [ $# -gt 0 ]; do
  [ -e "$1" ] || { echo "missing sign target $1" >&2; exit 1; }
  if [ "$2" = fail.still.helper ]; then
    mkdir -p "$1/Contents/_CodeSignature"
    printf '<plist/>\\n' > "$1/Contents/_CodeSignature/CodeResources"
  fi
  printf '%s %s\n' "$2" "$(basename "$1")" >> "${path("signed-list")}"
  shift 2
done
`, { mode: 0o755 });
  const tool = (name: string, body: string) => writeFileSync(path("bin/" + name), "#!/bin/sh\nset -eu\n" + body, { mode: 0o755 });
  tool("uname", 'case "$1" in -s) echo "$SYSTEM" ;; -m) echo arm64 ;; esac');
  tool("pnpm", `
case "$1" in
  install)
    echo "$1" >> "$STORE/pnpm-calls"
    [ "$SYSTEM" != Darwin ] || { echo "pnpm must not run in --station-mac-sign" >&2; exit 1; }
    exit 0 ;;
  run)
    echo "$1 $2" >> "$STORE/pnpm-calls"
    [ "$SYSTEM" != Darwin ] || { echo "pnpm must not run in --station-mac-sign" >&2; exit 1; }
    mkdir -p dist/skills
    for name in browser-run.mjs skills/example.md; do printf '// asset\\n' > "dist/$name"; done
    printf "# linux only\\n" > dist/linux-portal.py
    exit 0 ;;
esac
file="$STORE/$6"
case "$5" in
  put) mkdir -p "$(dirname "$file")"; cp "$8" "$file" ;;
  get) [ -f "$file" ] || { echo "The specified key does not exist." >&2; exit 1; }; cp "$file" "$8" ;;
  *) exit 1 ;;
esac`);
  const env: NodeJS.ProcessEnv = {
    PATH: path("bin") + ":" + process.env.PATH,
    HOME: root,
    STORE: root,
    SYSTEM: "Darwin",
    STILLFAIL_BUILD: "456",
    RELEASE_DIR: path("mac-signed"),
    MACOS_DEVELOPER_ID_KEYCHAIN_B64_1: "fixture",
    KEYCHAIN_PASSWORD_AFK: "fixture",
  };
  const run = (cmd: string, ...args: string[]) => execFileSync(cmd, args, { cwd: root, env, encoding: "utf8", stdio: "pipe" }).trim();
  run("git", "init", "-q");
  run("git", "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "test: mac split");

  // 1. macOS sign-only job: zero pnpm, signs all 7 binaries + 2 Helper.apps, hands off via release-put.sh --hand.
  run("sh", ".github/release.sh", "station", "--station-mac-sign");
  assert.ok(!existsSync(path("pnpm-calls")), "--station-mac-sign must not invoke pnpm");
  assert.ok(!existsSync(path("mac-signed/stillfail/bin")), "sign-only handoff must not contain bin/");
  assert.ok(!existsSync(path("mac-signed/stillfail/VERSION")), "sign-only handoff must not contain metadata");
  const signedList = readFileSync(path("signed-list"), "utf8").trim().split("\n");
  assert.ok(signedList.includes("fail.still.station stillfail-station"));
  assert.ok(signedList.includes("fail.still.helper still.fail Helper.app"));
  assert.ok(signedList.includes("fail.still.helper monoid Helper.app"));
  env.STILLFAIL_HAND_SHA256_OUT = path("sign-digest");
  const signHand = run("sh", "scripts/release-put.sh", "--hand", path("mac-signed"));
  delete env.STILLFAIL_HAND_SHA256_OUT;

  // 2. Linux pack job: unhand with digest verification, assemble tarball without keychain or native.ts calls.
  delete env.MACOS_DEVELOPER_ID_KEYCHAIN_B64_1;
  delete env.KEYCHAIN_PASSWORD_AFK;
  env.SYSTEM = "Linux";
  env.STILLFAIL_HAND_EXPECT_SHA256 = readFileSync(path("sign-digest"), "utf8").trim();
  run("sh", "scripts/release-put.sh", "--unhand", path("unhanded"), signHand);
  delete env.STILLFAIL_HAND_EXPECT_SHA256;
  rmSync(path("fetches"));
  env.RELEASE_DIR = path("packed");
  env.STILLFAIL_MAC_SIGNED_DIR = path("unhanded");
  run("sh", ".github/release.sh", "station", "--station-mac-pack");
  assert.ok(!existsSync(path("fetches")), "--station-mac-pack must not fetch natives");
  assert.ok(existsSync(path("packed/beta/stillfail-station-darwin-arm64.tar.gz")));
  assert.ok(existsSync(path("packed/beta/stillfail-station-darwin-arm64.tar.xz")));

  // Inspect packed tar.gz: symlink preserved, #15929 hardlinks deduped, linux-*.py removed, metadata present.
  const listing = run("tar", "-tvzf", path("packed/beta/stillfail-station-darwin-arm64.tar.gz"));
  assert.match(listing, /stillfail\/station\/stillfail-pion -> stillfail-station-pion/);
  assert.match(listing, /link to stillfail\/station\/.*Helper\.app\/Contents\/MacOS\/agent-desktop/);
  assert.doesNotMatch(listing, /linux-portal\.py/);
  assert.match(listing, /stillfail\/VERSION/);
  assert.match(listing, /stillfail\/station\/browser-run\.mjs/);
  assert.doesNotMatch(listing, /stillfail\/station\/(main\.js|admin-cli\.js|pion-rules|mesh\.node)/);

  // 3. Fail-closed: missing Helper _CodeSignature/CodeResources or a required signed native binary aborts --station-mac-pack.
  rmSync(path("unhanded/stillfail/station/monoid Helper.app/Contents/_CodeSignature/CodeResources"));
  const unsignedHelper = spawnSync("sh", [".github/release.sh", "station", "--station-mac-pack"], { cwd: root, env, encoding: "utf8" });
  assert.notEqual(unsignedHelper.status, 0);
  assert.match(unsignedHelper.stderr, /missing _CodeSignature\/CodeResources in monoid Helper\.app/);
  writeFileSync(path("unhanded/stillfail/station/monoid Helper.app/Contents/_CodeSignature/CodeResources"), "<plist/>\n");

  rmSync(path("unhanded/stillfail/station/mar"));
  const bad = spawnSync("sh", [".github/release.sh", "station", "--station-mac-pack"], { cwd: root, env, encoding: "utf8" });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /missing signed native station\/mar/);
});
