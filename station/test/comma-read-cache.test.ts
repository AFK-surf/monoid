// Other stations' `outflowChats` and `outflowUsage` of this station, and its own (comma/read-cache.ts): asks of one
// answer read at once share one read, an answer read whole while nothing moved is kept, and anything it was made of
// moving (a write here or by another connection, a people file, the config, the ask) reads it again.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { CommaReadCache, chatsCacheKey, usageHead } from "../src/comma/read-cache.ts";
import { peerRead, textOf } from "../src/comma/peer.ts";
import { bytesOf } from "../src/mesh/bus.ts";
import { pionBinary } from "../src/read/mb-reader.ts";
import { Store } from "../src/store/store.ts";
import type { Lang } from "../src/ops/i18n.ts";
import { readersOf } from "./reference.ts";
import { readerSkip } from "./prereq.ts";

type Json = any;
const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function station() {
  const data = mkdtempSync(join(tmpdir(), "comma-read-cache-"));
  dirs.push(data);
  const store = Store.open(join(data, "stillfail.db"), null);
  after(() => store.close());
  store.insertSession({ key: "a", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w/a", token: "a", createdAt: 1, lastActiveAt: 1, createdBy: "ann@x", ws: null } as never);
  const thread = store.openThreadOf("ember", "CHAT", "100.1", "Chat", "ann@x", "a");
  store.joinThread(thread.id, "a", "ember");
  return { data, store, thread: thread.id, cache: new CommaReadCache(store.db, data) };
}

/// A read counting how often it is read, answering `answer()` once `gate` (when given) opens.
function counted(answer: () => string = () => "{\"chats\":[]}") {
  let entered!: () => void;
  const fill = { count: 0, entered: new Promise<void>((r) => { entered = r; }), gate: null as Promise<void> | null, during: null as (() => void) | null, fail: null as Error | null };
  const read = async () => {
    fill.count++;
    entered();
    if (fill.gate !== null) await fill.gate;
    fill.during?.();
    if (fill.fail !== null) throw fill.fail;
    return answer();
  };
  return { fill, read };
}
const opened = () => { let open!: () => void; const gate = new Promise<void>((r) => { open = r; }); return { gate, open }; };

const ws = { workspace: "home", home: true };
const chatsAsk = (extra: Json = {}) => ({ since: 0, limit: 1000, lang: "en", ws, pages: "https://p", ...extra });

test("twenty stations asking a station's chats at once read them once, and again not at all while nothing moved", async () => {
  const { cache } = station();
  const { fill, read } = counted();
  const g = opened();
  fill.gate = g.gate;
  // (each with its own now, a peer's and this station's own)
  const asks = Array.from({ length: 20 }, (_, i) => cache.answer("outflowChats", chatsAsk({ now: 1000 + i }), "en", read));
  await fill.entered;
  g.open();
  const got = await Promise.all(asks);
  assert.equal(fill.count, 1);
  assert.ok(got.every((t) => t === got[0]));
  assert.equal(await cache.answer("outflowChats", chatsAsk({ now: 5000 }), "en", read), got[0]);
  assert.equal(fill.count, 1, "kept");
});

test("a station's chats are read again once the store, another connection, a people file or the config moved", async () => {
  const { data, store, thread, cache } = station();
  let n = 0;
  const { fill, read } = counted(() => JSON.stringify({ chats: [], n: n++ }));
  const ask = () => cache.answer("outflowChats", chatsAsk(), "en", read);
  await ask();
  await ask();
  assert.equal(fill.count, 1);
  store.setThreadTitle(thread, "Renamed");
  await ask();
  assert.equal(fill.count, 2, "a write of this connection");
  await ask();
  assert.equal(fill.count, 2);
  const other = new DatabaseSync(join(data, "stillfail.db"));
  try {
    other.exec("PRAGMA busy_timeout = 5000; CREATE TABLE side (x INTEGER)");
    await ask();
    assert.equal(fill.count, 3, "a schema change");
    other.exec("INSERT INTO side VALUES (1)");
    await ask();
    assert.equal(fill.count, 4, "another connection's commit");
    await ask();
    assert.equal(fill.count, 4);
  } finally {
    other.close();
  }
  writeFileSync(join(data, "slack-names.json"), "{}");
  await ask();
  assert.equal(fill.count, 5, "a people file");
  writeFileSync(join(data, "config.json"), "{\"lang\":\"en\"}");
  await ask();
  assert.equal(fill.count, 6, "the config");
  await ask();
  assert.equal(fill.count, 6);
});

test("no ask of a station's chats is answered with another's", async () => {
  const { cache } = station();
  const { fill, read } = counted();
  const asks: [Json, Lang][] = [
    [chatsAsk(), "en"], [chatsAsk(), "zh"], [chatsAsk({ ws: { workspace: "other", home: false } }), "en"],
    [chatsAsk({ ws: { workspace: "home", home: false } }), "en"], [chatsAsk({ pages: "https://q" }), "en"],
    [chatsAsk({ since: 1 }), "en"], [chatsAsk({ limit: 10 }), "en"], [chatsAsk({ before: { at: 5, thread: 1 } }), "en"],
    [chatsAsk({ threads: [1] }), "en"], [chatsAsk({ sessions: ["a"] }), "en"],
  ];
  for (const [args, lang] of asks) await cache.answer("outflowChats", args, lang, read);
  assert.equal(fill.count, asks.length);
  for (const [args, lang] of asks) await cache.answer("outflowChats", args, lang, read);
  assert.equal(fill.count, asks.length);
  assert.equal(chatsCacheKey("en", { a: 1, b: { y: 2, x: 1 }, now: 3, words: {} }), chatsCacheKey("en", { b: { x: 1, y: 2 }, a: 1, now: 9 }));
});

test("chats read while the store was written are not kept", async () => {
  const { store, thread, cache } = station();
  const { fill, read } = counted();
  fill.during = () => store.setThreadTitle(thread, `T${fill.count}`);
  await cache.answer("outflowChats", chatsAsk(), "en", read);
  fill.during = null;
  await cache.answer("outflowChats", chatsAsk(), "en", read);
  assert.equal(fill.count, 2, "read again");
  await cache.answer("outflowChats", chatsAsk(), "en", read);
  assert.equal(fill.count, 2, "kept once read whole");
});

test("a read of a station's chats that failed fails each who shared it, and is read again after", async () => {
  const { cache } = station();
  const { fill, read } = counted();
  const g = opened();
  fill.gate = g.gate;
  fill.fail = new Error("reader gone");
  const two = [cache.answer("outflowChats", chatsAsk(), "en", read), cache.answer("outflowChats", chatsAsk({ now: 2 }), "en", read)];
  await fill.entered;
  g.open();
  for (const p of two) await assert.rejects(p, /reader gone/);
  assert.equal(fill.count, 1);
  fill.fail = null;
  fill.gate = null;
  await cache.answer("outflowChats", chatsAsk(), "en", read);
  await cache.answer("outflowChats", chatsAsk(), "en", read);
  assert.equal(fill.count, 2);
  // (one throwing at once too)
  await assert.rejects(cache.answer("outflowChats", chatsAsk({ limit: 7 }), "en", () => { throw new Error("at once"); }), /at once/);
  await cache.answer("outflowChats", chatsAsk({ limit: 7 }), "en", read);
  assert.equal(fill.count, 3, "read again after");
});

test("a station's messages are read every time", async () => {
  const { cache } = station();
  const { fill, read } = counted();
  await Promise.all([1, 2, 3].map(() => cache.answer("outflowMessages", { thread: 1, ws }, "en", read)));
  assert.equal(fill.count, 3);
});

test("a cached answer never reaches a peer removed or a workspace changed", async () => {
  const { cache } = station();
  const { fill, read } = counted(() => "private");
  let allowed = true, version = 0;
  const answer = peerRead((op, args, lang) => cache.answer(op, args, lang, read), () => "home", () => "en", () => version,
    () => { if (!allowed) throw new Error("peer removed"); });
  const ask = { op: "outflowChats", args: { since: 0, limit: 1000 } };
  assert.equal(await textOf(bytesOf(await answer("peer", ask, "home"))!), "private");
  // (this station's own read of the same answer, as module.ts `readsFor` `here` asks it, shares it)
  assert.equal(await cache.answer("outflowChats", { since: 0, limit: 1000, now: 7, lang: "en", ws: { workspace: "home", home: true } }, "en", read), "private");
  assert.equal(fill.count, 1);
  allowed = false;
  await assert.rejects(answer("peer", ask, "home"), /peer removed/);
  allowed = true;
  const ready = await answer("peer", ask, "home");
  version++;
  await assert.rejects(() => textOf(bytesOf(ready)!), /workspace changed/);
  assert.equal(fill.count, 1, "kept, never given");
});

const binary = pionBinary();
test("a station's usage, read once, answers every end past its latest call and is read again only as its usage moves",
  { skip: readerSkip(binary, "the reader is not built here") }, async () => {
    const { data, store, thread, cache } = station();
    const reader = readersOf(data, binary);
    after(() => reader.close());
    const DAY = 86_400_000, from = 20 * DAY;
    let calls = 0;
    const record = (at: number) => store.recordUsage(`/a${calls}.jsonl`, { session: "a", offset: 1, model: null }, "claude", [[{ id: `c${calls++}`, at, model: "claude-opus-5-5",
      subagent: false, fast: false, input: 10, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0, output: 1, calls: 1, context: null, window: null },
    { turn: null, person: "ann@x", thread, profile: "cc" }]] as never);
    record(from + 3600_000);
    let reads = 0;
    const ask = (to: number) => {
      const args = { from, to, tz: 0, ws, lang: "en" };
      return cache.answer("outflowUsage", args, "en", () => { reads++; return reader.read("outflowUsage", args, "en"); });
    };
    const direct = (to: number) => reader.read("outflowUsage", { from, to, tz: 0, ws, lang: "en" }, "en");
    const first = await ask(from + 2 * 3600_000);
    assert.ok(first.startsWith(usageHead(from, from + 2 * 3600_000, 0)));
    assert.equal(JSON.parse(first).rows.length, 1);
    for (const to of [from + 3 * 3600_000, from + 5 * 3600_000]) assert.equal(await ask(to), await direct(to), "said with its own end");
    assert.equal(reads, 1);
    // (twenty at once, each until its own now)
    const tos = Array.from({ length: 20 }, (_, i) => from + 6 * 3600_000 + i);
    store.setThreadTitle(thread, "moved elsewhere");
    const got = await Promise.all(tos.map(ask));
    assert.equal(reads, 1, "the store moved, its usage not");
    for (const [i, to] of tos.entries()) assert.equal(got[i], await direct(to));
    // (a store moved again only elsewhere: the stamp taken as the answer's)
    store.insertSession({ key: "b", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w/b", token: "b", createdAt: 1, lastActiveAt: 1, createdBy: "ann@x", ws: null } as never);
    await ask(from + 7 * 3600_000);
    assert.equal(reads, 1);
    record(from + 4 * 3600_000);
    const moved = await ask(from + 7 * 3600_000);
    assert.equal(reads, 2, "a call counted");
    assert.equal(moved, await direct(from + 7 * 3600_000));
    assert.equal(JSON.parse(moved).rows.reduce((n: number, r: { calls: number }) => n + r.calls, 0), 2);
    // (twenty at once while nothing is kept: one read)
    record(from + 4.5 * 3600_000);
    const burst = Array.from({ length: 20 }, (_, i) => from + 8 * 3600_000 + i);
    const all = await Promise.all(burst.map(ask));
    assert.equal(reads, 3);
    for (const [i, to] of burst.entries()) assert.equal(all[i], await direct(to));
    // (an end before the latest call: rows of its own)
    await ask(from + 4 * 3600_000);
    assert.equal(reads, 4);
  });

test("a usage ask the cache cannot key is read every time", async () => {
  const { cache } = station();
  const { fill, read } = counted(() => "{}");
  await cache.answer("outflowUsage", { from: 0.5, to: 10, tz: 0, ws }, "en", read);
  await cache.answer("outflowUsage", { from: 0.5, to: 10, tz: 0, ws }, "en", read);
  await cache.answer("outflowUsage", { from: 0, to: 10, tz: 0 }, "en", read);
  await cache.answer("outflowUsage", { from: 0, to: 10, tz: 0 }, "en", read);
  assert.equal(fill.count, 4);
});
