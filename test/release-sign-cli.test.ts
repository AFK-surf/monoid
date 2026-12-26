import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/release-sign.ts", import.meta.url));
const { privateKey } = generateKeyPairSync("ed25519");
const testPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();

function runSign(args: string[], extraEnv: Record<string, string | undefined> = {}) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    RELEASE_SIGNING_KEY: testPem,
    ...extraEnv,
  };
  delete env.CI;
  delete env.RELEASE_SIGNING_KEY_PQ;
  return spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env,
    timeout: 15_000,
  });
}

function makeTarGz(dir: string, name: string, content: string): string {
  const src = join(dir, `${name}-src`);
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, "payload.txt"), content);
  const out = join(dir, `${name}.tar.gz`);
  execFileSync("tar", ["-czf", out, "-C", src, "payload.txt"], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  return out;
}

test("release-sign rejects unknown flags, cross-command flags, missing values, duplicates, and extra positionals", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "release-sign-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "app.exe");
  writeFileSync(bin, "binary-payload");
  const tgz = makeTarGz(dir, "st", "station");
  const outFeed = join(dir, "station.json");
  const keyA = join(dir, "a.pem");
  const keyB = join(dir, "b.pem");

  const cases: { label: string; args: string[] }[] = [
    { label: "typo --min_os on file", args: ["file", bin, "--kind", "stillfail-desktop-win", "--build", "10", "--min_os", "10.0"] },
    { label: "typo --raw_archive on file", args: ["file", bin, "--kind", "stillfail-desktop-win", "--build", "10", "--raw_archive"] },
    { label: "duplicate --build on file", args: ["file", bin, "--kind", "stillfail-desktop-win", "--build", "10", "--build", "20"] },
    { label: "missing --kind value eaten by --build", args: ["file", bin, "--kind", "--build", "10"] },
    { label: "extra positional on file", args: ["file", bin, join(dir, "other.exe"), "--kind", "stillfail-desktop-win", "--build", "10"] },
    { label: "cross-command --raw on station", args: ["station", outFeed, "--build", "10", "--commit", "a".repeat(40), "--raw", bin, `linux-x64=${tgz}`] },
    { label: "extra positional on keygen", args: ["keygen", keyA, keyB] },
  ];

  for (const { label, args } of cases) {
    rmSync(`${bin}.sig`, { force: true });
    rmSync(outFeed, { force: true });
    rmSync(keyA, { force: true });
    const res = runSign(args);
    assert.equal(res.status, 2, `${label}: expected exit 2, got ${res.status} (stderr: ${res.stderr})`);
    assert.equal(existsSync(`${bin}.sig`), false, `${label}: must not write .sig`);
    assert.equal(existsSync(outFeed), false, `${label}: must not write feed`);
    assert.equal(existsSync(keyA), false, `${label}: must not write key`);
  }
});

test("release-sign refuses duplicate platform specs in station and rescue subcommands", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "release-sign-dup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tgzA = makeTarGz(dir, "a", "alpha");
  const tgzB = makeTarGz(dir, "b", "beta");
  const binA = join(dir, "rescue-a");
  const binB = join(dir, "rescue-b");
  writeFileSync(binA, "rescue-alpha");
  writeFileSync(binB, "rescue-beta");

  const stOut = join(dir, "station.json");
  const stRes = runSign(["station", stOut, "--build", "12", "--commit", "b".repeat(40), `linux-x64=${tgzA}`, `linux-x64=${tgzB}`]);
  assert.notEqual(stRes.status, 0, "duplicate station platform must fail");
  assert.match(stRes.stderr, /duplicate/i);
  assert.equal(existsSync(stOut), false, "duplicate station platform must not write feed");

  const rsOut = join(dir, "rescue.json");
  const rsRes = runSign(["rescue", rsOut, "--build", "12", "--commit", "b".repeat(40), `linux-x64=${binA}`, `linux-x64=${binB}`]);
  assert.notEqual(rsRes.status, 0, "duplicate rescue platform must fail");
  assert.match(rsRes.stderr, /duplicate/i);
  assert.equal(existsSync(rsOut), false, "duplicate rescue platform must not write feed");
});

test("release-sign rejects non-decimal --build and --expires values", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "release-sign-num-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "app.exe");
  writeFileSync(bin, "binary-payload");

  for (const badBuild of ["0x10", "1e3", "012", " 5 "]) {
    rmSync(`${bin}.sig`, { force: true });
    const res = runSign(["file", bin, "--kind", "stillfail-desktop-win", "--build", badBuild]);
    assert.equal(res.status, 2, `bad --build ${JSON.stringify(badBuild)}: expected exit 2, got ${res.status}`);
    assert.equal(existsSync(`${bin}.sig`), false);
  }
  for (const badExpires of ["1e9", "0x100", "0123"]) {
    rmSync(`${bin}.sig`, { force: true });
    const res = runSign(["file", bin, "--kind", "stillfail-desktop-win", "--build", "10", "--expires", badExpires]);
    assert.notEqual(res.status, 0, `bad --expires ${JSON.stringify(badExpires)}: must fail`);
    assert.equal(existsSync(`${bin}.sig`), false);
  }
});

test("release-sign handles missing --raw-archive tar.gz and spawn errors cleanly without uncaught stream errors", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "release-sign-raw-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const missing = join(dir, "missing.tar.gz");

  const res = runSign(["file", missing, "--kind", "stillfail-desktop-linux", "--build", "10", "--raw-archive"]);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /release-sign:.*ENOENT/);
  assert.doesNotMatch(res.stderr, /triggerUncaughtException|Unhandled 'error' event|ERR_UNHANDLED_ERROR/);

  // Missing external extractor binary (`tar`) in `station` with node dist fails cleanly rather than throwing uncaught error.
  const validTgz = makeTarGz(dir, "valid", "valid-payload");
  const nodeDist = makeTarGz(dir, "node-dist", "fake-node");
  const stOut = join(dir, "station.json");
  const noTar = runSign(
    ["station", stOut, "--build", "10", "--commit", "c".repeat(40), "--node", "24.0.0", `linux-x64=${validTgz},${nodeDist}`],
    { PATH: "" },
  );
  assert.equal(noTar.status, 1);
  assert.match(noTar.stderr, /release-sign:.*ENOENT/);
  assert.doesNotMatch(noTar.stderr, /triggerUncaughtException|Unhandled 'error' event|ERR_UNHANDLED_ERROR/);
  assert.equal(existsSync(stOut), false);

  // Valid --raw-archive .tar.gz succeeds and records raw hash/size.
  const ok = runSign(["file", validTgz, "--kind", "stillfail-desktop-linux", "--build", "10", "--min-os", "22.04", "--expires", "1900000000", "--raw-archive"]);
  assert.equal(ok.status, 0, ok.stderr);
  const sig = JSON.parse(readFileSync(`${validTgz}.sig`, "utf8")) as { release: string };
  const words = JSON.parse(Buffer.from(sig.release, "base64").toString("utf8")) as { build: number; min_os: string; expires: number; raw?: { sha256: string; size: number } };
  assert.equal(words.build, 10);
  assert.equal(words.min_os, "22.04");
  assert.equal(words.expires, 1900000000);
  assert.ok(words.raw && /^[0-9a-f]{64}$/.test(words.raw.sha256) && words.raw.size > 0);
});
