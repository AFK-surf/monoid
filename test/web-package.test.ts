import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { brotliDecompressSync } from "node:zlib";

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

test("the production packer compresses only the first frame and core files", async (t) => {
  const { packWeb } = await import("../web/build-assets.ts");
  const dir = mkdtempSync(join(tmpdir(), "web-brotli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const core = ["assets/worker-Dh_7sT-2.js", "assets/sqlite3-DAa12a34.wasm", "assets/stillfail_iroh_wasm_bg-Bj3Ezp_1.wasm"];
  const app = ["mbui/app.js", "mbui/host.js", "mbui/stillfail_web.wasm"];
  const write = (name: string) => writeFileSync(join(dir, name), Buffer.from(name + "\0".repeat(4096)));
  mkdirSync(join(dir, "assets"));
  core.forEach(write);
  write("assets/worker.js");
  write("assets/main-Dh_7sT-2.js");
  await packWeb(dir); // A dry run has no app.
  mkdirSync(join(dir, "mbui"));
  app.forEach(write);
  write("mbui/pdf-worker.wasm");
  await packWeb(dir);
  const files = [...core, ...app];
  const copies = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".br"));
  assert.deepEqual(copies.map((name) => name.replaceAll("\\", "/")).sort(), files.map((file) => file + ".br").sort());
  for (const file of files) {
    const plain = readFileSync(join(dir, file));
    const br = readFileSync(join(dir, file + ".br"));
    assert.ok(br.length < plain.length);
    assert.deepEqual(brotliDecompressSync(br), plain);
  }
});
