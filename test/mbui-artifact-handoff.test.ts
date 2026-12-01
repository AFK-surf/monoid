import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const script = join(root, "scripts/mbui-artifact-handoff.sh");
const commit = "a".repeat(40);

function makePreload(dir: string, storeDir: string, corruptGet = false) {
  const preload = join(dir, corruptGet ? "preload-corrupt.mjs" : "preload.mjs");
  writeFileSync(preload, `
    import { createHash, randomUUID } from "node:crypto";
    import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
    import { dirname, join } from "node:path";

    const store = ${JSON.stringify(storeDir)};
    const commit = ${JSON.stringify(commit)};
    const corruptGet = ${JSON.stringify(corruptGet)};
    globalThis.fetch = async (at, init = {}) => {
      const url = new URL(at);
      if (url.hostname === "oidc.example.test") {
        return Response.json({ value: "fake-oidc-jwt" });
      }
      if (url.hostname === "app.still.fail" && url.pathname === "/releases/ci-natives" && init.method === "PUT") {
        const receipt = "1700000000-" + commit + "/" + randomUUID();
        const dest = join(store, receipt);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, Buffer.from(init.body));
        return Response.json({ receipt }, { status: 201 });
      }
      if (url.hostname === "app.still.fail" && url.pathname.startsWith("/releases/ci-natives/")) {
        const receipt = url.pathname.slice("/releases/ci-natives/".length);
        const bytes = Buffer.from(readFileSync(join(store, receipt)));
        if (corruptGet && bytes.length > 0) bytes[0] ^= 0xff;
        return new Response(bytes, { status: 200 });
      }
      throw new Error("unexpected fetch: " + (init.method ?? "GET") + " " + url.href);
    };
  `);
  return preload;
}

test("mbui-artifact-handoff stages pages_test via R2, shrinks upload dir to natives.r2.json, and restores files with permissions", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mbui-handoff-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storeDir = join(dir, "r2-store");
  const artifactDir = join(dir, "pages-test");
  mkdirSync(join(artifactDir, "nested"), { recursive: true });
  writeFileSync(join(artifactDir, "sfapp_pages_test.blackbox_test.exe"), "binary-payload-1234567890");
  chmodSync(join(artifactDir, "sfapp_pages_test.blackbox_test.exe"), 0o755);
  writeFileSync(join(artifactDir, "__blackbox_test_info.json"), '{"tests":42}\n');
  writeFileSync(join(artifactDir, "nested", "extra.txt"), "nested-ok");

  const preload = makePreload(dir, storeDir);
  const env = {
    ...process.env,
    NODE_OPTIONS: `--import ${preload}`,
    RUNNER_TEMP: dir,
    STILLFAIL_DIRECT_DNS: "",
    STILLFAIL_NATIVE_DIRECT_R2: "",
    STILLFAIL_NATIVE_CACHE: "",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.test/token",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-bearer",
  };

  const put = spawnSync("bash", [script, "put", "pages_test", artifactDir, commit], { cwd: root, encoding: "utf8", env });
  assert.equal(put.status, 0, `stdout:\n${put.stdout}\nstderr:\n${put.stderr}`);
  assert.deepEqual(readdirSync(artifactDir), ["natives.r2.json"]);
  const manifest = JSON.parse(readFileSync(join(artifactDir, "natives.r2.json"), "utf8"));
  assert.equal(manifest.length, 1);
  assert.equal(manifest[0].name, `mbui-pages-test-${commit.slice(0, 24)}.tar.gz`);

  // Tampered R2 payload must fail SHA-256 verification before unpacking.
  const corruptDir = join(dir, "corrupt-consumer");
  mkdirSync(corruptDir, { recursive: true });
  writeFileSync(join(corruptDir, "natives.r2.json"), readFileSync(join(artifactDir, "natives.r2.json")));
  const badGet = spawnSync("bash", [script, "get", corruptDir, commit], {
    cwd: root,
    encoding: "utf8",
    env: { ...env, NODE_OPTIONS: `--import ${makePreload(dir, storeDir, true)}` },
  });
  assert.notEqual(badGet.status, 0);
  assert.match(badGet.stderr, /failed SHA-256 verification/);
  assert.equal(existsSync(join(corruptDir, "sfapp_pages_test.blackbox_test.exe")), false);

  // Clean consumer restore via MBUI_HANDOFF_MANIFEST into a fresh directory (zero actions/download-artifact).
  const manifestRaw = readFileSync(join(artifactDir, "natives.r2.json"), "utf8").trim();
  const envConsumerDir = join(dir, "env-consumer");
  const envGet = spawnSync("bash", [script, "get", envConsumerDir, commit], {
    cwd: root,
    encoding: "utf8",
    env: { ...env, MBUI_HANDOFF_MANIFEST: manifestRaw },
  });
  assert.equal(envGet.status, 0, `stdout:\n${envGet.stdout}\nstderr:\n${envGet.stderr}`);
  assert.equal(existsSync(join(envConsumerDir, "natives.r2.json")), false);
  assert.equal(existsSync(join(envConsumerDir, manifest[0].name)), false);
  assert.equal(readFileSync(join(envConsumerDir, "sfapp_pages_test.blackbox_test.exe"), "utf8"), "binary-payload-1234567890");
  assert.notEqual(statSync(join(envConsumerDir, "sfapp_pages_test.blackbox_test.exe")).mode & 0o111, 0);
  assert.equal(readFileSync(join(envConsumerDir, "nested", "extra.txt"), "utf8"), "nested-ok");

  // Clean consumer restore unpacks all files, preserves executable bit, and removes manifest + tarball.
  const get = spawnSync("bash", [script, "get", artifactDir, commit], { cwd: root, encoding: "utf8", env });
  assert.equal(get.status, 0, `stdout:\n${get.stdout}\nstderr:\n${get.stderr}`);
  assert.equal(existsSync(join(artifactDir, "natives.r2.json")), false);
  assert.equal(existsSync(join(artifactDir, manifest[0].name)), false);
  assert.equal(readFileSync(join(artifactDir, "sfapp_pages_test.blackbox_test.exe"), "utf8"), "binary-payload-1234567890");
  assert.notEqual(statSync(join(artifactDir, "sfapp_pages_test.blackbox_test.exe")).mode & 0o111, 0);
  assert.equal(readFileSync(join(artifactDir, "__blackbox_test_info.json"), "utf8"), '{"tests":42}\n');
  assert.equal(readFileSync(join(artifactDir, "nested", "extra.txt"), "utf8"), "nested-ok");
});

test("mbui-artifact-handoff is a no-op for direct artifacts and empty or missing directories", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mbui-handoff-noop-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Missing dir on put -> exit 0, creates nothing.
  const missingPut = spawnSync("bash", [script, "put", "pkgs", join(dir, "nope"), commit], { cwd: root, encoding: "utf8" });
  assert.equal(missingPut.status, 0, missingPut.stderr);
  assert.equal(existsSync(join(dir, "nope")), false);

  // Empty dir on put -> exit 0, writes no manifest.
  const emptyDir = join(dir, "empty");
  mkdirSync(emptyDir);
  const emptyPut = spawnSync("bash", [script, "put", "pkgs", emptyDir, commit], { cwd: root, encoding: "utf8" });
  assert.equal(emptyPut.status, 0, emptyPut.stderr);
  assert.deepEqual(readdirSync(emptyDir), []);

  // Direct artifact (ubuntu-24.04 / main) on get -> exit 0 without touching files or network.
  const directDir = join(dir, "direct");
  mkdirSync(directDir);
  writeFileSync(join(directDir, "flows.blackbox_test.exe"), "direct-binary");
  const directGet = spawnSync("bash", [script, "get", directDir, commit], { cwd: root, encoding: "utf8" });
  assert.equal(directGet.status, 0, directGet.stderr);
  assert.equal(readFileSync(join(directDir, "flows.blackbox_test.exe"), "utf8"), "direct-binary");
});

test("mbui-artifact-handoff put under with-timeout.sh leaves original files intact when R2 stalls", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mbui-handoff-stall-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const artifactDir = join(dir, "app-test");
  mkdirSync(artifactDir, { recursive: true });
  writeFileSync(join(artifactDir, "sfapp.whitebox_test.exe"), "intact-binary-payload");
  chmodSync(join(artifactDir, "sfapp.whitebox_test.exe"), 0o755);

  const preload = join(dir, "preload-stall.mjs");
  writeFileSync(preload, `
    globalThis.fetch = async (at, init = {}) => {
      const url = new URL(at);
      if (url.hostname === "oidc.example.test") {
        return Response.json({ value: "fake-oidc-jwt" });
      }
      if (url.hostname === "app.still.fail" && url.pathname === "/releases/ci-natives" && init.method === "PUT") {
        await new Promise((_, reject) => {
          const hold = setInterval(() => {}, 60_000);
          init.signal?.addEventListener("abort", () => {
            clearInterval(hold);
            reject(init.signal.reason);
          }, { once: true });
        });
      }
      throw new Error("unexpected fetch: " + url.href);
    };
  `);
  const env = {
    ...process.env,
    NODE_OPTIONS: `--import ${preload}`,
    RUNNER_TEMP: dir,
    STILLFAIL_DIRECT_DNS: "",
    STILLFAIL_NATIVE_DIRECT_R2: "",
    STILLFAIL_NATIVE_CACHE: "",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.test/token",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-bearer",
  };
  const started = Date.now();
  const res = spawnSync("bash", [join(root, "scripts/with-timeout.sh"), "2", "bash", script, "put", "app", artifactDir, commit], {
    cwd: root,
    encoding: "utf8",
    env,
  });
  const elapsedMs = Date.now() - started;
  assert.equal(res.status, 124, `expected timeout 124, got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.ok(elapsedMs < 8_000, `expected prompt timeout, took ${elapsedMs} ms`);
  assert.deepEqual(readdirSync(artifactDir), ["sfapp.whitebox_test.exe"]);
  assert.equal(readFileSync(join(artifactDir, "sfapp.whitebox_test.exe"), "utf8"), "intact-binary-payload");
  assert.equal(existsSync(join(artifactDir, "natives.r2.json")), false);
});

test("mbui-artifact-handoff uploads multi-chunk archives concurrently in exact order and restores byte-for-byte", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mbui-handoff-parallel-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storeDir = join(dir, "r2-store");
  const statsPath = join(dir, "stats.json");
  const artifactDir = join(dir, "multi-test");
  mkdirSync(artifactDir, { recursive: true });

  // Deterministic pseudo-random incompressible 9.5 MiB payload so gzip produces >= 3 chunks of 4 MiB.
  const payload = Buffer.alloc(9_500_000);
  let x = 0x12345678;
  for (let i = 0; i < payload.length; i += 4) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    payload.writeUInt32LE(x >>> 0, i);
  }
  writeFileSync(join(artifactDir, "big.exe"), payload);
  chmodSync(join(artifactDir, "big.exe"), 0o755);

  const preload = join(dir, "preload-parallel.mjs");
  writeFileSync(preload, `
    import { randomUUID } from "node:crypto";
    import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
    import { dirname, join } from "node:path";

    const store = ${JSON.stringify(storeDir)};
    const statsPath = ${JSON.stringify(statsPath)};
    const commit = ${JSON.stringify(commit)};
    let active = 0;
    let maxActive = 0;
    let puts = 0;
    globalThis.fetch = async (at, init = {}) => {
      const url = new URL(at);
      if (url.hostname === "oidc.example.test") {
        return Response.json({ value: "fake-oidc-jwt" });
      }
      if (url.hostname === "app.still.fail" && url.pathname === "/releases/ci-natives" && init.method === "PUT") {
        const seq = puts++;
        active++;
        if (active > maxActive) maxActive = active;
        // Reverse-delay earlier chunks so out-of-order completion still verifies ordered manifest assembly.
        await new Promise((r) => setTimeout(r, seq === 0 ? 120 : 40));
        active--;
        const receipt = "1700000000-" + commit + "/" + randomUUID();
        const dest = join(store, receipt);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, Buffer.from(init.body));
        writeFileSync(statsPath, JSON.stringify({ puts, maxActive }));
        return Response.json({ receipt }, { status: 201 });
      }
      if (url.hostname === "app.still.fail" && url.pathname.startsWith("/releases/ci-natives/")) {
        const receipt = url.pathname.slice("/releases/ci-natives/".length);
        return new Response(readFileSync(join(store, receipt)), { status: 200 });
      }
      throw new Error("unexpected fetch: " + url.href);
    };
  `);
  const env = {
    ...process.env,
    NODE_OPTIONS: `--import ${preload}`,
    RUNNER_TEMP: dir,
    STILLFAIL_DIRECT_DNS: "",
    STILLFAIL_NATIVE_DIRECT_R2: "",
    STILLFAIL_NATIVE_CACHE: "",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.test/token",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-bearer",
  };
  const put = spawnSync("bash", [script, "put", "app", artifactDir, commit], { cwd: root, encoding: "utf8", env });
  assert.equal(put.status, 0, `stdout:\n${put.stdout}\nstderr:\n${put.stderr}`);
  const manifest = JSON.parse(readFileSync(join(artifactDir, "natives.r2.json"), "utf8"));
  assert.ok(manifest[0].chunks.length >= 3, `expected >= 3 chunks, got ${manifest[0].chunks.length}`);
  const stats = JSON.parse(readFileSync(statsPath, "utf8"));
  assert.ok(stats.maxActive >= 2, `expected concurrent chunk uploads, got maxActive=${stats.maxActive}`);

  const outDir = join(dir, "restored");
  const get = spawnSync("bash", [script, "get", outDir, commit], {
    cwd: root,
    encoding: "utf8",
    env: { ...env, MBUI_HANDOFF_MANIFEST: JSON.stringify(manifest) },
  });
  assert.equal(get.status, 0, `stdout:\n${get.stdout}\nstderr:\n${get.stderr}`);
  assert.equal(Buffer.compare(readFileSync(join(outDir, "big.exe")), payload), 0);
});

test("mbui-artifact-handoff --manifest-out keeps artifact dir untouched even if timeout fires during manifest publish", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mbui-handoff-manifest-out-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storeDir = join(dir, "r2-store");
  const artifactDir = join(dir, "app-test");
  mkdirSync(artifactDir, { recursive: true });
  writeFileSync(join(artifactDir, "sfapp.whitebox_test.exe"), "keep-me-intact");
  chmodSync(join(artifactDir, "sfapp.whitebox_test.exe"), 0o755);
  writeFileSync(join(artifactDir, "__whitebox_test_info.json"), '{"tests":7}\n');

  const preload = makePreload(dir, storeDir);
  const baseEnv = {
    ...process.env,
    NODE_OPTIONS: `--import ${preload}`,
    RUNNER_TEMP: dir,
    STILLFAIL_DIRECT_DNS: "",
    STILLFAIL_NATIVE_DIRECT_R2: "",
    STILLFAIL_NATIVE_CACHE: "",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.test/token",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-bearer",
  };

  // Fault injection: upload succeeds, then timeout fires while publishing manifest_out via mv.
  const slowBin = join(dir, "slow-bin");
  mkdirSync(slowBin, { recursive: true });
  const slowMv = join(slowBin, "mv");
  writeFileSync(slowMv, "#!/usr/bin/env bash\nsleep 5\nexec /bin/mv \"$@\"\n");
  chmodSync(slowMv, 0o755);
  const timedManifest = join(dir, "timed-manifest.json");
  const timed = spawnSync("bash", [join(root, "scripts/with-timeout.sh"), "2", "bash", script, "put", "app", artifactDir, commit, "--manifest-out", timedManifest], {
    cwd: root,
    encoding: "utf8",
    env: { ...baseEnv, PATH: `${slowBin}:${process.env.PATH ?? ""}` },
  });
  assert.equal(timed.status, 124, `expected 124, got ${timed.status}\nstdout:\n${timed.stdout}\nstderr:\n${timed.stderr}`);
  assert.equal(existsSync(timedManifest), false);
  assert.deepEqual(readdirSync(artifactDir).sort(), ["__whitebox_test_info.json", "sfapp.whitebox_test.exe"]);
  assert.equal(readFileSync(join(artifactDir, "sfapp.whitebox_test.exe"), "utf8"), "keep-me-intact");

  // Happy path: --manifest-out publishes manifest externally while leaving artifactDir completely unmodified.
  const okManifest = join(dir, "ok-manifest.json");
  const ok = spawnSync("bash", [script, "put", "app", artifactDir, commit, "--manifest-out", okManifest], {
    cwd: root,
    encoding: "utf8",
    env: baseEnv,
  });
  assert.equal(ok.status, 0, `stdout:\n${ok.stdout}\nstderr:\n${ok.stderr}`);
  assert.deepEqual(readdirSync(artifactDir).sort(), ["__whitebox_test_info.json", "sfapp.whitebox_test.exe"]);
  const entries = JSON.parse(readFileSync(okManifest, "utf8"));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].name, `mbui-app-${commit.slice(0, 24)}.tar.gz`);
});

test("native-handoff put isolates per-audience OIDC refreshes when direct fallback races with a 401 refresh", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mbui-handoff-audience-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storeDir = join(dir, "r2-store");
  const auditPath = join(dir, "audit.json");
  const artifactDir = join(dir, "multi-test");
  mkdirSync(artifactDir, { recursive: true });

  // 9.5 MiB incompressible payload -> >= 3 chunks of 4 MiB so chunks overlap under concurrency=4.
  const payload = Buffer.alloc(9_500_000);
  let x = 0x9e3779b9;
  for (let i = 0; i < payload.length; i += 4) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    payload.writeUInt32LE(x >>> 0, i);
  }
  writeFileSync(join(artifactDir, "big.exe"), payload);

  const preload = join(dir, "preload-audience.mjs");
  writeFileSync(preload, `
    import { randomUUID } from "node:crypto";
    import { mkdirSync, writeFileSync } from "node:fs";
    import { dirname, join } from "node:path";

    const store = ${JSON.stringify(storeDir)};
    const auditPath = ${JSON.stringify(auditPath)};
    const commit = ${JSON.stringify(commit)};
    let directPosts = 0;
    let monoidOidcCalls = 0;
    const originAuths = [];
    globalThis.fetch = async (at, init = {}) => {
      const url = new URL(at);
      if (url.hostname === "oidc.example.test") {
        const aud = url.searchParams.get("audience");
        if (aud === "https://app.monoid.build") {
          monoidOidcCalls++;
          // Second call is the 401 refresh: delay it so fallbackToOrigin() completes first.
          if (monoidOidcCalls > 1) await new Promise((r) => setTimeout(r, 300));
          return Response.json({ value: "tok-monoid-" + monoidOidcCalls });
        }
        if (aud === "https://app.still.fail") {
          return Response.json({ value: "tok-origin-1" });
        }
        throw new Error("unexpected audience: " + aud);
      }
      if (url.hostname === "app.monoid.build" && url.pathname === "/releases/ci-natives" && init.method === "POST") {
        const n = ++directPosts;
        if (n === 1) return new Response("unauthorized", { status: 401 });
        // Give chunk 0 time to enter refreshToken("direct") before chunk 1 triggers 404 fallback.
        await new Promise((r) => setTimeout(r, 50));
        return new Response("not_found", { status: 404 });
      }
      if (url.hostname === "app.still.fail" && url.pathname === "/releases/ci-natives" && init.method === "PUT") {
        const auth = init.headers?.authorization ?? "";
        originAuths.push(auth);
        writeFileSync(auditPath, JSON.stringify({ originAuths, monoidOidcCalls }));
        if (auth !== "Bearer tok-origin-1") {
          return new Response("wrong audience token: " + auth, { status: 401 });
        }
        const receipt = "1700000000-" + commit + "/" + randomUUID();
        const dest = join(store, receipt);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, Buffer.from(init.body));
        return Response.json({ receipt }, { status: 201 });
      }
      throw new Error("unexpected fetch: " + (init.method ?? "GET") + " " + url.href);
    };
  `);
  const env = {
    ...process.env,
    NODE_OPTIONS: `--import ${preload}`,
    RUNNER_TEMP: dir,
    STILLFAIL_DIRECT_DNS: "",
    STILLFAIL_NATIVE_DIRECT_R2: "1",
    STILLFAIL_NATIVE_CACHE: "",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.test/token",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-bearer",
  };
  const manifestOut = join(dir, "manifest.json");
  const put = spawnSync("bash", [script, "put", "app", artifactDir, commit, "--manifest-out", manifestOut], {
    cwd: root,
    encoding: "utf8",
    env,
  });
  assert.equal(put.status, 0, `stdout:\n${put.stdout}\nstderr:\n${put.stderr}`);
  const audit = JSON.parse(readFileSync(auditPath, "utf8"));
  assert.ok(audit.originAuths.length >= 3, `expected >= 3 origin PUTs, got ${audit.originAuths.length}`);
  assert.ok(audit.originAuths.every((a: string) => a === "Bearer tok-origin-1"), `wrong audience leaked: ${JSON.stringify(audit.originAuths)}`);
});
