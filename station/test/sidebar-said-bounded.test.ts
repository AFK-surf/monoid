import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pionBinary } from "../src/read/mb-reader.ts";
import { Store } from "../src/store/store.ts";
import { readersOf } from "./reference.ts";
import { installLegacySaid, legacySaidStep } from "./reference/backfill/legacy-said-build.ts";
import { installSaidState } from "./reference/backfill/said-state.ts";
import { makeStore, saidOf, SaidUnavailable } from "./reference/store.ts";
import { sharedChatRows } from "./reference/views.ts";

const viewer = { sub: "me", email: "me", name: "Me", role: "owner", workspace: "w", device: "d" } as const;

test("a shared chat row finds the last different author without visiting a long run of the same person", () => {
  const store = Store.open(":memory:");
  const db = store.db;
  try {
    store.insertSession({ key: "s", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w/s", token: "s", createdAt: 1, lastActiveAt: 1 });
    const thread = store.openThread("ember", "CHAT", "chat", null, null).id;
    store.joinThread(thread, "s", "ember");
    const put = db.prepare("INSERT INTO entries(thread,n,kind,author_kind,author,text,at) VALUES (?,?,'message',?,?,'hello',?)");
    db.exec("BEGIN");
    put.run(thread, 1, "agent", "s", 1);
    for (let n = 2; n <= 5_001; n++) put.run(thread, n, "person", "me", n);
    db.exec("COMMIT");
    let visited = 0;
    db.function("visit_different_author", (_n) => { visited++; return 1; });
    const read = makeStore(db, "/no-station-config");
    read.db = new Proxy(db, {
      get(target, property) {
        if (property === "prepare") return (sql: string) => target.prepare(
          sql.includes("FROM entries INDEXED BY entries_said") && sql.includes("n < ?2")
            ? sql.replace("WHERE thread = ?1", "WHERE visit_different_author(n) AND thread = ?1")
            : sql,
        );
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const row = sharedChatRows(read, viewer, null, null).find((item: any) => item.thread === thread);
    assert.deepEqual(row?.said, { n: 5_001, authorKind: "person", author: "me", other: 1 });
    assert.equal(visited, 0, "a maintained boundary needs no old messages");
    db.prepare("UPDATE thread_state SET said_other_known=0 WHERE thread=?").run(thread);
    assert.throws(() => sharedChatRows(read, viewer, null, null), /sidebar said state pending/);
    assert.ok(visited <= 64, `an old row should leave after one bounded slice (visited ${visited})`);
  } finally { store.close(); }
});

const binary = pionBinary();
for (const legacy of [false, true]) test(`a ${legacy ? "legacy" : "current"} sidebar does not scan thousands of routine notices`,
  { skip: binary === null ? "the reader is not built here" : false }, async (t) => {
    const data = mkdtempSync(join(tmpdir(), "sidebar-notices-"));
    const store = Store.open(join(data, "stillfail.db"));
    const db = store.db;
    const reader = readersOf(data, binary);
    try {
      const put = db.prepare("INSERT INTO entries(thread,n,kind,author_kind,author,text,notice,at) VALUES (?,?,'message',?,?,?,?,?)");
      const seed = (size: number) => {
        const key = `chat-${size}`;
        store.insertSession({ key, connect: "ember", runtime: "claude", profile: "cc", workspace: "/w", token: key, createdAt: 1, lastActiveAt: 1, ws: "w" });
        const id = store.openThread("ember", "CHAT", key, null, null).id;
        store.joinThread(id, key, "ember");
        db.prepare("UPDATE threads SET created_at = 1 WHERE id = ?").run(id);
        db.exec("BEGIN IMMEDIATE");
        put.run(id, 1, "person", "peer", "hello", null, 2);
        put.run(id, 2, "person", "me", "my reply", null, 3);
        for (let n = 3; n <= size + 2; n++) put.run(id, n, "station", "station", "compacted", '{"key":"station.notice.compacted"}', n + 1);
        db.exec("COMMIT");
        return id;
      };
      const small = seed(80), large = seed(5_000);
      if (legacy) {
        installLegacySaid(db);
        db.exec("DROP INDEX entries_said");
        installSaidState(db);
        while (!legacySaidStep(db, 64).ready) { /* prepare */ }
      }
      let visited = 0;
      db.function("visit_notice", (_n) => { visited++; return 1; });
      const read = makeStore(new Proxy(db, { get(target, property) {
        if (property === "prepare") return (sql: string) => target.prepare(sql
          .replace("AND n<=?2 ORDER BY", "AND n<=?2 AND visit_notice(n) ORDER BY")
          .replace("e.n=s.n WHERE s.thread", "e.n=s.n AND visit_notice(e.n) WHERE s.thread"));
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      } }), data);
      const measure = async (thread: number) => {
        const args = { viewer, sessions: [], threads: [thread] };
        visited = 0;
        assert.throws(() => saidOf(read, thread), SaidUnavailable);
        assert.equal(visited, 64, "the first lookup returns to the pool after one page");
        // Let the builder prepare this thread. Measure the next read with a cold page cache.
        await reader.read("sharedChats", args, "en");
        await reader.meterAll({ take: true, cold: true });
        const result = JSON.parse(await reader.read("sharedChats", args, "en"));
        const meters = await reader.meterAll({ take: true }) as { entries: { steps: number }[]; other: { calls: number } }[];
        let steps = 0;
        for (const meter of meters) {
          assert.equal(meter.other.calls, 0);
          for (const entry of meter.entries) steps += entry.steps;
        }
        visited = 0;
        const row = result.rows.find((item: any) => item.thread === thread);
        const reference = sharedChatRows(read, viewer, [], [thread]).rows.find((item: any) => item.thread === thread);
        for (const item of [row, reference]) {
          assert.equal(item.last.text, "my reply");
          assert.equal(item.lastActiveAt, 3);
          assert.deepEqual(item.said, { n: 2, authorKind: "person", author: "me", other: 1 });
        }
        const hot = visited;
        const next = Number(db.prepare("SELECT head_n FROM sidebar_said WHERE thread=? AND token IS NULL").get(thread)!.head_n) + 1;
        put.run(thread, next, "station", "station", "compacted", '{"key":"station.notice.compacted"}', next + 1);
        assert.deepEqual({ ...db.prepare("SELECT head_n,n,other_n,token FROM sidebar_said WHERE thread=?").get(thread) },
          { head_n: next, n: 2, other_n: 1, token: null });
        visited = 0;
        assert.deepEqual(saidOf(read, thread), row.said);
        assert.equal(visited, 1, "the append preserved the ready result");
        return { visited: hot, steps };
      };
      const a = await measure(small), b = await measure(large);
      t.diagnostic(`80 / 5000 notices: ${a.visited} / ${b.visited} candidates, ${a.steps} / ${b.steps} SQLite steps`);
      assert.ok(a.visited > 0 && b.visited > 0 && a.steps > 0 && b.steps > 0);
      assert.equal(a.visited, 1, "preview and unread share one point lookup");
      assert.equal(b.visited, 1);
      assert.ok(b.steps <= a.steps + 512, "reader work grew with the notice tail");
    } finally {
      reader.close(); store.close();
      rmSync(data, { recursive: true, force: true });
    }
  });
