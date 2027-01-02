import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { brotliCompressSync, constants } from "node:zlib";

test("the static job must use the checked-in split mode", async () => {
  const { betaSplit } = await import("../web/build-assets.ts");
  const mode = readFileSync(new URL("../web/src/core/wasm-split-beta", import.meta.url), "utf8");
  assert.match(mode, /^(on|off)\n$/);
  assert.equal(betaSplit(mode.trim()), mode === "on\n");
  for (const bad of ["", "true", mode, mode === "on\n" ? "off" : "on"]) assert.throws(() => betaSplit(bad), /wasm-split-beta/);
});

test("the Web job hands off only the four split files and static verifies all six hashes before installing", async t => {
  const { installSplit, packSplit } = await import("../web/split-artifact.ts");
  const dir = mkdtempSync(join(tmpdir(), "web-split-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bundle = join(dir, "bundle"), profile = join(dir, "profile"), stage = join(dir, "stage");
  const originals = ["core.wasm", "stillfail_web.wasm"];
  const parts = ["core.cold.wasm", "core.hot.wasm", "stillfail_web.cold.wasm", "stillfail_web.hot.wasm"];
  mkdirSync(bundle);
  mkdirSync(profile);
  for (const name of originals) writeFileSync(join(bundle, name), name);
  for (const name of [...parts, "core.prof", "keep.txt", "instrumented.wasm"]) writeFileSync(join(profile, name), name);
  const files = Object.fromEntries([...originals, ...parts].map(name => [name, {
    bytes: name.length, sha256: createHash("sha256").update(name).digest("hex"),
  }]));
  const replay = Object.fromEntries(["login", "migrate", "list", "list-slow", "chat"].map(name => [name, { held: true }]));
  const report = (data: unknown) => writeFileSync(join(profile, "profile.json"), JSON.stringify(data));
  report({ files, replay: { ...replay, chat: {} } });
  assert.throws(() => packSplit(bundle, profile, stage), /Incomplete/);
  for (const name of [...originals, ...parts]) {
    for (const mismatch of [{ bytes: 0 }, { sha256: "another build" }]) {
      report({ files: { ...files, [name]: { ...files[name], ...mismatch } }, replay });
      assert.throws(() => packSplit(bundle, profile, stage), /differs/);
    }
  }
  report({ files, replay });
  const hashes = packSplit(bundle, profile, stage);
  assert.deepEqual(readdirSync(stage).sort(), parts);
  assert.deepEqual(readdirSync(bundle).sort(), originals);
  assert.deepEqual(JSON.parse(hashes), Object.fromEntries([...originals, ...parts].map(name => [name, createHash("sha256").update(name).digest("hex")])));
  assert.throws(() => installSplit(bundle, stage, undefined), /differ/);
  for (const name of [...originals, ...parts]) {
    const file = join(parts.includes(name) ? stage : bundle, name);
    writeFileSync(file, "another build");
    assert.throws(() => installSplit(bundle, stage, hashes), /differ/);
    writeFileSync(file, name);
    assert.deepEqual(readdirSync(bundle).sort(), originals);
  }
  const extra = join(stage, "profile.json");
  writeFileSync(extra, "{}");
  assert.throws(() => installSplit(bundle, stage, hashes), /differ/);
  rmSync(extra);
  rmSync(join(stage, "core.hot.wasm"));
  assert.throws(() => installSplit(bundle, stage, hashes), /differ/);
  writeFileSync(join(stage, "core.hot.wasm"), "core.hot.wasm");
  installSplit(bundle, stage, hashes);
  assert.deepEqual(readdirSync(bundle).sort(), [...originals, ...parts].sort());
  assert.throws(() => installSplit(bundle, stage, hashes), /already contains/);
});

for (const beta of [false, true]) test(`the deployed app verifies ${beta ? "six" : "two"} Wasm files and their Brotli copies`, async t => {
  const { appPackage, buildJson, checkWebWasm } = await import("../web/build-assets.ts");
  const mode = beta ? "beta" : "off";
  const dir = mkdtempSync(join(tmpdir(), "web-release-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const app = join(dir, "mbui");
  const revision = "b".repeat(40);
  const check = () => checkWebWasm(dir, beta, revision);
  const manifest = () => writeFileSync(join(dir, "build.json"), buildJson("0.1.42", revision, appPackage(app), mode));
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
    writeFileSync(join(dir, "build.json"), buildJson("0.1.42", revision, stale, mode));
    assert.throws(check, /mismatched/);
    manifest();
    rmSync(join(app, name));
    assert.throws(check, /both parts|differs/);
    writeFileSync(join(app, name), name);
  }
  manifest();
  check();
  if (beta) {
    assert.throws(() => checkWebWasm(dir, undefined), /split mode/);
    const hot = Buffer.alloc(8_000_001);
    writeFileSync(join(app, "core.hot.wasm"), hot);
    writeFileSync(join(app, "core.hot.wasm.br"), brotliCompressSync(hot, { params: { [constants.BROTLI_PARAM_QUALITY]: 0 } }));
    manifest();
    assert.throws(check, /core.hot.wasm.*8000000/);
  } else {
    checkWebWasm(dir, undefined);
    writeFileSync(join(app, "core.cold.wasm.br"), "stale");
    assert.throws(check, /Unexpected core.cold/);
    for (const part of ["hot", "cold"]) writeFileSync(join(app, `core.${part}.wasm`), part);
    manifest();
    assert.throws(check, /Unexpected Wasm hashes/);
  }
});

test("each Wasm budget accepts its limit and rejects missing, invalid and oversized measurements", async () => {
  const { checkWebBudget, checkWebRawBudget, formatWebBudget } = await import("../web/build-assets.ts");
  const raw = {
    "core.wasm": 25_165_824, "core.hot.wasm": 8_000_000, "core.cold.wasm": 25_165_824,
    "stillfail_web.wasm": 25_165_824, "stillfail_web.hot.wasm": 11_700_000, "stillfail_web.cold.wasm": 25_165_824,
  };
  const invalid = [undefined, NaN, -1, Infinity, "1"];
  checkWebRawBudget(raw);
  checkWebBudget(raw, 0);
  checkWebBudget(raw, 4_900_000);
  for (const [name, limit] of Object.entries(raw)) {
    const missing: Record<string, number> = { ...raw };
    delete missing[name];
    assert.throws(() => checkWebRawBudget(missing), new RegExp(name));
    assert.throws(() => checkWebBudget(missing, 4_900_000), new RegExp(name));
    for (const size of [...invalid, 0, limit + 1]) {
      assert.throws(() => checkWebRawBudget({ ...raw, [name]: size as number }), new RegExp(name));
      assert.throws(() => checkWebBudget({ ...raw, [name]: size as number }, 4_900_000), new RegExp(name));
    }
  }
  for (const total of [...invalid, 4_900_001]) {
    assert.throws(() => checkWebBudget(raw, total as number), /Brotli.*4900000/);
  }
  const tight = formatWebBudget({ ...raw, "stillfail_web.hot.wasm": 11_698_300, "core.hot.wasm": 7_900_000 }, 4_870_613);
  assert.equal(tight.lines.length, 7);
  assert.match(tight.lines.join("\n"), /stillfail_web\.hot\.wasm 11698300 \/ 11700000 bytes \(headroom \+1700\)/);
  assert.match(tight.lines.join("\n"), /core\.hot\.wasm 7900000 \/ 8000000 bytes \(headroom \+100000\)/);
  assert.match(tight.lines.join("\n"), /hot\.br11 4870613 \/ 4900000 bytes \(headroom \+29387\)/);
  assert.deepEqual(tight.warnings.map(w => w.split(" ")[0]), ["stillfail_web.hot.wasm", "hot.br11"]);
  const roomy = formatWebBudget({ ...raw, "stillfail_web.hot.wasm": 11_600_000, "core.hot.wasm": 7_900_000 }, 4_800_000);
  assert.deepEqual(roomy.warnings, []);
});

test("packSplit fails fast on oversized raw hot Wasm before staging outputs", async t => {
  const { packSplit } = await import("../web/split-artifact.ts");
  const dir = mkdtempSync(join(tmpdir(), "web-split-budget-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bundle = join(dir, "bundle"), profile = join(dir, "profile"), stage = join(dir, "stage");
  const originals = ["core.wasm", "stillfail_web.wasm"];
  const parts = ["core.cold.wasm", "core.hot.wasm", "stillfail_web.cold.wasm", "stillfail_web.hot.wasm"];
  mkdirSync(bundle);
  mkdirSync(profile);
  const files: Record<string, { bytes: number; sha256: string }> = {};
  for (const name of [...originals, ...parts]) {
    const data = name === "stillfail_web.hot.wasm" ? Buffer.alloc(11_700_001) : Buffer.from(name);
    writeFileSync(join(originals.includes(name) ? bundle : profile, name), data);
    files[name] = { bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") };
  }
  const replay = Object.fromEntries(["login", "migrate", "list", "list-slow", "chat"].map(name => [name, { held: true }]));
  writeFileSync(join(profile, "profile.json"), JSON.stringify({ files, replay }));
  let reported: string[] = [];
  assert.throws(() => packSplit(bundle, profile, stage, r => { reported = r.lines; }), /stillfail_web\.hot\.wasm.*11700000/);
  assert.equal(reported.length, 6);
  assert.match(reported.join("\n"), /stillfail_web\.hot\.wasm 11700001 \/ 11700000 bytes \(headroom -1\)/);
  assert.equal(readdirSync(dir).includes("stage"), false);
});

test("split-test accepts one or two complete pairs only outside the release job", async t => {
  const { appPackage, buildJson, checkWebWasm } = await import("../web/build-assets.ts");
  const dir = mkdtempSync(join(tmpdir(), "web-split-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const app = join(dir, "mbui");
  mkdirSync(app);
  const put = (name: string) => {
    writeFileSync(join(app, name), name);
    writeFileSync(join(app, name + ".br"), brotliCompressSync(name));
  };
  put("core.wasm");
  put("stillfail_web.wasm");
  for (const stem of ["core", "stillfail_web"]) {
    put(stem + ".hot.wasm");
    assert.throws(() => appPackage(app), /both parts/);
    put(stem + ".cold.wasm");
    writeFileSync(join(dir, "build.json"), buildJson("0.1.42", null, appPackage(app), "local"));
    checkWebWasm(dir, undefined);
    for (const beta of [false, true]) assert.throws(() => checkWebWasm(dir, beta), /split mode/);
    const br = join(app, stem + ".cold.wasm.br");
    writeFileSync(br, brotliCompressSync("wrong"));
    assert.throws(() => checkWebWasm(dir, undefined), /Mismatched/);
    put(stem + ".cold.wasm");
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
