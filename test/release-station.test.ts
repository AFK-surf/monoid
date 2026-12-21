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
  tool("curl", '[ "$1" = -fs ] && [ "$2" = -r ]'); // All Node distributions already published.
  tool("pnpm", `
case "$1" in install|run) test "$RELEASE_DIR" != "$STORE/linux"; exit 0 ;; esac
file="$STORE/$6"
case "$5" in
  put) mkdir -p "$(dirname "$file")"; cp "$8" "$file"; echo "$6" >> "$STORE/uploads" ;;
  get) cp "$file" "$8" ;;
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
cp .node-version "$1/stillfail/NODE_VERSION"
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
  for (const marker of markers) {
    restore();
    const file = path("linux/beta/" + marker);
    const saved = readFileSync(file);
    writeFileSync(file, "");
    reject(merge, new RegExp("missing " + marker));
    writeFileSync(file, saved);
  }
  for (const p of platforms) {
    restore();
    const file = path("linux/" + archive(p));
    const bad = readFileSync(file);
    bad[0] = bad[0]! ^ 1;
    writeFileSync(file, bad);
    reject(merge, new RegExp(p + " archive digest mismatch"));
  }
  restore();
  const version = readFileSync(path(".node-version"), "utf8").trim();
  for (const p of platforms) {
    const dist = "node-v" + version + "-" + p.replace("win32-", "win-");
    if (p.startsWith("win32")) {
      mkdirSync(path(dist));
      writeFileSync(path(dist + "/node.exe"), p);
      run("zip", "-q", "node/" + dist + ".zip", dist + "/node.exe");
    } else {
      mkdirSync(path("node/" + dist + "/bin"), { recursive: true });
      writeFileSync(path("node/" + dist + "/bin/node"), p, { mode: 0o755 });
      writeFileSync(path("node/" + dist + "/LICENSE"), "fixture");
    }
  }
  const keys = ["keygen", "keygen-pq"].map(cmd => run("node", "scripts/release-sign.ts", cmd, cmd).split(" ")[0]);
  env.RELEASE_SIGNING_KEY = readFileSync(path("keygen"), "utf8");
  env.RELEASE_SIGNING_KEY_PQ = readFileSync(path("keygen-pq"), "utf8");
  run("sh", ...merge);
  assert.ok(!existsSync(path("fetches")));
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
      rawSize: raw.length, nodeSha256: sha(Buffer.from(p)) });
  }
});
