import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { brotliQ11Cached, pruneBrotliCache, resolveBrotliCacheDir } from "../../shared/brotli-cache.ts";
import { brotliCompressSync, brotliDecompressSync, constants } from "node:zlib";

test("the static build packs the web app once and leaves the other sites alone", () => {
  const build = readFileSync(new URL("../build-static.ts", import.meta.url), "utf8");
  assert.deepEqual(build.match(/(?:await )?packWeb\(.*\);/g), ['await packWeb(join(root, "dist", "cloud-web"));']);
});

test("the production packer compresses the app, core and HTML preview assets", async (t) => {
  const { packWeb } = await import("../pack-web.ts");
  const dir = mkdtempSync(join(tmpdir(), "web-brotli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const core = ["assets/worker-Dh_7sT-2.js", "assets/sqlite3-DAa12a34.wasm", "assets/stillfail_iroh_wasm_bg-Bj3Ezp_1.wasm"];
  const app = ["mbui/app.js", "mbui/host.js", "mbui/host_webgpu.js", "mbui/stillfail_web.wasm", "mbui/stillfail_web.hot.wasm", "mbui/stillfail_web.cold.wasm", "mbui/core.wasm", "mbui/core.hot.wasm", "mbui/core.cold.wasm", "mbui/stillfail_web.mjs", "mbui/preview-viz.txt"];
  const sample = Array.from({ length: 128 }, (_, i) => `export const chunk${i}=${i * i};`).join("\n");
  const write = (name: string) => writeFileSync(join(dir, name), Buffer.from(name + "\n" + sample));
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
    const expectedQ10 = brotliCompressSync(plain, {
      params: { [constants.BROTLI_PARAM_QUALITY]: 10, [constants.BROTLI_PARAM_SIZE_HINT]: plain.length },
    });
    const expectedQ11 = brotliCompressSync(plain, {
      params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: plain.length },
    });
    assert.ok(br.length < plain.length);
    assert.ok(expectedQ11.length < expectedQ10.length);
    assert.deepEqual(br, expectedQ11);
    assert.deepEqual(brotliDecompressSync(br), plain);
  }
});

test("packWeb reuses Q11 bytes, repairs damaged entries and tolerates an unavailable cache", async (t) => {
  const { packWeb } = await import("../pack-web.ts");
  const dir = mkdtempSync(join(tmpdir(), "web-pack-cache-"));
  const cache = join(dir, "cache");
  const old = process.env.STILLFAIL_BROTLI_CACHE_DIR;
  t.after(() => {
    if (old === undefined) delete process.env.STILLFAIL_BROTLI_CACHE_DIR;
    else process.env.STILLFAIL_BROTLI_CACHE_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.STILLFAIL_BROTLI_CACHE_DIR = " " + cache + " ";
  assert.equal(resolveBrotliCacheDir(), cache);
  assert.equal(resolveBrotliCacheDir(dir), dir);
  const file = join(dir, "mbui", "core.wasm");
  mkdirSync(join(dir, "mbui"));
  const bytes = Buffer.from("test core".repeat(128));
  writeFileSync(file, bytes);
  const expected = brotliCompressSync(bytes, {
    params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length },
  });
  await packWeb(dir);
  const [entry] = readdirSync(cache);
  assert.match(entry!, /^[a-f0-9]{64}\.q11\.br$/);
  const path = join(cache, entry!);
  assert.deepEqual(readFileSync(path), expected);
  utimesSync(path, 1, 1);
  const inode = statSync(path).ino;
  rmSync(file + ".br");
  await packWeb(dir);
  assert.equal(statSync(path).ino, inode);
  assert.ok(statSync(path).mtimeMs > 1000);
  assert.deepEqual(readFileSync(file + ".br"), expected);
  for (const invalid of [Buffer.alloc(0), Buffer.from("broken"), brotliCompressSync(Buffer.from("other"))]) {
    writeFileSync(path, invalid);
    assert.deepEqual(await brotliQ11Cached(bytes), expected);
    assert.deepEqual(readFileSync(path), expected);
  }
  assert.deepEqual(await brotliQ11Cached(bytes, file), expected);
  pruneBrotliCache(file);
  assert.deepEqual(readFileSync(file), bytes);
});

test("pruning keeps the most recently used entries and removes temporary files", (t) => {
  const cache = mkdtempSync(join(tmpdir(), "web-br-lru-"));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  for (const [i, name] of ["z.q11.br", "a.q11.br", "b.q11.br", "c.q11.br.tmp.1.uuid", "keep"].entries()) {
    const path = join(cache, name);
    writeFileSync(path, name);
    utimesSync(path, i + 1, i + 1);
  }
  pruneBrotliCache(cache, 2);
  assert.deepEqual(readdirSync(cache).sort(), ["a.q11.br", "b.q11.br", "keep"]);
});
