import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { CHATS_MAX_BYTES, CommaReadCache, USAGE_MAX_BYTES, usageHead } from "../src/comma/read-cache.ts";

const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function makeDb(opts?: { chatsMaxBytes?: number; usageMaxBytes?: number }) {
  const data = mkdtempSync(join(tmpdir(), "comma-read-cache-guards-"));
  dirs.push(data);
  const db = new DatabaseSync(join(data, "stillfail.db"));
  after(() => db.close());
  db.exec(`
    CREATE TABLE chats (id INTEGER PRIMARY KEY, title TEXT NOT NULL);
    CREATE TABLE usage_scope_totals (scope TEXT PRIMARY KEY, calls INTEGER NOT NULL, tokens INTEGER NOT NULL);
    CREATE TABLE usage_span (id INTEGER PRIMARY KEY, first_at INTEGER NOT NULL);
    CREATE TABLE usage_15m_meta (id INTEGER PRIMARY KEY, since INTEGER NOT NULL);
    CREATE TABLE usage (session TEXT NOT NULL, at INTEGER NOT NULL, rollup_counted INTEGER NOT NULL DEFAULT 1);
    CREATE INDEX usage_session ON usage(session, at);
    CREATE TABLE usage_15m (quarter INTEGER NOT NULL, session TEXT NOT NULL);
    CREATE INDEX usage_15m_quarter ON usage_15m(quarter, session);
    INSERT INTO chats VALUES (1, 'Init');
    INSERT INTO usage_span VALUES (1, 0);
    INSERT INTO usage_15m_meta VALUES (1, 0);
  `);
  const recordUsage = (at: number) => {
    const quarter = Math.floor(at / 900_000);
    db.prepare("INSERT INTO usage (session, at, rollup_counted) VALUES ('s1', ?, 1)").run(at);
    db.prepare("INSERT INTO usage_15m (quarter, session) VALUES (?, 's1')").run(quarter);
    db.prepare(
      "INSERT INTO usage_scope_totals (scope, calls, tokens) VALUES ('', 1, 10) ON CONFLICT(scope) DO UPDATE SET calls = calls + 1, tokens = tokens + 10",
    ).run();
  };
  const touchChat = (title: string) => {
    db.prepare("UPDATE chats SET title = ? WHERE id = 1").run(title);
  };
  return { data, db, recordUsage, touchChat, cache: new CommaReadCache(db, data, opts) };
}

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((r) => { open = r; });
  return { promise, open };
}

const ws = { workspace: "home", home: true };

test("in-flight usage coalescing does not rewrite a wider `to` onto an invalidated read", async () => {
  const { recordUsage, cache } = makeDb();
  const DAY = 86_400_000;
  const from = 20 * DAY;
  recordUsage(from + 500);

  const g = gate();
  let enteredA!: () => void;
  const inA = new Promise<void>((r) => { enteredA = r; });
  let fillACalls = 0;
  let fillBCalls = 0;

  // Peer A asks up to from+1000 (> maxAt=from+500).
  const reqA = cache.answer("outflowUsage", { from, to: from + 1000, tz: 0, ws, lang: "en" }, "en", async () => {
    fillACalls++;
    enteredA();
    await g.promise;
    return `${usageHead(from, from + 1000, 0)},"calls":[500]}`;
  });
  await inA;

  // Peer B joins the same in-flight read with a wider end (from+2000 > maxAt=from+500).
  const reqB = cache.answer("outflowUsage", { from, to: from + 2000, tz: 0, ws, lang: "en" }, "en", async () => {
    fillBCalls++;
    return `${usageHead(from, from + 2000, 0)},"calls":[500,1500]}`;
  });
  // Let Peer B pass #aux() and attach to #usageInFlight before mutating usage.
  for (let i = 0; i < 4; i++) await new Promise<void>((r) => setImmediate(r));

  // New usage lands at from+1500 while Peer A is in flight, invalidating stands.
  recordUsage(from + 1500);
  g.open();

  const [ansA, ansB] = await Promise.all([reqA, reqB]);
  assert.equal(ansA, `${usageHead(from, from + 1000, 0)},"calls":[500]}`);
  assert.equal(ansB, `${usageHead(from, from + 2000, 0)},"calls":[500,1500]}`);
  assert.equal(fillACalls, 1);
  assert.equal(fillBCalls, 1);
});

test("stale slow flights in chats and usage do not evict a newer flight's fresh cache entry", async () => {
  const { touchChat, recordUsage, cache } = makeDb();

  // 1. Chats: slow flight at stamp S1 completes after fast flight at stamp S2 cached v2.
  const gChat = gate();
  let inChat1!: () => void;
  const chat1Entered = new Promise<void>((r) => { inChat1 = r; });
  let chatFills = 0;
  const chatsArgs = { since: 0, limit: 100, lang: "en", ws, pages: "https://p" };

  const slowChat = cache.answer("outflowChats", chatsArgs, "en", async () => {
    chatFills++;
    inChat1();
    await gChat.promise;
    return '{"chats":["v1"]}';
  });
  await chat1Entered;

  touchChat("Moved");
  const fastChat = await cache.answer("outflowChats", chatsArgs, "en", async () => {
    chatFills++;
    return '{"chats":["v2"]}';
  });
  assert.equal(fastChat, '{"chats":["v2"]}');
  assert.equal(chatFills, 2);

  gChat.open();
  assert.equal(await slowChat, '{"chats":["v1"]}');

  // Fresh v2 entry must still be cached at stamp S2.
  const afterChat = await cache.answer("outflowChats", chatsArgs, "en", async () => {
    chatFills++;
    return '{"chats":["v3"]}';
  });
  assert.equal(afterChat, '{"chats":["v2"]}');
  assert.equal(chatFills, 2);

  // 2. Usage: slow flight at S1 completes after fast flight at S2 cached fresh usage.
  const DAY = 86_400_000;
  const from = 21 * DAY;
  recordUsage(from + 100);
  const gUsage = gate();
  let inUsage1!: () => void;
  const usage1Entered = new Promise<void>((r) => { inUsage1 = r; });
  let usageFills = 0;
  const usageArgs = { from, to: from + 1000, tz: 0, ws, lang: "en" };

  const slowUsage = cache.answer("outflowUsage", usageArgs, "en", async () => {
    usageFills++;
    inUsage1();
    await gUsage.promise;
    return `${usageHead(from, from + 1000, 0)},"v":1}`;
  });
  await usage1Entered;

  recordUsage(from + 200);
  const fastUsage = await cache.answer("outflowUsage", usageArgs, "en", async () => {
    usageFills++;
    return `${usageHead(from, from + 1000, 0)},"v":2}`;
  });
  assert.equal(fastUsage, `${usageHead(from, from + 1000, 0)},"v":2}`);
  assert.equal(usageFills, 2);

  gUsage.open();
  assert.equal(await slowUsage, `${usageHead(from, from + 1000, 0)},"v":1}`);

  const afterUsage = await cache.answer("outflowUsage", usageArgs, "en", async () => {
    usageFills++;
    return `${usageHead(from, from + 1000, 0)},"v":3}`;
  });
  assert.equal(afterUsage, `${usageHead(from, from + 1000, 0)},"v":2}`);
  assert.equal(usageFills, 2);
});

test("outflowUsage is never cached when db enters a transaction during fill()", async () => {
  const { db, recordUsage, cache } = makeDb();
  const DAY = 86_400_000;
  const from = 22 * DAY;
  recordUsage(from + 100);
  const args = { from, to: from + 1000, tz: 0, ws, lang: "en" };

  let fills = 0;
  const first = await cache.answer("outflowUsage", args, "en", async () => {
    fills++;
    db.exec("BEGIN IMMEDIATE");
    return `${usageHead(from, from + 1000, 0)},"tx":true}`;
  });
  assert.equal(first, `${usageHead(from, from + 1000, 0)},"tx":true}`);
  db.exec("ROLLBACK");

  // Must not have cached the in-transaction result even though usageDbSig stayed equal.
  const second = await cache.answer("outflowUsage", args, "en", async () => {
    fills++;
    return `${usageHead(from, from + 1000, 0)},"tx":false}`;
  });
  assert.equal(second, `${usageHead(from, from + 1000, 0)},"tx":false}`);
  assert.equal(fills, 2);
});

test("CommaReadCache enforces Pion-parity byte caps and drops stale-aux entries", async () => {
  assert.equal(CHATS_MAX_BYTES, 16 * 1024 * 1024);
  assert.equal(USAGE_MAX_BYTES, 8 * 1024 * 1024);

  const { data, recordUsage, cache } = makeDb({ chatsMaxBytes: 120, usageMaxBytes: 120 });

  // 1. Oversized single chat entry (>120 bytes) is returned but not cached.
  let chatFills = 0;
  const huge = `{"chats":["${"x".repeat(130)}"]}`;
  const hugeArgs = { since: 0, limit: 1, lang: "en", ws };
  assert.equal(await cache.answer("outflowChats", hugeArgs, "en", async () => { chatFills++; return huge; }), huge);
  assert.equal(await cache.answer("outflowChats", hugeArgs, "en", async () => { chatFills++; return huge; }), huge);
  assert.equal(chatFills, 2);

  // 2. Three 50-byte chat entries exceed 120 bytes: oldest is evicted while newest two remain cached.
  const pad50 = (id: string) => `{"id":"${id}","p":"${"a".repeat(32)}"}`; // 50 chars
  assert.equal(pad50("k1").length, 50);
  const cArgs = (n: number) => ({ since: n, limit: 10, lang: "en", ws });
  await cache.answer("outflowChats", cArgs(1), "en", async () => { chatFills++; return pad50("k1"); });
  await cache.answer("outflowChats", cArgs(2), "en", async () => { chatFills++; return pad50("k2"); });
  await cache.answer("outflowChats", cArgs(3), "en", async () => { chatFills++; return pad50("k3"); });
  assert.equal(chatFills, 5);

  // k2 and k3 still hit; k1 was evicted by the byte cap.
  await cache.answer("outflowChats", cArgs(2), "en", async () => { chatFills++; return pad50("k2"); });
  await cache.answer("outflowChats", cArgs(3), "en", async () => { chatFills++; return pad50("k3"); });
  assert.equal(chatFills, 5);
  await cache.answer("outflowChats", cArgs(1), "en", async () => { chatFills++; return pad50("k1"); });
  assert.equal(chatFills, 6);

  // 3. Changing aux drops stale entries so they do not eat byte budget on the new aux.
  writeFileSync(join(data, "config.json"), '{"lang":"en"}');
  await cache.answer("outflowChats", cArgs(10), "en", async () => { chatFills++; return pad50("n1"); });
  await cache.answer("outflowChats", cArgs(11), "en", async () => { chatFills++; return pad50("n2"); });
  assert.equal(chatFills, 8);
  await cache.answer("outflowChats", cArgs(10), "en", async () => { chatFills++; return pad50("n1"); });
  await cache.answer("outflowChats", cArgs(11), "en", async () => { chatFills++; return pad50("n2"); });
  assert.equal(chatFills, 8);

  // 4. Usage byte cap: oversized tail (>120) not cached, three 50-byte tails evict oldest.
  const DAY = 86_400_000;
  recordUsage(23 * DAY + 10);
  let usageFills = 0;
  const uArgs = (day: number) => ({ from: day * DAY, to: day * DAY + 1000, tz: 0, ws, lang: "en" });
  const tail50 = (id: string) => `,"id":"${id}","p":"${"b".repeat(32)}"}`; // 50 chars
  assert.equal(tail50("u1").length, 50);

  const hugeTail = `,"p":"${"z".repeat(130)}"}`;
  const uHuge = uArgs(30);
  const hHead = usageHead(uHuge.from, uHuge.to, 0);
  await cache.answer("outflowUsage", uHuge, "en", async () => { usageFills++; return hHead + hugeTail; });
  await cache.answer("outflowUsage", uHuge, "en", async () => { usageFills++; return hHead + hugeTail; });
  assert.equal(usageFills, 2);

  for (const [d, id] of [[31, "u1"], [32, "u2"], [33, "u3"]] as const) {
    const a = uArgs(d);
    await cache.answer("outflowUsage", a, "en", async () => { usageFills++; return usageHead(a.from, a.to, 0) + tail50(id); });
  }
  assert.equal(usageFills, 5);
  await cache.answer("outflowUsage", uArgs(32), "en", async () => { usageFills++; return usageHead(32 * DAY, 32 * DAY + 1000, 0) + tail50("u2"); });
  await cache.answer("outflowUsage", uArgs(33), "en", async () => { usageFills++; return usageHead(33 * DAY, 33 * DAY + 1000, 0) + tail50("u3"); });
  assert.equal(usageFills, 5);
  await cache.answer("outflowUsage", uArgs(31), "en", async () => { usageFills++; return usageHead(31 * DAY, 31 * DAY + 1000, 0) + tail50("u1"); });
  assert.equal(usageFills, 6);
});
