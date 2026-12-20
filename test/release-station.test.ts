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

test("beta station signs all five archives and preserves both Mac markers for put retries", { skip: process.platform !== "linux" }, t => {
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
  tool("uname", 'case "$1" in -s) echo "$SYSTEM" ;; -m) echo arm64 ;; esac');
  tool("curl", '[ "$1" = -fs ] && [ "$2" = -r ]'); // All Node distributions already published.
  tool("pnpm", `
case "$1" in install|run) exit 0 ;; esac
file="$STORE/$6"
case "$5" in
  put) mkdir -p "$(dirname "$file")"; cp "$8" "$file"; echo "$6" >> "$STORE/uploads" ;;
  get) cp "$file" "$8" ;;
  *) exit 1 ;;
esac`);
  writeFileSync(path("scripts/native.ts"), 'import { appendFileSync } from "node:fs"; appendFileSync("fetches", process.argv[4] + "\\n");');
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
  const merge = [".github/release.sh", "station", "--station-merge"];
  for (const platform of ["darwin-arm64", "desktop"]) reject(["scripts/release.sh", "--beta", platform], /Apple silicon/);
  reject(mac, /no signing keychain/);
  env.MACOS_DEVELOPER_ID_KEYCHAIN_B64_1 = "fixture";
  reject(mac, /no signing keychain/);
  env.KEYCHAIN_PASSWORD_AFK = "fixture";
  reject(mac, /Apple silicon/);
  env.SYSTEM = "Darwin";
  run("sh", ...mac);
  const archive = "beta/stillfail-station-darwin-arm64.tar.gz";
  assert.deepEqual(readdirSync(path("mac")), ["beta"]);
  assert.deepEqual([...new Set(readFileSync(path("fetches"), "utf8").trim().split("\n"))], ["darwin-arm64"]);
  rmSync(path("fetches"));
  env.STATION_MAC_SHA256 = sha(readFileSync(path("mac/" + archive)));
  put("--stage", path("mac"));
  env.STILLFAIL_HAND_SHA256_OUT = path("digest");
  const hand = put("--hand", "mac");
  delete env.STILLFAIL_HAND_SHA256_OUT;
  delete env.MACOS_DEVELOPER_ID_KEYCHAIN_B64_1;
  delete env.KEYCHAIN_PASSWORD_AFK;
  env.SYSTEM = "Linux";
  env.RELEASE_DIR = path("linux");
  env.STILLFAIL_HAND_EXPECT_SHA256 = readFileSync(path("digest"), "utf8").trim();
  put("--unhand", "linux", hand);
  delete env.STILLFAIL_HAND_EXPECT_SHA256;
  reject(merge, /stillfail-station-darwin-arm64.tar.gz/);
  env.STILLFAIL_UNSTAGE_MATCH = archive;
  put("--unstage", path("linux"));
  const bad = readFileSync(path("linux/" + archive));
  bad[0] = bad[0]! ^ 1;
  writeFileSync(path("linux/" + archive), bad);
  reject(merge, /Mac archive digest mismatch/);
  put("--unstage", path("linux"));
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
  assert.deepEqual(new Set(readFileSync(path("fetches"), "utf8").trim().split("\n")), new Set(platforms.slice(1)));
  assert.ok(!existsSync(path("linux/" + archive)));
  put("--stage", path("linux"));
  const combined = put("--hand", "linux");
  const uploads = readFileSync(path("uploads"), "utf8").trim().split("\n");
  assert.equal(uploads.length, 10); // Eight archives and two hands. The included JSON travels with the feed.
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
