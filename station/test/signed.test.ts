// Signed releases (scripts/release-sign.ts): what verifies and what does not, the release signed by
// scripts/release-sign.ts as CI signs it, and `stillfail-station update` saying what to run.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { RELEASE_KEYS, Unverified, allowed, expected, keyId, sha256, trustedKeys, verifyFeed, verifySigned } from "../../shared/release-signed.ts";
import { gunzipSync } from "node:zlib";
import { storedZip } from "../../scripts/delta.ts";
import { updateCommand } from "../src/updates/command.ts";
import { platform } from "../src/updates/versions.ts";
import { KEY, OTHER, SHA_A, SHA_B, feedOf, nextRelease, programBytes, signed, trusted, withDeltas, words } from "./release-fakes.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const temp = () => realpathSync(mkdtempSync(join(tmpdir(), "stillfail-signed-")));
const unverified = (f: () => unknown, why: RegExp) => assert.throws(f, (e: Error) => e instanceof Unverified && why.test(e.message));

describe("signed releases", () => {
  test("`stillfail-station update` sets the channel asked, verifies the latest, and says what to run", async (t) => {
    const asked: string[] = [];
    let feed: object = feedOf(1310);
    const server = createServer((req, res) => {
      asked.push(req.url ?? "");
      if (req.url === "/stations/releases/station-beta.json") return void res.end(JSON.stringify(feed));
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    t.after(() => server.close());
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const data = temp();
    const app = join(data, "app");
    mkdirSync(join(app, "bin"), { recursive: true });
    mkdirSync(join(data, "mesh"));
    writeFileSync(join(app, "BUILD"), "1300\n");
    // In Comma: its releases under /stations.
    writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({ origin, provider: "comma" }));
    const said: string[] = [];
    const log = console.log;
    const error = console.error;
    console.log = (s: string) => said.push(s);
    console.error = (s: string) => said.push(`! ${s}`);
    try {
      // No installer in the release (one from before they were bundled): refused.
      assert.equal(await updateCommand(["update", "--beta", "--app", app, "--data", data], data, trusted), 1);
      assert.match(said.pop()!, /不含安装脚本/);
      assert.equal(JSON.parse(readFileSync(join(data, "config.json"), "utf8")).updateChannel, "beta");
      writeFileSync(join(app, "bin", `install.zh.${process.platform === "win32" ? "ps1" : "sh"}`), "");
      assert.equal(await updateCommand(["update", "--app", app, "--data", data], data, trusted), 0);
      assert.deepEqual(said.pop()!.split("\n"), [
        `script=${join(app, "bin", `install.zh.${process.platform === "win32" ? "ps1" : "sh"}`)}`,
        `STILLFAIL_ORIGIN=${origin}/stations`,
        "STILLFAIL_CHANNEL=beta",
        `STILLFAIL_RELEASE_SHA256=${SHA_A}`,
        "STILLFAIL_RELEASE_BUILD=1310",
        `STILLFAIL_NODE_SHA256=${SHA_B}`,
        "STILLFAIL_INSTALL_LANG=zh",
      ]);
      // Not signed by a key it takes: refused, nothing to run.
      feed = feedOf(1310, {}, OTHER);
      assert.equal(await updateCommand(["update", "--app", app, "--data", data], data, trusted), 1);
      assert.match(said.pop()!, /签名校验失败/);
      feed = feedOf(1290);
      assert.equal(await updateCommand(["update", "--app", app, "--data", data], data, trusted), 1);
      assert.match(said.pop()!, /0\.1\.1290 早于当前的 0\.1\.1300/);
      assert.equal(await updateCommand(["update", "--app", app, "--beta", "--stable", "--data", data], data, trusted), 2);
    } finally {
      console.log = log;
      console.error = error;
    }
    assert.ok(asked.every((a) => a === "/stations/releases/station-beta.json"), asked.join());
  });

  test("`stillfail-station update` in its own process waits out a retry's pause instead of ending with exit code 13", async (t) => {
    // The command runs under main.ts' top-level await with no server holding the loop: a feed read broken once used to
    // leave only wall.sleep's unref'd timer, and Node ended the process with 13 before the read was tried again.
    const asked: string[] = [];
    const server = createServer((req, res) => {
      asked.push(req.url ?? "");
      if (asked.length === 1) return void req.socket.destroy();
      if (req.url === "/releases/station.json") return void res.end(JSON.stringify(feedOf(1310)));
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    t.after(() => server.close());
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const data = temp();
    const app = join(data, "app");
    mkdirSync(join(app, "bin"), { recursive: true });
    mkdirSync(join(data, "mesh"));
    writeFileSync(join(app, "BUILD"), "1300\n");
    writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({ origin }));
    const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
    const child = spawn(process.execPath, [main, "update", "--app", app, "--data", data], { env: { ...process.env, STILLFAIL_CONFIG: join(data, "config.json") } });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (s: string) => (stderr += s));
    child.stdout.resume();
    const code = await new Promise<number | null>((r) => child.on("close", r));
    assert.notEqual(code, 13, stderr);
    assert.doesNotMatch(stderr, /unsettled top-level await/);
    // Read again after the pause, and refused there: the tests' key is not a release key.
    assert.deepEqual(asked, ["/releases/station.json", "/releases/station.json"], stderr);
    assert.equal(code, 1, stderr);
  });

  test("`stillfail-station update` takes a delta from the build it runs, and says what it made for the installer", { skip: process.platform === "win32" && "a .tar.gz release" }, async (t) => {
    const data = temp();
    const app = join(data, "app");
    mkdirSync(join(app, "bin"), { recursive: true });
    mkdirSync(join(app, "station"));
    mkdirSync(join(data, "mesh"));
    writeFileSync(join(app, "BUILD"), "1300\n");
    writeFileSync(join(app, "bin", "install.zh.sh"), "");
    writeFileSync(join(app, "station", "main.js"), programBytes(200_000));
    const release = nextRelease(join(data, "release"), app);
    let feed: object = withDeltas(feedOf(1310, release.build), [release.entry(1300)]);
    const server = createServer((req, res) => {
      if (req.url === "/releases/station.json") return void res.end(JSON.stringify(feed));
      if (req.url === "/releases/station/next.delta") return void res.end(release.delta);
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    t.after(() => server.close());
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({ origin }));
    const said: string[] = [];
    const log = console.log;
    console.log = (s: string) => said.push(s);
    t.after(() => (console.log = log));
    assert.equal(await updateCommand(["update", "--app", app, "--data", data], data, trusted), 0);
    const told = Object.fromEntries(said.pop()!.split("\n").map((l) => l.split(/=(.*)/s).slice(0, 2) as [string, string]));
    assert.equal(told.STILLFAIL_RELEASE_SHA256, release.build.rawSha256);
    assert.match(told.STILLFAIL_ARCHIVE!, /[\\/]stillfail-handed\.[0-9a-f]+[\\/]stillfail\.tar\.gz$/);
    assert.ok(readFileSync(told.STILLFAIL_ARCHIVE!).equals(release.raw), "the release's raw archive");
    rmSync(dirname(told.STILLFAIL_ARCHIVE!), { recursive: true, force: true });
    // One whose hash is not the feed's: the installer downloads the release, checked by its own hash.
    feed = withDeltas(feedOf(1310, release.build), [{ ...release.entry(1300), sha256: SHA_A }]);
    assert.equal(await updateCommand(["update", "--app", app, "--data", data], data, trusted), 0);
    const plain = said.pop()!;
    assert.match(plain, new RegExp(`STILLFAIL_RELEASE_SHA256=${release.build.sha256}`));
    assert.doesNotMatch(plain, /STILLFAIL_ARCHIVE/);
    // The applier the running station starts apart from itself: what it makes, or why not (exit 1).
    const out = join(data, "made.tar");
    writeFileSync(join(data, "d"), release.delta);
    assert.equal(await updateCommand(["update", "--apply-delta", "--app", app, "--delta", join(data, "d"), "--out", out], data), 0);
    assert.ok(readFileSync(out).equals(release.raw));
    const errors: string[] = [];
    const error = console.error;
    console.error = (s: string) => errors.push(s);
    try {
      writeFileSync(join(app, "station", "main.js"), "changed since");
      assert.equal(await updateCommand(["update", "--apply-delta", "--app", app, "--delta", join(data, "d"), "--out", out], data), 1);
      assert.match(errors.pop()!, /old/);
      assert.equal(await updateCommand(["update", "--apply-delta", "--app", app], data), 2);
    } finally {
      console.error = error;
    }
  });

});
