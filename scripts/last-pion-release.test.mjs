// scripts/last-pion-release.sh against a local HTTP fixture: normal download and cache hit,
// retries across a release rotation window, fail-closed exit when the checksum stays mismatched,
// manifest validation, tarball layout validation, and corrupt cache rejection.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./last-pion-release.sh", import.meta.url));
const linuxX64 = process.platform === "linux" && process.arch === "x64";

function makeTemp(t) {
  const dir = mkdtempSync(join(tmpdir(), "last-pion-release-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeTarball(dir, tag, opts = {}) {
  const stage = join(dir, `stage-${tag}`);
  const stationDir = join(stage, "stillfail", "station");
  mkdirSync(stationDir, { recursive: true });
  writeFileSync(join(stationDir, "stillfail-station-pion"), `#!/bin/sh\necho ${tag}\n`);
  chmodSync(join(stationDir, "stillfail-station-pion"), opts.pionMode ?? 0o755);
  writeFileSync(join(stationDir, "stillfail-runner"), `#!/bin/sh\necho runner-${tag}\n`);
  chmodSync(join(stationDir, "stillfail-runner"), opts.runnerMode ?? 0o755);
  if (!opts.withoutPionLink) symlinkSync("stillfail-station-pion", join(stationDir, "stillfail-pion"));
  if (opts.withMainJs) writeFileSync(join(stationDir, "main.js"), "console.log('node');\n");
  if (opts.withMainJsLink) symlinkSync("missing-main.js", join(stationDir, "main.js"));
  const tarPath = join(dir, `${tag}.tar.gz`);
  const r = spawnSync("tar", ["-czf", tarPath, "-C", stage, "stillfail"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const bytes = readFileSync(tarPath);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { bytes, sha256 };
}

function makeManifest(version, sha256, node = "") {
  const release = Buffer.from(JSON.stringify({
    kind: "station",
    version,
    node,
    builds: { "linux-x64": { sha256 } },
  })).toString("base64");
  return JSON.stringify({ version, release });
}

async function startFixture(t, handler) {
  const counts = { manifest: 0, tarball: 0 };
  const server = createServer((req, res) => {
    const path = req.url ?? "/";
    if (path === "/station.json") counts.manifest += 1;
    else if (path === "/stillfail-station-linux-x64.tar.gz") counts.tarball += 1;
    const reply = handler(path);
    res.writeHead(reply.status ?? 200);
    res.end(reply.body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  return {
    counts,
    manifestUrl: `${origin}/station.json`,
    tarballUrl: `${origin}/stillfail-station-linux-x64.tar.gz`,
  };
}

function runScript(cacheDir, manifestUrl, tarballUrl) {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [script, cacheDir], {
      env: {
        ...process.env,
        STILLFAIL_STABLE_MANIFEST_URL: manifestUrl,
        STILLFAIL_STABLE_TARBALL_URL: tarballUrl,
        STILLFAIL_RELEASE_RETRY_DELAY_SECS: "0",
        NO_PROXY: "127.0.0.1,localhost",
        no_proxy: "127.0.0.1,localhost",
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("downloads, verifies, unpacks pure-Pion release, and hits cache on repeat", { skip: !linuxX64 }, async (t) => {
  const tmp = makeTemp(t);
  const pkg = makeTarball(tmp, "v1");
  const cacheDir = join(tmp, "cache");
  const fx = await startFixture(t, (p) =>
    p === "/station.json" ? { body: makeManifest("0.1.19870", pkg.sha256) } : { body: pkg.bytes },
  );

  const first = await runScript(cacheDir, fx.manifestUrl, fx.tarballUrl);
  assert.equal(first.status, 0, first.stderr);
  const outDir = first.stdout.trim();
  assert.equal(outDir, join(cacheDir, pkg.sha256, "stillfail"));
  assert.ok(existsSync(join(outDir, "station", "stillfail-station-pion")));
  assert.ok(existsSync(join(outDir, "station", "stillfail-runner")));
  assert.ok(existsSync(join(outDir, "station", "stillfail-pion")));
  assert.ok(!existsSync(join(outDir, "station", "main.js")));
  assert.deepEqual(fx.counts, { manifest: 1, tarball: 1 });

  const second = await runScript(cacheDir, fx.manifestUrl, fx.tarballUrl);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout.trim(), outDir);
  assert.deepEqual(fx.counts, { manifest: 2, tarball: 1 });
});

test("retries across release rotation and succeeds on attempt 3", { skip: !linuxX64 }, async (t) => {
  const tmp = makeTemp(t);
  const oldPkg = makeTarball(tmp, "v1");
  const newPkg = makeTarball(tmp, "v2");
  const cacheDir = join(tmp, "cache");
  let manifestHits = 0;
  const fx = await startFixture(t, (p) => {
    if (p === "/station.json") {
      manifestHits += 1;
      const ver = manifestHits < 3 ? ["0.1.19870", oldPkg.sha256] : ["0.1.19871", newPkg.sha256];
      return { body: makeManifest(ver[0], ver[1]) };
    }
    return { body: newPkg.bytes };
  });

  const res = await runScript(cacheDir, fx.manifestUrl, fx.tarballUrl);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), join(cacheDir, newPkg.sha256, "stillfail"));
  assert.match(res.stderr, /attempt 1\/3/);
  assert.match(res.stderr, /attempt 2\/3/);
  assert.deepEqual(fx.counts, { manifest: 3, tarball: 3 });
  assert.ok(!existsSync(join(cacheDir, oldPkg.sha256)));
});

test("fails closed when checksum stays mismatched after 3 attempts", { skip: !linuxX64 }, async (t) => {
  const tmp = makeTemp(t);
  const expected = makeTarball(tmp, "expected");
  const wrong = makeTarball(tmp, "wrong");
  const cacheDir = join(tmp, "cache");
  const fx = await startFixture(t, (p) =>
    p === "/station.json" ? { body: makeManifest("0.1.19870", expected.sha256) } : { body: wrong.bytes },
  );

  const res = await runScript(cacheDir, fx.manifestUrl, fx.tarballUrl);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /sha256 mismatch.*after 3 attempts/);
  assert.deepEqual(fx.counts, { manifest: 3, tarball: 3 });
  assert.deepEqual(existsSync(cacheDir) ? readdirSync(cacheDir) : [], []);
});

test("rejects bad manifests (node, base64, sha256) without downloading tarball", { skip: !linuxX64 }, async (t) => {
  const tmp = makeTemp(t);
  const pkg = makeTarball(tmp, "v1");
  const cases = [
    { name: "node", body: makeManifest("0.1.17960", pkg.sha256, "22.14.0"), err: /empty node field/ },
    { name: "bad-base64", body: JSON.stringify({ version: "0.1.19870", release: "!!!not-base64!!!" }), err: /base64|invalid/i },
    { name: "bad-sha-short", body: makeManifest("0.1.19870", "deadbeef"), err: /invalid linux-x64 sha256/ },
    { name: "bad-sha-upper", body: makeManifest("0.1.19870", pkg.sha256.toUpperCase()), err: /invalid linux-x64 sha256/ },
  ];
  for (const c of cases) {
    const cacheDir = join(tmp, `cache-${c.name}`);
    const fx = await startFixture(t, () => ({ body: c.body }));
    const res = await runScript(cacheDir, fx.manifestUrl, fx.tarballUrl);
    assert.notEqual(res.status, 0, c.name);
    assert.match(res.stderr, c.err, c.name);
    assert.deepEqual(fx.counts, { manifest: 1, tarball: 0 }, c.name);
  }
});

test("rejects tarballs with main.js (file or symlink) or missing stillfail-pion", { skip: !linuxX64 }, async (t) => {
  const tmp = makeTemp(t);
  const cases = [
    { name: "main-js", opts: { withMainJs: true } },
    { name: "main-js-link", opts: { withMainJsLink: true } },
    { name: "missing-pion-link", opts: { withoutPionLink: true } },
  ];
  for (const c of cases) {
    const pkg = makeTarball(tmp, c.name, c.opts);
    const cacheDir = join(tmp, `cache-${c.name}`);
    const fx = await startFixture(t, (p) =>
      p === "/station.json" ? { body: makeManifest("0.1.19870", pkg.sha256) } : { body: pkg.bytes },
    );
    const res = await runScript(cacheDir, fx.manifestUrl, fx.tarballUrl);
    assert.notEqual(res.status, 0, c.name);
    assert.match(res.stderr, /failed layout check/, c.name);
    assert.deepEqual(existsSync(cacheDir) ? readdirSync(cacheDir) : [], [], c.name);
  }
});

test("fails closed on incomplete existing cache entry without deleting it", { skip: !linuxX64 }, async (t) => {
  const tmp = makeTemp(t);
  const pkg = makeTarball(tmp, "v1");
  const cacheDir = join(tmp, "cache");
  const brokenStation = join(cacheDir, pkg.sha256, "stillfail", "station");
  mkdirSync(brokenStation, { recursive: true });
  writeFileSync(join(brokenStation, "stillfail-station-pion"), "partial");
  chmodSync(join(brokenStation, "stillfail-station-pion"), 0o755);
  const fx = await startFixture(t, (p) =>
    p === "/station.json" ? { body: makeManifest("0.1.19870", pkg.sha256) } : { body: pkg.bytes },
  );

  const res = await runScript(cacheDir, fx.manifestUrl, fx.tarballUrl);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /existing cache entry.*incomplete or invalid/);
  assert.ok(existsSync(join(brokenStation, "stillfail-station-pion")));
  assert.deepEqual(fx.counts, { manifest: 1, tarball: 0 });
});
