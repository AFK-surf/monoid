// Unit tests for Station GET /usage:
// - `remoteRuns=0` + `remoteFrom`, deterministic ETag / `304 Not Modified`, SSE compat
// - Node 9-file async stat + `names` + `catalog().version` + `usageDbSig()` 304 pre-check (0 reader calls on hit, immediate invalidation on change)
// - Bounded `thread_sessions_thread_joined` covering index (installs on <= 64 rows, skips large legacy stores > 64 rows).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { matchAuxSig, USAGE_AUX_FILES, usageRoutes, type AuxSig, type FileSig } from "../src/api/routes/usage.ts";
import { json, type Request, type Answer } from "../src/api/request.ts";
import type { Tools } from "../src/api/admin.ts";
import { Store } from "../src/store/store.ts";
import { learn as learnCatalog } from "../src/accounts/catalog.ts";
import { wall } from "../src/ops/fibers.ts";

function req(
  pathStr: string,
  query: [string, string][],
  headers: Record<string, string> = {},
  viewerOverrides: Partial<Request["viewer"]> = {},
): Request {
  return {
    method: "GET",
    path: pathStr,
    query,
    headers,
    body: Buffer.alloc(0),
    lang: "en",
    viewer: {
      sub: "u1",
      email: "alice@example.com",
      name: "Alice",
      role: "owner",
      workspace: "ws1",
      device: "dev1",
      home: true,
      ...viewerOverrides,
    },
  };
}

test("GET /usage parses remoteRuns=0, emits deterministic ETag, pre-checks 304 with 0 reader calls, and invalidates on DB/config/names/catalog/directory edits", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "station-usage-etag-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ v: 1 }));
  fs.writeFileSync(path.join(dir, "slack-names.json"), JSON.stringify({ U1: "Alice Old" }));
  fs.writeFileSync(path.join(dir, "remote-connects.json"), JSON.stringify({ c1: { name: "Old Conn" } }));
  const store = Store.open(path.join(dir, "station.db"));
  t.after(() => store.close());

  const seenArgs: Record<string, unknown>[] = [];
  let readCalls = 0;
  let catalogPrice = 1;
  const names = new Map<string, string>([["s1", "Station 1"]]);
  const tools = {
    data: dir,
    store,
    names,
    read: async (_r: Request, op: string, args: Record<string, unknown>): Promise<Answer> => {
      assert.equal(op, "usage");
      readCalls++;
      seenArgs.push(args);
      const slackNames = JSON.parse(fs.readFileSync(path.join(dir, "slack-names.json"), "utf8"));
      const remoteConnects = JSON.parse(fs.readFileSync(path.join(dir, "remote-connects.json"), "utf8"));
      const cfg = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"));
      const tgFile = path.join(dir, "telegram-names.json");
      const tgName = fs.existsSync(tgFile) ? JSON.parse(fs.readFileSync(tgFile, "utf8"))["u:b:1"].person.name : "";
      const baseBody = {
        from: 1000,
        to: 2000,
        rows: [{ day: "2026-12-11", calls: 1, cost: catalogPrice }],
        people: { U1: slackNames.U1 },
        connectName: remoteConnects.c1?.name ?? "",
        cfgV: cfg.v,
        tgName,
        nameCount: names.size,
      };
      const body = args.remoteRuns === false ? baseBody : { ...baseBody, remoteRuns: [{ at: 1500, session: "s1" }] };
      return json(200, JSON.stringify(body));
    },
    host: { flushWorkload: async () => {} },
  } as unknown as Tools;

  const route = usageRoutes(tools, () => false).find((rt) => rt.pattern.test("/usage"))!;
  assert.ok(route);

  // 1. remoteRuns=0 passes remoteRuns: false and returns 200 with deterministic ETag.
  const r1 = await route.handle(req("/usage", [["from", "1000"], ["to", "2000"], ["tz", "0"], ["remoteRuns", "0"]]), []);
  assert.equal(r1.status, 200);
  assert.equal(readCalls, 1);
  assert.equal(seenArgs[0]!.remoteRuns, false);
  assert.ok(typeof r1.headers.etag === "string" && r1.headers.etag.startsWith('"'));
  const parsed1 = JSON.parse((r1.body as Buffer).toString("utf8"));
  assert.equal("remoteRuns" in parsed1, false);
  assert.equal(parsed1.people.U1, "Alice Old");

  // 2. Repeating with matching If-None-Match hits pre-check 304 with 0 reader calls!
  const beforePrecheck = readCalls;
  const r2 = await route.handle(
    req("/usage", [["from", "1000"], ["to", "2000"], ["tz", "0"], ["remoteRuns", "0"]], { "if-none-match": r1.headers.etag }),
    [],
  );
  assert.equal(r2.status, 304);
  assert.equal(r2.headers.etag, r1.headers.etag);
  assert.equal((r2.body as Buffer).length, 0);
  assert.equal(readCalls - beforePrecheck, 0, "304 pre-check must make 0 reader calls");

  // 3. Changing config.json invalidates pre-check (reader runs once) and updates ETag.
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ v: 2, pad: "changed" }));
  const beforeCfg = readCalls;
  const rCfg = await route.handle(
    req("/usage", [["from", "1000"], ["to", "2000"], ["tz", "0"], ["remoteRuns", "0"]], { "if-none-match": r1.headers.etag }),
    [],
  );
  assert.equal(readCalls - beforeCfg, 1, "config.json change must re-run reader");
  assert.equal(rCfg.status, 200);
  assert.notEqual(rCfg.headers.etag, r1.headers.etag);

  // 4. Changing names map invalidates pre-check.
  names.set("s2", "Station 2");
  const beforeNames = readCalls;
  const rNames = await route.handle(
    req("/usage", [["from", "1000"], ["to", "2000"], ["tz", "0"], ["remoteRuns", "0"]], { "if-none-match": rCfg.headers.etag }),
    [],
  );
  assert.equal(readCalls - beforeNames, 1, "names map change must re-run reader");
  assert.equal(rNames.status, 200);

  // 5. Same-length edit to slack-names.json invalidates pre-check and returns 200 + new name + new ETag.
  const etagBeforeSlack = rNames.headers.etag as string;
  fs.writeFileSync(path.join(dir, "slack-names.json"), JSON.stringify({ U1: "Alice New" }));
  const rSlack = await route.handle(
    req("/usage", [["from", "1000"], ["to", "2000"], ["tz", "0"], ["remoteRuns", "0"]], { "if-none-match": etagBeforeSlack }),
    [],
  );
  assert.equal(rSlack.status, 200, "slack-names.json edit must never return stale 304");
  assert.notEqual(rSlack.headers.etag, etagBeforeSlack);
  assert.equal(JSON.parse((rSlack.body as Buffer).toString("utf8")).people.U1, "Alice New");

  // 5b. The same for telegram-names.json: made, then edited to the same length (a stale 304 would show old names).
  const etagBeforeTg = rSlack.headers.etag as string;
  fs.writeFileSync(path.join(dir, "telegram-names.json"), JSON.stringify({ "u:b:1": { person: { name: "Eve" } } }));
  const rTgMade = await route.handle(
    req("/usage", [["from", "1000"], ["to", "2000"], ["tz", "0"], ["remoteRuns", "0"]], { "if-none-match": etagBeforeTg }),
    [],
  );
  assert.equal(rTgMade.status, 200, "a new telegram-names.json must never return stale 304");
  assert.notEqual(rTgMade.headers.etag, etagBeforeTg);
  fs.writeFileSync(path.join(dir, "telegram-names.json"), JSON.stringify({ "u:b:1": { person: { name: "Eva" } } }));
  const rTgEdit = await route.handle(
    req("/usage", [["from", "1000"], ["to", "2000"], ["tz", "0"], ["remoteRuns", "0"]], { "if-none-match": rTgMade.headers.etag }),
    [],
  );
  assert.equal(rTgEdit.status, 200, "a same-length telegram-names.json edit must never return stale 304");
  assert.notEqual(rTgEdit.headers.etag, rTgMade.headers.etag);

  // 6. Modifying remote-connects.json invalidates pre-check and returns 200 + new connectName + new ETag.
  const etagBeforeRemote = rTgEdit.headers.etag as string;
  fs.writeFileSync(path.join(dir, "remote-connects.json"), JSON.stringify({ c1: { name: "New Conn" } }));
  const rRemote = await route.handle(
    req("/usage", [["from", "1000"], ["to", "2000"], ["tz", "0"], ["remoteRuns", "0"]], { "if-none-match": etagBeforeRemote }),
    [],
  );
  assert.equal(rRemote.status, 200, "remote-connects.json edit must never return stale 304");
  assert.notEqual(rRemote.headers.etag, etagBeforeRemote);
  assert.equal(JSON.parse((rRemote.body as Buffer).toString("utf8")).connectName, "New Conn");

  // 7. Modifying in-memory model catalog invalidates pre-check.
  const etagBeforeCat = rRemote.headers.etag as string;
  catalogPrice = 99;
  learnCatalog({ "test-model-r4": { cost: { input: 10, output: 20 } } });
  const rCat = await route.handle(
    req("/usage", [["from", "1000"], ["to", "2000"], ["tz", "0"], ["remoteRuns", "0"]], { "if-none-match": etagBeforeCat }),
    [],
  );
  assert.equal(rCat.status, 200, "in-memory catalog change must invalidate 304 pre-check");
  assert.notEqual(rCat.headers.etag, etagBeforeCat);

  // 8. Default (remoteRuns omitted) passes remoteRuns: true and produces a distinct ETag.
  const r3 = await route.handle(
    req("/usage", [["from", "1000"], ["to", "2000"], ["tz", "0"]], { "if-none-match": rCat.headers.etag }),
    [],
  );
  assert.equal(r3.status, 200);
  assert.equal(seenArgs[seenArgs.length - 1]!.remoteRuns, true);
  assert.notEqual(r3.headers.etag, rCat.headers.etag);

  // 9. Legacy SSE request (`accept: text/event-stream`) still streams `event: usage`.
  const rSse = await route.handle(
    req("/usage", [["from", "1000"], ["to", "2000"], ["tz", "0"]], { accept: "text/event-stream" }),
    [],
  );
  assert.equal(rSse.status, 200);
  assert.equal(rSse.headers["content-type"], "text/event-stream");
  const chunks: string[] = [];
  for await (const c of rSse.body as AsyncIterable<Buffer>) chunks.push(c.toString("utf8"));
  assert.ok(chunks.join("").includes("event: usage\n"));
});

test("thread_sessions_thread_joined installs on small/new store without TEMP B-TREE and skips large legacy stores (> 64 rows)", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "station-usage-idx-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "station.db");
  const store = Store.open(dbPath);
  t.after(() => { try { store.close(); } catch {} });

  // 1. Small/new store automatically has thread_sessions_thread_joined and avoids TEMP B-TREE.
  const plan = store.db.prepare(
    "EXPLAIN QUERY PLAN SELECT ts.connect FROM thread_sessions ts WHERE ts.thread = 1 AND ts.connect != 'chat' ORDER BY ts.joined_at, ts.rowid LIMIT 1",
  ).all() as Array<{ detail?: string }>;
  const details = plan.map((r) => String(r.detail ?? "")).join(" | ");
  assert.ok(details.includes("thread_sessions_thread_joined"), `expected covering index in plan: ${details}`);
  assert.ok(!details.includes("TEMP B-TREE"), `expected no TEMP B-TREE in plan: ${details}`);

  // 2. Large legacy store (> 64 rows in thread_sessions) with index dropped must skip synchronous index build on reopen.
  const tid = store.openThread("chat", "CHAT", "legacy-1", null, null).id;
  store.db.exec("DROP INDEX IF EXISTS thread_sessions_thread_joined");
  const insTs = store.db.prepare("INSERT OR REPLACE INTO thread_sessions (thread, session, connect, joined_at) VALUES (?, ?, 'slack', ?)");
  for (let i = 1; i <= 200; i++) {
    insTs.run(tid, `s-leg-${i}`, 1_765_000_000_000 + i * 1000);
  }
  store.close();
  const reopened = Store.open(dbPath);
  t.after(() => reopened.close());
  const idx = reopened.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'thread_sessions_thread_joined'").get();
  assert.equal(idx, undefined, "large legacy store (>64 thread_sessions) must skip synchronous index creation on open");
});

test("GET /usage/workload: ETag of the window and asker but its asOf, 304 on it; a sealed window asked again with nothing written answers with no read", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "station-workload-etag-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = Store.open(path.join(dir, "station.db"));
  t.after(() => store.close());
  let reads = 0;
  let flushes = 0;
  let agent = 1000;
  let turnRunning = false;
  const tools = {
    data: dir,
    store,
    names: new Map<string, string>(),
    read: async (_r: Request, op: string, args: Record<string, unknown>): Promise<Answer> => {
      assert.equal(op, "usageWorkload");
      reads++;
      // (a turn under way counts up to asOf: the open bucket's agent time grows with it, nothing written)
      const running = turnRunning ? Math.max(0, Number(args.asOf) - Number(args.from)) : 0;
      return json(200, JSON.stringify({ from: Number(args.from), to: Number(args.to), stepMs: Number(args.stepMs), asOf: Number(args.asOf), buckets: [{ at: Number(args.from), agent: agent + running }] }));
    },
    host: { flushWorkload: async () => { flushes++; } },
  } as unknown as Tools;
  const route = usageRoutes(tools, () => false).find((r) => r.pattern.test("/usage/workload"))!;
  const Q = 900_000;
  const sealedTo = Math.floor(Date.now() / Q) * Q - 4 * Q;
  const sealed = (asOf: number, headers: Record<string, string> = {}) =>
    route.handle(req("/usage/workload", [["from", String(sealedTo - 8 * Q)], ["to", String(sealedTo)], ["stepMs", String(Q)], ["asOf", String(asOf)]], headers), []);

  const first = await sealed(sealedTo);
  assert.equal(first.status, 200);
  const tag = first.headers?.etag as string;
  assert.match(tag, /^"[0-9a-f]{32}"$/);
  assert.equal(reads, 1);
  assert.equal(flushes, 0, "a sealed window flushes nothing");

  // Asked again holding it, nothing written: 304, no read.
  const again = await sealed(sealedTo, { "if-none-match": tag });
  assert.equal(again.status, 304);
  assert.equal(again.headers?.["x-stillfail-as-of"], String(sealedTo), "a 304 says the asOf it stands for");
  assert.equal(again.headers?.etag, tag);
  assert.equal((again.body as Buffer).length, 0);
  assert.equal(reads, 1, "answered with no read");
  // Asked again not holding it: what was answered, no read.
  const plain = await sealed(sealedTo);
  assert.equal(plain.status, 200);
  assert.equal(plain.headers?.etag, tag);
  assert.equal(reads, 1);

  // Another asker: another tag.
  const other = await route.handle(req("/usage/workload", [["from", String(sealedTo - 8 * Q)], ["to", String(sealedTo)], ["stepMs", String(Q)]], {}, { role: "member" }), []);
  assert.notEqual(other.headers?.etag, tag);

  // Something written: read again; the same answer keeps its tag (304 on it), another answer another tag.
  store.db.exec("CREATE TABLE IF NOT EXISTS etag_poke (x INTEGER); INSERT INTO etag_poke VALUES (1)");
  const same = await sealed(sealedTo, { "if-none-match": tag });
  assert.equal(same.status, 304, "read again, the same: 304");
  const readsBefore = reads;
  agent = 2000;
  store.db.exec("INSERT INTO etag_poke VALUES (2)");
  const moved = await sealed(sealedTo, { "if-none-match": tag });
  assert.equal(moved.status, 200);
  assert.notEqual(moved.headers?.etag, tag);
  assert.equal(reads, readsBefore + 1);

  // A window still running: flushed first; its asOf (the read's own clock) does not change its tag.
  const now = Date.now();
  const liveTo = Math.ceil(now / Q) * Q + Q;
  const live = (asOf: number, headers: Record<string, string> = {}) =>
    route.handle(req("/usage/workload", [["from", String(liveTo - 8 * Q)], ["to", String(liveTo)], ["stepMs", String(Q)], ["asOf", String(asOf)]], headers), []);
  const l1 = await live(now - 5000);
  assert.equal(l1.status, 200);
  assert.ok(flushes >= 1, "a running window is flushed before it is read");
  const readsLive = reads;
  const l2 = await live(now - 1000, { "if-none-match": l1.headers?.etag as string });
  assert.equal(l2.status, 304, "nothing written since, what it says unmoved: 304 whatever asOf says");
  assert.equal(l2.headers?.["x-stillfail-as-of"], String(now - 1000), "a 304 says the asOf it stands for");
  assert.equal(reads, readsLive + 1, "as of later: read again, never answered from what was kept of another asOf");
  // A turn under way writes nothing until it ends, yet counts up to asOf: as of later, a new answer (200), not 304.
  turnRunning = true;
  const l3 = await live(now - 900, { "if-none-match": l1.headers?.etag as string });
  const l4 = await live(now - 400, { "if-none-match": l3.headers?.etag as string });
  assert.equal(l4.status, 200, "a turn under way: as of later is another answer");
  assert.notEqual(l4.headers?.etag, l3.headers?.etag);
});

test("GET /usage aux fileSig handles same-tick same-length edits and fails closed for freshly modified files > 256 KiB", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "station-usage-racy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const slackPath = path.join(dir, "slack-names.json");
  const catPath = path.join(dir, "model-catalog.json");
  fs.writeFileSync(slackPath, JSON.stringify({ U1: "Alice 1" }));
  const store = Store.open(path.join(dir, "station.db"));
  t.after(() => store.close());

  let readCalls = 0;
  const tools = {
    data: dir,
    store,
    names: new Map<string, string>(),
    read: async (_r: Request, op: string): Promise<Answer> => {
      assert.equal(op, "usage");
      readCalls++;
      const slack = JSON.parse(fs.readFileSync(slackPath, "utf8"));
      const catMark = fs.existsSync(catPath) ? fs.readFileSync(catPath, "utf8").slice(0, 1) : "";
      return json(200, JSON.stringify({ name: slack.U1, catMark }));
    },
    host: { flushWorkload: async () => {} },
  } as unknown as Tools;

  const mtimeMsOf = (p: string) => Number(fs.statSync(p, { bigint: true }).mtimeNs / 1_000_000n);
  const origNow = wall.now;
  let nowMs = mtimeMsOf(slackPath) + 10;
  wall.now = () => nowMs;
  t.after(() => {
    wall.now = origNow;
  });

  const route = usageRoutes(tools, () => false).find((rt) => rt.pattern.test("/usage"))!;
  const get = (headers: Record<string, string> = {}) =>
    route.handle(req("/usage", [["from", "1000"], ["to", "2000"], ["tz", "0"], ["remoteRuns", "0"]], headers), []);

  // 1. Consecutive same-tick same-length edits to a small file (<= 256 KiB) always invalidate and still 304 when unchanged.
  let prev = await get();
  assert.equal(prev.status, 200);
  for (let i = 2; i <= 5; i++) {
    fs.writeFileSync(slackPath, JSON.stringify({ U1: `Alice ${i}` }));
    nowMs = mtimeMsOf(slackPath) + 10;
    const next = await get({ "if-none-match": prev.headers.etag as string });
    assert.equal(next.status, 200, `same-length edit ${i} must never return stale 304`);
    assert.notEqual(next.headers.etag, prev.headers.etag);
    assert.equal(JSON.parse((next.body as Buffer).toString("utf8")).name, `Alice ${i}`);
    prev = next;
  }
  const beforeUnchanged = readCalls;
  const hit = await get({ "if-none-match": prev.headers.etag as string });
  assert.equal(hit.status, 304);
  assert.equal(readCalls, beforeUnchanged, "unchanged fresh file must still hit 304 via h: hash sig");

  // 2. Large file (> 256 KiB): fails closed ("?") while within the 50ms racy window, then caches via m: once aged.
  const largeSize = 256 * 1024 + 1;
  fs.writeFileSync(catPath, Buffer.alloc(largeSize, 0x61));
  nowMs = mtimeMsOf(catPath) + 10;
  const l1 = await get({ "if-none-match": prev.headers.etag as string });
  assert.equal(l1.status, 200);
  assert.equal(JSON.parse((l1.body as Buffer).toString("utf8")).catMark, "a");
  // Same-tick same-length overwrite while fresh must still re-read and return 200.
  fs.writeFileSync(catPath, Buffer.alloc(largeSize, 0x62));
  nowMs = mtimeMsOf(catPath) + 10;
  const beforeFreshEdit = readCalls;
  const lFreshEdit = await get({ "if-none-match": l1.headers.etag as string });
  assert.equal(lFreshEdit.status, 200, "same-tick same-length edit of > 256 KiB file must never return stale 304");
  assert.equal(JSON.parse((lFreshEdit.body as Buffer).toString("utf8")).catMark, "b");
  assert.equal(readCalls, beforeFreshEdit + 1);
  // Unchanged while fresh: HTTP 304 is still valid, but pre-check must NOT hit etagCache (still calls reader).
  const beforeFreshSame = readCalls;
  const lFreshSame = await get({ "if-none-match": lFreshEdit.headers.etag as string });
  assert.equal(lFreshSame.status, 304);
  assert.equal(readCalls, beforeFreshSame + 1, "freshly written file > 256 KiB must not be cached while inside racy window");

  // Advance the station wall clock past the 50ms racy window without sleeping.
  // First read after aging still misses etagCache (nothing was cached while fresh), then populates it with m:.
  nowMs = mtimeMsOf(catPath) + 100;
  const beforeAged1 = readCalls;
  const lAged1 = await get({ "if-none-match": lFreshSame.headers.etag as string });
  assert.equal(lAged1.status, 304);
  assert.equal(readCalls, beforeAged1 + 1, "aged read after fresh window must re-read once to populate m: cache");
  const beforeAgedHit = readCalls;
  const lAged2 = await get({ "if-none-match": lAged1.headers.etag as string });
  assert.equal(lAged2.status, 304, "aged file > 256 KiB must hit 304 via m: metadata sig");
  assert.equal(readCalls, beforeAgedHit, "aged 304 pre-check must make 0 reader calls");

  fs.writeFileSync(catPath, Buffer.alloc(largeSize, 0x63));
  nowMs = mtimeMsOf(catPath) + 10;
  const lReplaced = await get({ "if-none-match": lAged2.headers.etag as string });
  assert.equal(lReplaced.status, 200, "same-length overwrite of > 256 KiB file must never return stale 304");
  assert.equal(JSON.parse((lReplaced.body as Buffer).toString("utf8")).catMark, "c");
  assert.notEqual(lReplaced.headers.etag, lAged2.headers.etag);
});

for (const endpoint of [
  { name: "GET /usage", path: "/usage", op: "usage", query: [["from", "1000"], ["to", "2000"], ["tz", "0"], ["remoteRuns", "0"]] as [string, string][] },
  { name: "GET /usage/recap", path: "/usage/recap", op: "usageRecap", query: [["year", "2026"], ["tz", "0"]] as [string, string][] },
]) {
  test(`${endpoint.name} promotes fresh aux signatures to aged without losing 304, missing edits, racing DB/cache, or caching symlinks`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "station-usage-promote-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const cfgPath = path.join(dir, "config.json");
    const slackPath = path.join(dir, "slack-names.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ v: 1 }));
    fs.writeFileSync(slackPath, JSON.stringify({ U1: "Alice 1" }));
    const store = Store.open(path.join(dir, "station.db"));
    t.after(() => store.close());

    const statOf = (p: string) => fs.statSync(p, { bigint: true });
    const origNow = wall.now;
    let nowMs = Number(statOf(slackPath).mtimeNs / 1_000_000n) + 10;
    wall.now = () => nowMs;
    t.after(() => {
      wall.now = origNow;
    });

    const origDbSig = store.usageDbSig.bind(store);
    let dbSigHook: (() => string | null) | null = null;
    store.usageDbSig = () => (dbSigHook ? dbSigHook() : origDbSig());
    t.after(() => {
      store.usageDbSig = origDbSig;
    });

    let readCalls = 0;
    let overrideName: string | null = null;
    let onRead: ((callIdx: number) => Promise<void> | void) | null = null;
    const tools = {
      data: dir,
      store,
      names: new Map<string, string>(),
      read: async (_r: Request, op: string): Promise<Answer> => {
        assert.equal(op, endpoint.op);
        const callIdx = ++readCalls;
        const slack = JSON.parse(fs.readFileSync(slackPath, "utf8"));
        const name = overrideName ?? slack.U1;
        await onRead?.(callIdx);
        return json(200, JSON.stringify({ op, name }));
      },
      host: { flushWorkload: async () => {} },
    } as unknown as Tools;

    const route = usageRoutes(tools, () => false).find((rt) => rt.pattern.test(endpoint.path))!;
    const get = (headers: Record<string, string> = {}) =>
      route.handle(req(endpoint.path, endpoint.query, headers), []);

    // 1. Case B (fresh -> aged across requests, unchanged): r1 caches while fresh, r2 ages past 50ms and still hits 304 with 0 reader calls.
    const u1 = await get();
    assert.equal(u1.status, 200);
    nowMs = Number(statOf(slackPath).ctimeNs / 1_000_000n) + 100;
    const beforeU2 = readCalls;
    const u2 = await get({ "if-none-match": u1.headers.etag as string });
    assert.equal(u2.status, 304);
    assert.equal(readCalls, beforeU2, `${endpoint.name} fresh->aged transition must make 0 reader calls when bytes match`);
    const u3 = await get({ "if-none-match": u2.headers.etag as string });
    assert.equal(u3.status, 304);
    assert.equal(readCalls, beforeU2, `${endpoint.name} steady aged hit after promotion must make 0 reader calls`);

    // 2. Case B with equal-length edit before aging (no retry loop): must return 200 with new bytes and new ETag.
    fs.writeFileSync(slackPath, JSON.stringify({ U1: "Alice 2" }));
    const s2a = statOf(slackPath);
    nowMs = Number(s2a.ctimeNs / 1_000_000n) + 10;
    const base = await get();
    assert.equal(base.status, 200);
    assert.equal(JSON.parse((base.body as Buffer).toString("utf8")).name, "Alice 2");
    fs.writeFileSync(slackPath, JSON.stringify({ U1: "Alice 3" }));
    const s2b = statOf(slackPath);
    nowMs = Number((s2a.ctimeNs > s2b.ctimeNs ? s2a.ctimeNs : s2b.ctimeNs) / 1_000_000n) + 100;
    const beforeMiss = readCalls;
    const res = await get({ "if-none-match": base.headers.etag as string });
    assert.equal(res.status, 200, "equal-length edit before aging must never return stale 304");
    assert.notEqual(res.headers.etag, base.headers.etag);
    assert.equal(readCalls, beforeMiss + 1);
    assert.equal(JSON.parse((res.body as Buffer).toString("utf8")).name, "Alice 3");

    // 3. Case A (fresh -> aged inside the first request, unchanged): must still populate cache so the next 304 makes 0 reader calls.
    fs.writeFileSync(slackPath, JSON.stringify({ U1: "Alice 4" }));
    nowMs = Number(statOf(slackPath).ctimeNs / 1_000_000n) + 45;
    onRead = () => {
      nowMs += 100;
    };
    const uStraddle = await get();
    onRead = null;
    assert.equal(uStraddle.status, 200);
    assert.equal(JSON.parse((uStraddle.body as Buffer).toString("utf8")).name, "Alice 4");
    const beforeStraddleHit = readCalls;
    const uStraddleHit = await get({ "if-none-match": uStraddle.headers.etag as string });
    assert.equal(uStraddleHit.status, 304);
    assert.equal(readCalls, beforeStraddleHit, `${endpoint.name} fresh->aged straddle inside r1 must still cache for 0-reader 304`);

    // 4. Case A with edit inside the first request: must not poison cache with stale response.
    fs.writeFileSync(slackPath, JSON.stringify({ U1: "Alice 5" }));
    const s5 = statOf(slackPath);
    nowMs = Number(s5.ctimeNs / 1_000_000n) + 45;
    onRead = () => {
      fs.writeFileSync(slackPath, JSON.stringify({ U1: "Alice 6" }));
      const s6 = statOf(slackPath);
      nowMs = Number((s5.ctimeNs > s6.ctimeNs ? s5.ctimeNs : s6.ctimeNs) / 1_000_000n) + 100;
    };
    const uStraddleEdit = await get();
    onRead = null;
    assert.equal(uStraddleEdit.status, 200);
    assert.equal(JSON.parse((uStraddleEdit.body as Buffer).toString("utf8")).name, "Alice 5");
    const uAfterStraddleEdit = await get({ "if-none-match": uStraddleEdit.headers.etag as string });
    assert.equal(uAfterStraddleEdit.status, 200, "edit during fresh->aged straddle must never return stale 304");
    assert.equal(JSON.parse((uAfterStraddleEdit.body as Buffer).toString("utf8")).name, "Alice 6");

    // 5. P1-1a: DB changes during promotion re-check in pre-check must NOT return stale 304; must fall through to read() and return 200.
    fs.writeFileSync(slackPath, JSON.stringify({ U1: "Alice 7" }));
    nowMs = Number(statOf(slackPath).ctimeNs / 1_000_000n) + 10;
    const uPromoBase = await get();
    assert.equal(uPromoBase.status, 200);
    nowMs = Number(statOf(slackPath).ctimeNs / 1_000_000n) + 100;
    let dbChecks = 0;
    dbSigHook = () => {
      dbChecks++;
      if (dbChecks === 2) {
        fs.writeFileSync(slackPath, JSON.stringify({ U1: "Alice 8" }));
        return "999:999";
      }
      return origDbSig();
    };
    const beforeDbRace = readCalls;
    const uDbRace = await get({ "if-none-match": uPromoBase.headers.etag as string });
    dbSigHook = null;
    assert.equal(uDbRace.status, 200, "DB change during promotion re-check must fall through to read() and return 200");
    assert.equal(readCalls, beforeDbRace + 1);
    assert.equal(JSON.parse((uDbRace.body as Buffer).toString("utf8")).name, "Alice 8");

    // 6. P1-1b: An older in-flight read finishing after a newer read populated etagCache must NOT overwrite the newer entry
    // even when DB and aux file signatures stayed identical.
    fs.writeFileSync(slackPath, JSON.stringify({ U1: "Alice 9" }));
    nowMs = Number(statOf(slackPath).ctimeNs / 1_000_000n) + 100;
    let nestedAnswer: Answer | null = null;
    let inSlowRead = true;
    onRead = async (callIdx) => {
      if (inSlowRead) {
        inSlowRead = false;
        overrideName = "Alice B";
        nestedAnswer = await get();
        overrideName = null;
      } else {
        assert.ok(callIdx > 0);
      }
    };
    const uOld = await get();
    onRead = null;
    assert.equal(uOld.status, 200);
    assert.equal(JSON.parse((uOld.body as Buffer).toString("utf8")).name, "Alice 9");
    assert.ok(nestedAnswer !== null && (nestedAnswer as Answer).status === 200);
    const newerEtag = (nestedAnswer as Answer).headers.etag as string;
    assert.notEqual(uOld.headers.etag, newerEtag);
    const beforeNewerHit = readCalls;
    const uNewerHit = await get({ "if-none-match": newerEtag });
    assert.equal(uNewerHit.status, 304, "newer cache entry must not be overwritten by older request");
    assert.equal(readCalls, beforeNewerHit);

    // 7. P1-2: Symlink aux file fails closed (never cached) both when fresh and when aged.
    const realSlack = path.join(dir, "real-slack-names.json");
    fs.writeFileSync(realSlack, JSON.stringify({ U1: "Alice S" }));
    fs.rmSync(slackPath);
    fs.symlinkSync(realSlack, slackPath);
    nowMs = Number(statOf(realSlack).ctimeNs / 1_000_000n) + 10;
    const sFresh1 = await get();
    assert.equal(sFresh1.status, 200);
    const beforeSymFresh = readCalls;
    const sFresh2 = await get({ "if-none-match": sFresh1.headers.etag as string });
    assert.equal(sFresh2.status, 304);
    assert.equal(readCalls, beforeSymFresh + 1, "fresh symlink must bypass pre-check cache");
    nowMs = Number(statOf(realSlack).ctimeNs / 1_000_000n) + 100;
    const beforeSymAged = readCalls;
    const sAged = await get({ "if-none-match": sFresh1.headers.etag as string });
    assert.equal(sAged.status, 304);
    assert.equal(readCalls, beforeSymAged + 1, "aged symlink must bypass pre-check cache");
    const beforeSymAged2 = readCalls;
    const sAged2 = await get({ "if-none-match": sAged.headers.etag as string });
    assert.equal(sAged2.status, 304);
    assert.equal(readCalls, beforeSymAged2 + 1, "aged symlink must not populate pre-check cache");
  });
}

test("matchAuxSig rejects identical metadata with mismatched hash and promotes matching hash to aged", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "station-usage-match-aux-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const slackIdx = USAGE_AUX_FILES.findIndex((parts) => parts.length === 1 && parts[0] === "slack-names.json");
  assert.ok(slackIdx >= 0);
  const slackPath = path.join(dir, "slack-names.json");
  const bytes = Buffer.from(JSON.stringify({ U1: "Alice Real" }));
  fs.writeFileSync(slackPath, bytes);
  const s = fs.lstatSync(slackPath, { bigint: true });
  const meta = `${s.ino}:${s.mtimeNs}:${s.ctimeNs}:${s.size}`;
  const realHash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  const wrongHash = realHash === "0000000000000000" ? "1111111111111111" : "0000000000000000";

  const makeAux = (slot: FileSig): AuxSig => ({
    base: "0\x00\x000",
    files: USAGE_AUX_FILES.map((_, i) => (i === slackIdx ? slot : { kind: "missing" })),
  });
  const agedNext = makeAux({ kind: "aged", meta });

  // Same exact meta string (ino:mtimeNs:ctimeNs:size), mismatched cached content hash: must refuse promotion.
  const rejected = await matchAuxSig(
    dir,
    makeAux({ kind: "fresh", meta, ino: s.ino, size: s.size, hash: wrongHash }),
    agedNext,
  );
  assert.equal(rejected, null, "identical metadata with different content hash must return null");

  // Same exact meta string, matching cached content hash: must promote slot to aged.
  const promoted = await matchAuxSig(
    dir,
    makeAux({ kind: "fresh", meta, ino: s.ino, size: s.size, hash: realHash }),
    agedNext,
  );
  assert.ok(promoted !== null, "identical metadata with matching content hash must promote to aged");
  assert.deepEqual(promoted.files[slackIdx], { kind: "aged", meta });
});
