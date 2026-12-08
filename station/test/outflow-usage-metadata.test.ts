import assert from "node:assert/strict";
import { test } from "node:test";
import { outflowUsage } from "./reference/outflow.ts";
import { makeStore } from "./reference/store.ts";
import { usage } from "./reference/usage.ts";
import { Store } from "../src/store/store.ts";

for (const count of [4, 40]) test(`a usage export keeps its rows without reading ${count} chat details`, () => {
  const store = Store.open(":memory:");
  try {
    store.insertSession({ key: "a", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w/a",
      token: "a", createdAt: 1, lastActiveAt: 1, createdBy: "ann@x", ws: null });
    const calls: unknown[] = [];
    for (let i = 0; i < count; i++) {
      const thread = store.openThreadOf("ember", "CHAT", `100.${i}`, `Chat ${i}`, "ann@x", "a");
      store.joinThread(thread.id, "a", "ember");
      calls.push([{ id: `call${i}`, at: 86_400_001, model: "claude-opus-5-5", subagent: false, fast: false,
        input: 100, cacheRead: 40, cacheWrite: 10, cacheWriteLong: 0, output: 5, calls: 1, context: null, window: null },
      { turn: null, person: "ann@x", thread: thread.id, profile: "cc" }]);
    }
    store.recordUsage("/a.jsonl", { session: "a", offset: count, model: null }, "claude", calls as never);
    const reader = makeStore(store.db, ".");
    const db = reader.db;
    let lookups = 0;
    const traced = new Proxy(db, { get(target, property) {
      if (property === "prepare") return (sql: string) => {
        if (sql === "SELECT * FROM threads WHERE id = ?") lookups++;
        return target.prepare(sql);
      };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    Object.defineProperty(reader, "db", { value: traced, configurable: true });
    const exported = outflowUsage(reader, "en", 86_400_000, 2 * 86_400_000, 0);
    assert.equal(lookups, 0, "the export does not read chat details it will discard");
    const page = usage(reader, "en", 86_400_000n, 2n * 86_400_000n, 0n, false);
    assert.equal(lookups, count, "the usage page still reads its chat details");
    assert.equal(Object.keys(page.threads).length, count);
    assert.deepEqual(exported.rows, page.rows.map((r: any) => ({
      day: r.day, thread: r.thread, session: r.session, person: r.person, account: r.profile, runtime: r.runtime, model: r.model,
      fast: false, calls: r.calls, input: r.input, cacheRead: r.cacheRead, cacheWrite: r.cacheWrite, output: r.output, cost: r.cost,
    })));
    assert.ok(exported.rows.every((row: any) => row.cost > 0));
    assert.deepEqual(exported.people, { "ann@x": { name: null, email: "ann@x", via: "cloud" } });
    assert.equal(exported.since, page.since ?? null);
    assert.equal(page.owners, undefined, "no automated rows means owners is omitted");
  } finally { store.close(); }
});

test("usage emits session owners for automated rows with thread fallback and adds them to people", () => {
  const store = Store.open(":memory:");
  try {
    store.insertSession({ key: "live", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w/live",
      token: "live", createdAt: 1, lastActiveAt: 1, createdBy: "alice@x", ws: null });
    store.insertSession({ key: "fallback", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w/fallback",
      token: "fallback", createdAt: 1, lastActiveAt: 1, createdBy: null, ws: null });
    store.insertSession({ key: "gone", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w/gone",
      token: "gone", createdAt: 1, lastActiveAt: 1, createdBy: "carol@x", ws: null });
    const tLive = store.openThreadOf("ember", "CHAT", "100.1", "Live auto", "alice@x", "live");
    store.joinThread(tLive.id, "live", "ember");
    const tFallback = store.openThreadOf("ember", "CHAT", "100.2", "Fallback auto", "bob@x", "fallback");
    store.joinThread(tFallback.id, "fallback", "ember");
    const tGone = store.openThreadOf("ember", "CHAT", "100.3", "Gone auto", "carol@x", "gone");
    store.joinThread(tGone.id, "gone", "ember");
    store.recordUsage("/live.jsonl", { session: "live", offset: 1, model: null }, "claude", [[
      { id: "c1", at: 86_400_001, model: "claude-opus-5-5", subagent: false, fast: false,
        input: 100, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0, output: 10, calls: 1, context: null, window: null },
      { turn: null, person: "system:auto", thread: tLive.id, profile: "cc" },
    ]] as never);
    store.recordUsage("/fallback.jsonl", { session: "fallback", offset: 1, model: null }, "claude", [[
      { id: "c2", at: 86_400_002, model: "claude-opus-5-5", subagent: false, fast: false,
        input: 100, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0, output: 10, calls: 1, context: null, window: null },
      { turn: null, person: "system:auto", thread: tFallback.id, profile: "cc" },
    ]] as never);
    store.recordUsage("/gone.jsonl", { session: "gone", offset: 1, model: null }, "claude", [[
      { id: "c3", at: 86_400_003, model: "claude-opus-5-5", subagent: false, fast: false,
        input: 100, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0, output: 10, calls: 1, context: null, window: null },
      { turn: null, person: "system:auto", thread: tGone.id, profile: "cc" },
    ]] as never);
    store.deleteSession("gone");
    const reader = makeStore(store.db, ".");
    const page = usage(reader, "en", 86_400_000n, 2n * 86_400_000n, 0n, false);
    assert.deepEqual(page.owners, { fallback: "bob@x", live: "alice@x" });
    assert.ok("alice@x" in (page.people as Record<string, unknown>), "live owner resolved into people");
    assert.ok("bob@x" in (page.people as Record<string, unknown>), "thread fallback owner resolved into people");
    assert.ok(!("carol@x" in (page.people as Record<string, unknown>)), "deleted sole-session chat has no owner");
  } finally { store.close(); }
});
