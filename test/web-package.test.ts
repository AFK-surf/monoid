import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { brotliCompressSync } from "node:zlib";

test("the static job must use the checked-in split mode", async () => {
  const { betaSplit } = await import("../web/build-assets.ts");
  const mode = readFileSync(new URL("../web/src/core/wasm-split-beta", import.meta.url), "utf8");
  assert.match(mode, /^(on|off)\n$/);
  assert.equal(betaSplit(mode.trim()), mode === "on\n");
  for (const bad of ["", "true", mode, mode === "on\n" ? "off" : "on"]) assert.throws(() => betaSplit(bad), /wasm-split-beta/);
});

for (const beta of [false, true]) test(`the deployed app verifies ${beta ? "six" : "two"} Wasm files and their Brotli copies`, async t => {
  const { appPackage, buildJson, checkWebWasm } = await import("../web/build-assets.ts");
  const dir = mkdtempSync(join(tmpdir(), "web-release-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const app = join(dir, "mbui");
  const revision = "b".repeat(40);
  const check = () => checkWebWasm(dir, beta, revision);
  const manifest = () => writeFileSync(join(dir, "build.json"), buildJson("0.1.42", revision, appPackage(app), beta));
  mkdirSync(app);
  for (const file of ["pdf-worker.wasm", "sqlite3.wasm", "core-words-en.txt"]) writeFileSync(join(app, file), file);
  const names = ["core", "stillfail_web"].flatMap(stem => (beta ? ["", ".hot", ".cold"] : [""]).map(part => stem + part + ".wasm"));
  for (const name of names) {
    writeFileSync(join(app, name), name);
    writeFileSync(join(app, name + ".br"), brotliCompressSync(name));
  }
  manifest();
  check();
  assert.throws(() => checkWebWasm(dir, !beta, revision), /split mode/);
  assert.throws(() => checkWebWasm(dir, beta, "c".repeat(40)), /revision/);
  for (const name of names) {
    const br = join(app, name + ".br");
    writeFileSync(br, brotliCompressSync("wrong"));
    assert.throws(check, /Mismatched/);
    rmSync(br);
    assert.throws(check, /ENOENT/);
    writeFileSync(br, brotliCompressSync(name));
    const stale = appPackage(app)!;
    stale.wasmHashes[name] = "0".repeat(64);
    writeFileSync(join(dir, "build.json"), buildJson("0.1.42", revision, stale, beta));
    assert.throws(check, /mismatched/);
    manifest();
    rmSync(join(app, name));
    assert.throws(check, /both parts|differs/);
    writeFileSync(join(app, name), name);
  }
  manifest();
  check();
  if (!beta) {
    writeFileSync(join(app, "core.cold.wasm.br"), "stale");
    assert.throws(check, /Unexpected core.cold/);
    for (const part of ["hot", "cold"]) writeFileSync(join(app, `core.${part}.wasm`), part);
    manifest();
    assert.throws(check, /Unexpected Wasm hashes/);
  }
});

test("the app version covers each file name and body, independent of directory order and Brotli copies", async (t) => {
  const { appPackage } = await import("../web/build-assets.ts");
  const root = mkdtempSync(join(tmpdir(), "web-version-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = ["app.js", "host.js", "stillfail_web.wasm", "stillfail_web.mjs", "pion_host_bridge.mjs", "assets/math.gz"];
  const dir = join(root, "mbui");
  assert.equal(appPackage(dir)?.version, undefined);
  mkdirSync(join(dir, "assets"), { recursive: true });
  assert.equal(appPackage(dir)?.version, undefined);
  for (const file of files) writeFileSync(join(dir, file), file);
  const version = appPackage(dir)?.version;
  assert.ok(version);
  for (const file of files) {
    writeFileSync(join(dir, file), file + "!");
    assert.notEqual(appPackage(dir)?.version, version, file);
    writeFileSync(join(dir, file), file);
  }
  renameSync(join(dir, "assets/math.gz"), join(dir, "assets/other.gz"));
  assert.notEqual(appPackage(dir)?.version, version);
  rmSync(dir, { recursive: true });
  mkdirSync(join(dir, "assets"), { recursive: true });
  for (const file of files.reverse()) writeFileSync(join(dir, file), file);
  writeFileSync(join(dir, "app.js.br"), "compressed");
  assert.equal(appPackage(dir)?.version, version);
});

test("the import map gives each app module the package version and escapes its path", async (t) => {
  const { appPackage } = await import("../web/build-assets.ts");
  const dir = mkdtempSync(join(tmpdir(), "web-imports-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "app.js"), "script");
  assert.deepEqual(appPackage(dir)?.imports, {});
  for (const file of ["entry.mjs", "assets/a b.mjs", "assets/x#1.mjs", "entry.mjs.br", "app.wasm"]) writeFileSync(join(dir, file), file);
  const app = appPackage(dir)!;
  assert.deepEqual(app.imports, {
    "/mbui/assets/a%20b.mjs": "/mbui/assets/a%20b.mjs?b=" + app.version,
    "/mbui/assets/x%231.mjs": "/mbui/assets/x%231.mjs?b=" + app.version,
    "/mbui/entry.mjs": "/mbui/entry.mjs?b=" + app.version,
  });
  writeFileSync(join(dir, "app.wasm"), "new");
  const next = appPackage(dir)!;
  assert.notEqual(next.version, app.version);
  assert.equal(next.imports["/mbui/entry.mjs"], "/mbui/entry.mjs?b=" + next.version);
});

test("the cloud build runs the static packer after Vite writes the web app", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(pkg.scripts["build:cloud"], /--mode cloud\b.*&& node cloud\/build-static\.ts$/);
});

test("the package records the exact uncompressed size of each boot Wasm", async (t) => {
  const { appPackage } = await import("../web/build-assets.ts");
  const dir = mkdtempSync(join(tmpdir(), "web-wasm-sizes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "assets"));
  for (const [name, size] of [
    ["stillfail_web.wasm", 513], ["core.wasm", 1216], ["core.wasm.br", 127],
    ["app.js", 51], ["assets/core.wasm", 800], ["other.wasm", 42],
  ] as const) writeFileSync(join(dir, name), Buffer.alloc(size));
  writeFileSync(join(dir, "core-words-zh-TW.txt"), "words");
  writeFileSync(join(dir, "core-words-zh-TW.txt.br"), "packed");
  assert.deepEqual(appPackage(dir)?.coreWordHashes, {
    "core-words-zh-TW.txt": createHash("sha256").update("words").digest("hex"),
  });
  assert.deepEqual(appPackage(dir)?.wasmSizes, { "stillfail_web.wasm": 513, "core.wasm": 1216 });
});

for (const stem of ["core", "stillfail_web"]) test(`a split ${stem} requires both parts and the fallback, each with its own digest and size`, async t => {
  const { appPackage } = await import("../web/build-assets.ts");
  const dir = mkdtempSync(join(tmpdir(), "web-split-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of [stem + ".cold.wasm", stem + ".hot.wasm"]) {
    writeFileSync(join(dir, name), name);
    assert.throws(() => appPackage(dir), /both parts and the original/);
  }
  writeFileSync(join(dir, stem + ".wasm"), stem + ".wasm");
  const app = appPackage(dir)!;
  for (const name of [stem + ".wasm", stem + ".hot.wasm", stem + ".cold.wasm"]) {
    assert.equal(app.wasmHashes[name], createHash("sha256").update(name).digest("hex"));
    assert.equal(app.wasmSizes[name], name.length);
  }
  writeFileSync(join(dir, stem + ".cold.wasm"), "next");
  assert.notEqual(appPackage(dir)?.version, app.version);
  writeFileSync(join(dir, stem + ".hot.wasm"), "");
  assert.throws(() => appPackage(dir), /both parts and the original/);
});

test("buildJson emits appVersion alongside version, build, revision and wasmHashes when app is present", async () => {
  const { buildJson } = await import("../web/build-assets.ts");
  const withApp = JSON.parse(buildJson("0.1.42", "a".repeat(40), {
    version: "0123456789abcdef0123456789abcdef",
    wasmHashes: { "core.wasm": "f".repeat(64) },
  }));
  assert.deepEqual(withApp, {
    version: "0.1.42",
    build: 42,
    revision: "a".repeat(40),
    appVersion: "0123456789abcdef0123456789abcdef",
    wasmHashes: { "core.wasm": "f".repeat(64) },
  });

  const withoutApp = JSON.parse(buildJson("0.1.42", "a".repeat(40), undefined));
  assert.deepEqual(withoutApp, {
    version: "0.1.42",
    build: 42,
    revision: "a".repeat(40),
  });
  assert.equal("appVersion" in withoutApp, false);
});
