// End-to-end tests for `scripts/web-deltas.ts` with `--local-store`:
// verifies sequential releases (v1 -> v2 -> v3), KEPT_BELOW size gate, write-once idempotency,
// bases.json maintenance, and cross-compatibility with `web/public/sw.js` SFDELTA1 applier.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { zstdDecompressSync } from "node:zlib";
import { apply, parseHeader } from "../scripts/delta.ts";
import { createLocalStore, parseArgs, runWebDeltas, updateBaseList, type DeltaStore } from "../scripts/web-deltas.ts";

const SCRIPT = fileURLToPath(new URL("../scripts/web-deltas.ts", import.meta.url));
const SW = readFileSync(new URL("../web/public/sw.js", import.meta.url), "utf8");
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

function makePseudoWasm(seed: number, size = 96 * 1024): Buffer {
  const buf = Buffer.alloc(size);
  let state = 0x55aa33cc;
  for (let i = 0; i < size; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    buf[i] = (state >>> 24) & 0xff;
  }
  for (let off = 512; off < size - 64; off += 16384) {
    for (let j = 0; j < 24; j++) {
      buf[off + j] = (buf[off + j]! ^ ((seed * 29 + j * 7) & 0xff)) & 0xff;
    }
  }
  return buf;
}

test("web-deltas.ts generates bases, SFDELTA1 patches across v1 -> v2 -> v3, is write-once idempotent, and round-trips with sw.js", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "sf-web-deltas-e2e-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const storeDir = join(root, "store");
  const appDir = join(root, "app");
  mkdirSync(appDir, { recursive: true });

  const appV1 = makePseudoWasm(1);
  const appV2 = makePseudoWasm(2);
  const appV3 = makePseudoWasm(3);
  const coreV1 = makePseudoWasm(11);
  const coreV2 = makePseudoWasm(12);
  const coreV3 = makePseudoWasm(13);

  const runCli = (extra: string[] = []) => {
    const res = spawnSync(process.execPath, [SCRIPT, appDir, "--local-store", storeDir, ...extra], {
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    return res.stdout;
  };

  // v1: seeds bases.json and bases/*.wasm.zst (no deltas yet)
  writeFileSync(join(appDir, "stillfail_web.wasm"), appV1);
  writeFileSync(join(appDir, "core.wasm"), coreV1);
  runCli();

  const hApp1 = sha256(appV1).slice(0, 16);
  const hApp2 = sha256(appV2).slice(0, 16);
  const hApp3 = sha256(appV3).slice(0, 16);
  const hCore1 = sha256(coreV1).slice(0, 16);
  const hCore2 = sha256(coreV2).slice(0, 16);
  const hCore3 = sha256(coreV3).slice(0, 16);

  assert.deepEqual(JSON.parse(readFileSync(join(storeDir, "web-deltas/bases.json"), "utf8")), {
    stillfail_web: [hApp1],
    core: [hCore1],
  });
  assert.deepEqual(zstdDecompressSync(readFileSync(join(storeDir, `web-deltas/bases/stillfail_web-${hApp1}.wasm.zst`))), appV1);

  // v2: produces v1 -> v2 deltas
  writeFileSync(join(appDir, "stillfail_web.wasm"), appV2);
  writeFileSync(join(appDir, "core.wasm"), coreV2);
  runCli();
  assert.equal(existsSync(join(storeDir, `web-deltas/stillfail_web-${hApp1}-to-${hApp2}.delta`)), true);
  assert.equal(existsSync(join(storeDir, `web-deltas/core-${hCore1}-to-${hCore2}.delta`)), true);

  // v3: produces v2 -> v3 AND v1 -> v3 deltas
  writeFileSync(join(appDir, "stillfail_web.wasm"), appV3);
  writeFileSync(join(appDir, "core.wasm"), coreV3);
  runCli();
  const v1ToV3Key = `web-deltas/stillfail_web-${hApp1}-to-${hApp3}.delta`;
  assert.equal(existsSync(join(storeDir, v1ToV3Key)), true);
  assert.equal(existsSync(join(storeDir, `web-deltas/stillfail_web-${hApp2}-to-${hApp3}.delta`)), true);
  assert.deepEqual(JSON.parse(readFileSync(join(storeDir, "web-deltas/bases.json"), "utf8")), {
    stillfail_web: [hApp3, hApp2, hApp1],
    core: [hCore3, hCore2, hCore1],
  });

  // Write-once idempotency: re-running v3 must not overwrite existing deltas or bases
  const putKeys: string[] = [];
  const baseStore = createLocalStore(storeDir);
  const spyStore: DeltaStore = {
    has: (k) => baseStore.has(k),
    get: (k) => baseStore.get(k),
    put: async (k, body, type) => {
      putKeys.push(k);
      await baseStore.put(k, body, type);
    },
  };
  const rerun = await runWebDeltas({ appDir, store: spyStore });
  assert.deepEqual(rerun.uploaded, []);
  assert.deepEqual(rerun.uploadedBases, []);
  assert.equal(rerun.skippedExisting.length, 4);
  assert.deepEqual(putKeys, ["web-deltas/bases.json"]);

  // Cross-compatibility: feed the script's v1 -> v3 delta directly into web/public/sw.js
  const deltaBytes = new Uint8Array(readFileSync(join(storeDir, v1ToV3Key)));
  const handlers = new Map<string, (e: unknown) => void>();
  const cacheMap = new Map<string, Response>([
    [`https://app.example/mbui/stillfail_web.wasm?b=v1&h=${sha256(appV1)}`, new Response(new Uint8Array(appV1), { status: 200, headers: { "content-type": "application/wasm" } })],
  ]);
  const swSelf = {
    addEventListener: (name: string, fn: (e: unknown) => void) => handlers.set(name, fn),
    clients: { claim: async () => undefined, matchAll: async () => [], get: async () => undefined },
    skipWaiting: () => undefined,
    location: { origin: "https://app.example" },
  };
  vm.runInNewContext(SW, {
    self: swSelf,
    caches: {
      open: async () => ({
        match: async (k: string | Request) => cacheMap.get(typeof k === "string" ? k : k.url)?.clone(),
        put: async (k: string | Request, r: Response) => { cacheMap.set(typeof k === "string" ? k : k.url, r); },
        keys: async () => Array.from(cacheMap.keys(), (url) => ({ url })),
        delete: async (k: string | { url: string }) => cacheMap.delete(typeof k === "string" ? k : k.url),
      }),
    },
    fetch: async (input: string | Request) => {
      const url = new URL(typeof input === "string" ? input : input.url);
      assert.equal(url.pathname, `/${v1ToV3Key.replace(/^/, "releases/")}`);
      const res = new Response(deltaBytes, { status: 200, headers: { "content-type": "application/octet-stream" } });
      Object.defineProperty(res, "type", { value: "basic" });
      Object.defineProperty(res, "redirected", { value: false });
      return res;
    },
    URL,
    Request,
    Response,
    ReadableStream,
    DecompressionStream,
    TextDecoder,
    AbortController,
    MessageChannel,
    crypto: globalThis.crypto,
    setTimeout,
    clearTimeout,
  });
  let responded: Promise<Response> | undefined;
  const waited: Promise<unknown>[] = [];
  handlers.get("fetch")!({
    request: new Request(`https://app.example/mbui/stillfail_web.wasm?b=v3&h=${sha256(appV3)}`),
    respondWith: (p: Promise<Response>) => { responded = p; },
    waitUntil: (p: Promise<unknown>) => { waited.push(p); },
  });
  assert.ok(responded !== undefined);
  const swRes = await (responded as Promise<Response>);
  await Promise.all(waited);
  assert.deepEqual(Buffer.from(await swRes.arrayBuffer()), appV3);
});

test("web-deltas.ts enforces KEPT_BELOW (0.8) gate and skips uncompressible random deltas", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "sf-web-deltas-gate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const storeDir = join(root, "store");
  const appDir = join(root, "app");
  mkdirSync(appDir, { recursive: true });
  const store = createLocalStore(storeDir);

  writeFileSync(join(appDir, "stillfail_web.wasm"), randomBytes(32 * 1024));
  writeFileSync(join(appDir, "core.wasm"), randomBytes(32 * 1024));
  await runWebDeltas({ appDir, store, log: () => {}, warn: () => {} });

  // Second release is completely unrelated random bytes: delta >= 80% of br-10, so no delta is uploaded.
  writeFileSync(join(appDir, "stillfail_web.wasm"), randomBytes(32 * 1024));
  writeFileSync(join(appDir, "core.wasm"), randomBytes(32 * 1024));
  const res = await runWebDeltas({ appDir, store, log: () => {}, warn: () => {} });
  assert.deepEqual(res.uploaded, []);
  assert.equal(res.skippedTooLarge.length, 2);
});

test("web-deltas.ts never overwrites corrupt/unreadable bases.json, uploads bases before interleaved deltas, and pins stable from web.json", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "sf-web-deltas-safety-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const storeDir = join(root, "store");
  const appDir = join(root, "app");
  mkdirSync(appDir, { recursive: true });
  const local = createLocalStore(storeDir);

  const appV1 = makePseudoWasm(101);
  const appV2 = makePseudoWasm(102);
  const appV3 = makePseudoWasm(103);
  const coreV1 = makePseudoWasm(201);
  const coreV2 = makePseudoWasm(202);
  const coreV3 = makePseudoWasm(203);

  // 1) Corrupt/incomplete bases.json (`{}` missing arrays) must never be overwritten, while current bases still upload
  await local.put("web-deltas/bases.json", "{}", "application/json");
  writeFileSync(join(appDir, "stillfail_web.wasm"), appV1);
  writeFileSync(join(appDir, "core.wasm"), coreV1);
  const corruptRes = await runWebDeltas({ appDir, store: local, log: () => {}, warn: () => {} });
  assert.equal(corruptRes.basesUpdated, false);
  assert.equal(corruptRes.uploadedBases.length, 2);
  assert.equal((await local.get("web-deltas/bases.json"))!.toString("utf8"), "{}");

  // 2) Valid flow with stable pinned in web.json, --bases 2, verify base-first + interleaved delta order + stable retention
  const hApp1 = sha256(appV1).slice(0, 16);
  const hCore1 = sha256(coreV1).slice(0, 16);
  await local.put("web-deltas/bases.json", JSON.stringify({ stillfail_web: [hApp1], core: [hCore1] }), "application/json");
  await local.put("web.json", JSON.stringify({ version: "0.1.1", wasmHashes: { "stillfail_web.wasm": sha256(appV1), "core.wasm": sha256(coreV1) } }), "application/json");

  writeFileSync(join(appDir, "stillfail_web.wasm"), appV2);
  writeFileSync(join(appDir, "core.wasm"), coreV2);
  await runWebDeltas({ appDir, store: local, bases: 2, log: () => {}, warn: () => {} });

  // Publish v3 with --bases 2 and jobs: 1: record put order to verify current bases + bases.json come before strictly interleaved historical deltas
  const putOrder: string[] = [];
  const spyStore: DeltaStore = {
    has: (k) => local.has(k),
    get: (k) => local.get(k),
    put: async (k, body, type) => {
      putOrder.push(k);
      await local.put(k, body, type);
    },
  };
  writeFileSync(join(appDir, "stillfail_web.wasm"), appV3);
  writeFileSync(join(appDir, "core.wasm"), coreV3);
  const v3Res = await runWebDeltas({ appDir, store: spyStore, bases: 2, jobs: 1, log: () => {}, warn: () => {} });
  assert.equal(v3Res.basesUpdated, true);
  // First two puts: current base snapshots; third put: bases.json; then interleaved deltas (stillfail_web[0], core[0], stillfail_web[1], core[1])
  assert.ok(putOrder[0]!.startsWith("web-deltas/bases/stillfail_web-"));
  assert.ok(putOrder[1]!.startsWith("web-deltas/bases/core-"));
  assert.equal(putOrder[2], "web-deltas/bases.json");
  assert.ok(putOrder[3]!.startsWith("web-deltas/stillfail_web-"));
  assert.ok(putOrder[4]!.startsWith("web-deltas/core-"));
  assert.ok(putOrder[5]!.startsWith("web-deltas/stillfail_web-"));
  assert.ok(putOrder[6]!.startsWith("web-deltas/core-"));
  // Stable v1 hash pinned at the tail of bases.json despite --bases 2
  assert.deepEqual(v3Res.bases.stillfail_web, [sha256(appV3).slice(0, 16), hApp1]);
  assert.deepEqual(v3Res.bases.core, [sha256(coreV3).slice(0, 16), hCore1]);

  // Default concurrency: first two puts are both base snapshots, third is bases.json, and last four are the four deltas
  const parallelPutOrder: string[] = [];
  const parallelSpyStore: DeltaStore = {
    has: (k) => local.has(k),
    get: (k) => local.get(k),
    put: async (k, body, type) => {
      parallelPutOrder.push(k);
      await local.put(k, body, type);
    },
  };
  const appV3b = makePseudoWasm(109);
  const coreV3b = makePseudoWasm(209);
  writeFileSync(join(appDir, "stillfail_web.wasm"), appV3b);
  writeFileSync(join(appDir, "core.wasm"), coreV3b);
  const v3bRes = await runWebDeltas({ appDir, store: parallelSpyStore, bases: 2, log: () => {}, warn: () => {} });
  assert.equal(v3bRes.basesUpdated, true);
  assert.equal(parallelPutOrder.length, 7);
  assert.equal(parallelPutOrder.slice(0, 2).every((k) => k.startsWith("web-deltas/bases/")), true);
  assert.equal(parallelPutOrder[2], "web-deltas/bases.json");
  assert.equal(parallelPutOrder.slice(3).every((k) => k.endsWith(".delta")), true);
  assert.equal(parallelPutOrder.slice(3).filter((k) => k.startsWith("web-deltas/stillfail_web-")).length, 2);
  assert.equal(parallelPutOrder.slice(3).filter((k) => k.startsWith("web-deltas/core-")).length, 2);
  assert.deepEqual(v3bRes.bases.stillfail_web, [sha256(appV3b).slice(0, 16), hApp1]);
  assert.deepEqual(v3bRes.bases.core, [sha256(coreV3b).slice(0, 16), hCore1]);

  // 3) updateBaseList appends pinStable without overwriting current when under maxBases
  assert.deepEqual(updateBaseList([], "bbbbbbbbbbbbbbbb", 10, "aaaaaaaaaaaaaaaa"), ["bbbbbbbbbbbbbbbb", "aaaaaaaaaaaaaaaa"]);
  assert.deepEqual(updateBaseList(["cccccccccccccccc"], "bbbbbbbbbbbbbbbb", 2, "aaaaaaaaaaaaaaaa"), ["bbbbbbbbbbbbbbbb", "aaaaaaaaaaaaaaaa"]);
  assert.equal(parseArgs([appDir, "--no-manifest-write"]).writeManifest, false);

  // 4) writeManifest: false (--no-manifest-write) uploads base + deltas without overwriting bases.json, and caps priorBases at maxBases
  const appV4 = makePseudoWasm(104);
  const coreV4 = makePseudoWasm(204);
  const beforeManifest = (await local.get("web-deltas/bases.json"))!.toString("utf8");
  writeFileSync(join(appDir, "stillfail_web.wasm"), appV4);
  writeFileSync(join(appDir, "core.wasm"), coreV4);
  const noManifestRes = await runWebDeltas({
    appDir,
    store: local,
    bases: 2,
    writeManifest: false,
    log: () => {},
    warn: () => {},
  });
  assert.equal(noManifestRes.basesUpdated, false);
  assert.equal(noManifestRes.uploadedBases.length, 2);
  assert.equal(noManifestRes.uploaded.length, 4, "each target capped at maxBases=2 prior bases");
  assert.equal((await local.get("web-deltas/bases.json"))!.toString("utf8"), beforeManifest);

  // 5) Consecutive standalone stable releases A -> B: A is in store bases/ but absent from bases.json, and web.json
  // already points to B. Passing --extra-base stillfail_web:<A> with writeManifest: false generates A -> B and keeps bases.json intact.
  const stableA = makePseudoWasm(301);
  const stableB = makePseudoWasm(302);
  const hStableA = sha256(stableA).slice(0, 16);
  const hStableB = sha256(stableB).slice(0, 16);
  const parsedExtra = parseArgs([appDir, "--no-manifest-write", "--extra-base", `stillfail_web:${hStableA}`]);
  assert.deepEqual(parsedExtra.extraBases, { stillfail_web: [hStableA] });
  assert.throws(() => parseArgs([appDir, "--extra-base", "other:0123456789abcdef"]), /Invalid --extra-base/);
  writeFileSync(join(appDir, "stillfail_web.wasm"), stableA);
  writeFileSync(join(appDir, "core.wasm"), coreV4);
  await runWebDeltas({ appDir, store: local, writeManifest: false, log: () => {}, warn: () => {} });
  // Simulate web.json already overwritten to B before B's deltas-web runs
  await local.put("web.json", JSON.stringify({ version: "0.1.2", wasmHashes: { "stillfail_web.wasm": sha256(stableB) } }), "application/json");
  writeFileSync(join(appDir, "stillfail_web.wasm"), stableB);
  const stableRes = await runWebDeltas({
    appDir,
    store: local,
    bases: 2,
    writeManifest: false,
    extraBases: { stillfail_web: [hStableA] },
    log: () => {},
    warn: () => {},
  });
  const aToBKey = `web-deltas/stillfail_web-${hStableA}-to-${hStableB}.delta`;
  assert.ok(stableRes.uploaded.includes(aToBKey), `expected ${aToBKey} in uploaded`);
  assert.equal(existsSync(join(storeDir, aToBKey)), true);
  assert.equal(stableRes.basesUpdated, false);
  assert.equal((await local.get("web-deltas/bases.json"))!.toString("utf8"), beforeManifest);
});

test("web-deltas.ts parses --jobs, runs concurrent workers (>1 in flight) with byte-exact SFDELTA1 output, and warns once on deadline", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "sf-web-deltas-parallel-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const storeDir = join(root, "store");
  const appDir = join(root, "app");
  mkdirSync(appDir, { recursive: true });

  // 1) parseArgs --jobs validation
  assert.equal(parseArgs([appDir, "--jobs", "3"]).jobs, 3);
  assert.equal(parseArgs([appDir, "--jobs=2"]).jobs, 2);
  assert.ok(Number.isInteger(parseArgs([appDir]).jobs) && parseArgs([appDir]).jobs >= 1);
  for (const bad of [["--jobs", "0"], ["--jobs", "-1"], ["--jobs=1.5"], ["--jobs=abc"], ["--jobs"]]) {
    assert.throws(() => parseArgs([appDir, ...bad]), /Invalid --jobs/);
  }

  // 2) Seed 2 historical bases for each target, then run v3 with jobs: 4 and observe >1 concurrent base fetches
  const local = createLocalStore(storeDir);
  const appVersions = [makePseudoWasm(401), makePseudoWasm(402), makePseudoWasm(403)];
  const coreVersions = [makePseudoWasm(501), makePseudoWasm(502), makePseudoWasm(503)];
  for (let i = 0; i < 2; i++) {
    writeFileSync(join(appDir, "stillfail_web.wasm"), appVersions[i]!);
    writeFileSync(join(appDir, "core.wasm"), coreVersions[i]!);
    await runWebDeltas({ appDir, store: local, bases: 4, jobs: 1, log: () => {}, warn: () => {} });
  }

  let inFlight = 0;
  let maxInFlight = 0;
  const pendingGets: (() => void)[] = [];
  let flushScheduled = false;
  const flushGets = () => {
    flushScheduled = false;
    while (pendingGets.length > 0) pendingGets.shift()!();
  };
  const concurrentStore: DeltaStore = {
    has: (k) => local.has(k),
    get: async (k) => {
      if (!k.startsWith("web-deltas/bases/")) return local.get(k);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise<void>((resolve) => {
        pendingGets.push(resolve);
        if (pendingGets.length >= 2) {
          flushGets();
        } else if (!flushScheduled) {
          flushScheduled = true;
          setImmediate(flushGets);
        }
      });
      try {
        return await local.get(k);
      } finally {
        inFlight--;
      }
    },
    put: (k, body, type) => local.put(k, body, type),
  };

  writeFileSync(join(appDir, "stillfail_web.wasm"), appVersions[2]!);
  writeFileSync(join(appDir, "core.wasm"), coreVersions[2]!);
  const parRes = await runWebDeltas({ appDir, store: concurrentStore, bases: 4, jobs: 4, log: () => {}, warn: () => {} });
  assert.equal(parRes.uploaded.length, 4);
  assert.ok(maxInFlight > 1, `expected >1 concurrent workers in flight, got ${maxInFlight}`);

  // Verify every generated SFDELTA1 delta reconstructs the exact v3 bytes via apply()
  for (const deltaKey of parRes.uploaded) {
    const m = /^web-deltas\/(stillfail_web|core)-([0-9a-f]{16})-to-([0-9a-f]{16})\.delta$/.exec(deltaKey);
    assert.ok(m, `unexpected delta key: ${deltaKey}`);
    const baseName = m[1] as "stillfail_web" | "core";
    const from16 = m[2]!;
    const packedBase = (await local.get(`web-deltas/bases/${baseName}-${from16}.wasm.zst`))!;
    const oldBuf = zstdDecompressSync(packedBase);
    const deltaBuf = (await local.get(deltaKey))!;
    const h = parseHeader(deltaBuf);
    const chunks: Buffer[] = [];
    apply(h, oldBuf, deltaBuf, (chunk) => chunks.push(Buffer.from(chunk)));
    const expected = baseName === "stillfail_web" ? appVersions[2]! : coreVersions[2]!;
    assert.deepEqual(Buffer.concat(chunks), expected, `round-trip mismatch for ${deltaKey}`);
  }

  // 3) Deadline expiry under jobs: 4 skips remaining deltas cleanly and warns exactly once
  const appV4 = makePseudoWasm(404);
  const coreV4 = makePseudoWasm(504);
  writeFileSync(join(appDir, "stillfail_web.wasm"), appV4);
  writeFileSync(join(appDir, "core.wasm"), coreV4);
  let clock = 0;
  const warnings: string[] = [];
  const deadlineStore: DeltaStore = {
    has: (k) => local.has(k),
    get: async (k) => {
      if (k.startsWith("web-deltas/bases/")) clock = 200;
      return local.get(k);
    },
    put: (k, body, type) => local.put(k, body, type),
  };
  const dlRes = await runWebDeltas({
    appDir,
    store: deadlineStore,
    bases: 4,
    jobs: 4,
    deadlineMs: 100,
    nowMs: () => clock,
    log: () => {},
    warn: (line) => warnings.push(line),
  });
  assert.ok(dlRes.uploaded.length < 6, `expected deadline to skip remaining deltas, uploaded ${dlRes.uploaded.length}`);
  const deadlineWarnings = warnings.filter((w) => w.includes("deadline reached"));
  assert.equal(deadlineWarnings.length, 1, `expected exactly one deadline warning, got ${deadlineWarnings.length}`);
});

test("split web releases use only the matching file, even after a release without parts", async t => {
  const appDir = mkdtempSync(join(tmpdir(), "web-parts-"));
  t.after(() => rmSync(appDir, { recursive: true, force: true }));
  const store = createLocalStore(join(appDir, "store"));
  const names = ["stillfail_web.hot", "core.hot", "stillfail_web", "core", "stillfail_web.cold", "core.cold"] as const;
  for (const file of ["pdf-worker.wasm", "sqlite3.wasm", "core-words-en.txt", "core.warm.wasm"]) {
    writeFileSync(join(appDir, file), "unrelated");
  }
  const versions = names.map((name, i) => {
    const bytes = makePseudoWasm(i, 32 * 1024), next = makePseudoWasm(i + 10, 32 * 1024);
    return { name, file: name + ".wasm", bytes, next, from: sha256(bytes).slice(0, 16), to: sha256(next).slice(0, 16) };
  });
  const warnings: string[] = [];
  const opts = { appDir, store, jobs: 1, bases: 2, log: () => {}, warn: (s: string) => warnings.push(s) };
  const manifest = "web-deltas/bases.json";
  const legacy = JSON.stringify({ stillfail_web: [], core: [] });
  await store.put(manifest, legacy, "application/json");
  for (const { file, bytes } of versions) writeFileSync(join(appDir, file), bytes);
  const first = await runWebDeltas({ ...opts, writeManifest: false });
  assert.equal(first.uploadedBases.length, 6);

  // Stable has already deployed. Its previous hashes are not in the beta history.
  for (const { file, next } of versions) writeFileSync(join(appDir, file), next);
  const args = parseArgs([appDir, "--no-manifest-write", ...versions.flatMap(v => ["--extra-base", `${v.name}:${v.from}`])]);
  const second = await runWebDeltas({ ...opts, extraBases: args.extraBases, writeManifest: args.writeManifest });
  assert.equal((await store.get(manifest))!.toString(), legacy);
  const keys = versions.map(v => `web-deltas/${v.name}-${v.from}-to-${v.to}.delta`);
  assert.deepEqual(second.uploaded, keys);
  for (const [i, key] of keys.entries()) {
    const { bytes, next, file } = versions[i]!;
    const delta = (await store.get(key))!;
    const header = parseHeader(delta);
    assert.deepEqual(header.files, [file]);
    const chunks: Buffer[] = [];
    apply(header, bytes, delta, chunk => chunks.push(Buffer.from(chunk)));
    assert.deepEqual(Buffer.concat(chunks), next, file);
  }

  // All six files share the 180 seconds. With only two attempts, both hot files get one.
  let now = 0;
  const tried: string[] = [];
  const timed: DeltaStore = { ...store, async has(key) {
    if (key.endsWith(".delta")) { tried.push(key); now += 90_000; }
    return store.has(key);
  } };
  await runWebDeltas({ ...opts, store: timed, extraBases: args.extraBases, writeManifest: false, nowMs: () => now });
  assert.deepEqual(tried, keys.slice(0, 2));
  assert.deepEqual(warnings.splice(0), ["deadline reached; skipping remaining web deltas"]);

  // Beta keeps stable's bases. Stop shipping the parts, then bring them back.
  const wasmHashes = Object.fromEntries(versions.map(v => [v.file, sha256(v.bytes)]));
  await store.put("web.json", JSON.stringify({ wasmHashes }), "application/json");
  const pinned = await runWebDeltas(opts);
  for (const { name, file, from, to } of versions) {
    assert.deepEqual(pinned.bases[name], [to, from]);
    if (name.includes(".")) rmSync(join(appDir, file));
  }
  const whole = await runWebDeltas(opts);
  assert.deepEqual(whole.bases, pinned.bases);
  for (const [i, v] of versions.entries()) writeFileSync(join(appDir, v.file), makePseudoWasm(i + 20, 32 * 1024));
  writeFileSync(join(appDir, "core.cold.wasm.br"), "small");
  let busy = 0, peak = 0;
  const bounded: DeltaStore = { ...store, async has(key) {
    if (!key.startsWith("web-deltas/bases/")) return store.has(key);
    peak = Math.max(peak, ++busy);
    const present = await store.has(key);
    busy--;
    return present;
  } };
  const resumed = await runWebDeltas({ ...opts, store: bounded, jobs: 2 });
  assert.equal(peak, 2);
  assert.equal(resumed.uploaded.length, 10);
  assert.equal(resumed.skippedTooLarge.length, 2);
  for (const key of resumed.skippedTooLarge) assert.ok(key.startsWith("web-deltas/core.cold-"));
  for (const { name, from } of versions) assert.equal(resumed.bases[name]?.[1], from);
  assert.deepEqual(warnings, []);

  const broken = JSON.stringify({ ...resumed.bases, "core.hot": ["invalid"] });
  await store.put(manifest, broken, "application/json");
  assert.equal((await runWebDeltas(opts)).basesUpdated, false);
  assert.equal((await store.get(manifest))!.toString(), broken);
  for (const name of ["coreXhot", "core/hot", "core.hot.cold", "stillfail_web.warm"]) {
    assert.throws(() => parseArgs([appDir, `--extra-base=${name}:0123456789abcdef`]), /Invalid --extra-base/);
  }
});

test("web deltas reuse cached Q11 but prefer the deployed .br file", async (t) => {
  const appDir = mkdtempSync(join(tmpdir(), "web-delta-cache-"));
  const old = process.env.STILLFAIL_BROTLI_CACHE_DIR;
  t.after(() => {
    if (old === undefined) delete process.env.STILLFAIL_BROTLI_CACHE_DIR;
    else process.env.STILLFAIL_BROTLI_CACHE_DIR = old;
    rmSync(appDir, { recursive: true, force: true });
  });
  const cache = join(appDir, "cache");
  process.env.STILLFAIL_BROTLI_CACHE_DIR = cache;
  const bytes = makePseudoWasm(7);
  for (const file of ["stillfail_web.wasm", "core.wasm"]) writeFileSync(join(appDir, file), bytes);
  const opts = { appDir, store: createLocalStore(join(appDir, "store")), jobs: 1 };
  await runWebDeltas(opts);
  const path = join(cache, sha256(bytes) + ".q11.br");
  const inode = statSync(path).ino;
  utimesSync(path, 1, 1);
  await runWebDeltas(opts);
  assert.equal(statSync(path).ino, inode);
  assert.ok(statSync(path).mtimeMs > 1000);
  for (const file of ["stillfail_web.wasm", "core.wasm"]) writeFileSync(join(appDir, file + ".br"), readFileSync(path));
  utimesSync(path, 1, 1);
  await runWebDeltas(opts);
  assert.equal(statSync(path).mtimeMs, 1000);
});
