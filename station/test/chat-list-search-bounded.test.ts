import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sessionOps } from "./reference/ops-sessions.ts";
import { makeStore } from "./reference/store.ts";
import type { Hub } from "../src/sessions/hub.ts";
import { chatList } from "../src/sessions/others.ts";
import { pionBinary } from "../src/read/mb-reader.ts";
import { readersOf } from "./reference.ts";
import { readerSkip } from "./prereq.ts";
import { type ChatListFilter, type RecentChatList, searchChats, searchScan, ANY_EDIT, EDITS_OVER, EDITS_OVER_MOST, EDITS_OVER_OF, MANY_EDITS_AT, NATIVE_EDIT_LATEST, RECENT_CHAT_LIST,
  SEARCH_SCAN_LIST, SEARCH_SCAN_LIST_DIRECT, SEARCH_SCAN_LIST_KEYS, SEARCH_SCAN_LIST_WIDE } from "../src/store/chat-list.ts";
import { MERGED } from "../src/store/schema.ts";
import { Store } from "../src/store/store.ts";
import { readerSkip } from "./prereq.ts";

const binary = pionBinary();

for (const reader of [false, true]) test(`searching chats does not read people or other unused details (reader ${reader})`, async () => {
  const store = Store.open(":memory:");
  const db = store.db;
  try {
    store.insertSession({ key: "agent", connect: "ember", runtime: "claude", profile: "cc", workspace: "/work",
      token: "token", createdAt: 1, lastActiveAt: 1 });
    const put = db.prepare("INSERT INTO entries(thread,n,kind,author_kind,author,text,at) VALUES (?,1,'message','person',?,?,?)");
    for (let n = 0; n < 250; n++) {
      const thread = store.openThread("ember", "CHAT", `chat-${n}`, n % 10 === 0 ? `Matching title ${n}` : `Title ${n}`, null).id;
      store.joinThread(thread, "agent", "ember");
      put.run(thread, `person-${n}`, `words ${n}`, n);
    }
    const plain = makeStore(db, "/no-station-config");
    const common = { store, workspaces: () => [], wsOf: () => null, outsideChats: () => [], link: () => undefined };
    const old = { ...common, threadList: async () => sessionOps.threadList!(plain, {}) } as unknown as Hub;
    const expected = await chatList(old, "agent", { query: "MATCHING", limit: 5 });
    assert.match(expected, /\(20 more; raise limit or narrow query\)/);

    let visited = 0;
    db.function("visit_search_person", (_author) => { visited++; return 1; });
    const instrumented = new Proxy(db, {
      get(target, property) {
        if (property === "prepare") return (sql: string) => target.prepare(sql.replace(
          "SELECT author FROM thread_people WHERE thread = ?",
          "SELECT author FROM thread_people WHERE thread = ? AND visit_search_person(author)",
        ));
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    Object.defineProperty(store, "db", { value: instrumented, configurable: true });
    const read = makeStore(instrumented, "/no-station-config");
    const hub = { ...common,
      threadList: reader ? async () => sessionOps.threadList!(read, {}) : null,
      searchChatList: reader ? async (ws: string | null, home: string | null, limit: number, query: string) => sessionOps.searchChatList!(read, { ws, home, limit, query }) : null,
    } as unknown as Hub;
    assert.equal(await chatList(hub, "agent", { query: "MATCHING", limit: 5 }), expected);
    assert.equal(visited, 0, `the search read people from ${visited} chats although it does not show them`);
  } finally {
    Object.defineProperty(store, "db", { value: db, configurable: true });
    store.close();
  }
});

test("chat selection seeks each chat's messages and edits by their existing indexes", () => {
  const store = Store.open(":memory:");
  try {
    for (const [sql, args] of [[RECENT_CHAT_LIST, [null, null, 5]], [SEARCH_SCAN_LIST, [null, null]], [SEARCH_SCAN_LIST_KEYS, [null, null]]] as const) {
      const plan = store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((r) => String(r.detail));
      assert.ok(plan.some((p) => /SEARCH e USING INDEX .*entries.*thread=\? AND n=\?/.test(p)), plan.join("\n"));
      assert.ok(!plan.some((p) => /^SCAN [me](?:\s|$)/.test(p)), plan.join("\n"));
      if (sql === SEARCH_SCAN_LIST) assert.ok(plan.some((p) => /SEARCH x USING COVERING INDEX entries_edits \(thread=\? AND target=\?\)/.test(p)), plan.join("\n"));
      if (sql === SEARCH_SCAN_LIST_KEYS) assert.ok(!plan.some((p) => p.includes("entries_edits")), plan.join("\n"));
    }
  } finally { store.close(); }
});

test("a search of every workspace reads its words from the messages alone, and lays a few edits over them by the edit index", () => {
  const store = Store.open(":memory:");
  try {
    for (const analyzed of [false, true]) {
      if (analyzed) store.db.exec("ANALYZE");
      const plan = (sql: string, ...args: (string | number)[]) => store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((r) => String(r.detail));
      const scan = plan(SEARCH_SCAN_LIST_DIRECT);
      assert.ok(scan.some((p) => /SEARCH e USING INDEX .*entries.*thread=\? AND n=\?/.test(p)), scan.join("\n"));
      assert.ok(scan.some((p) => /SEARCH m USING INDEX .*entries.*thread=\? AND n=\?/.test(p)), scan.join("\n"));
      assert.ok(!scan.some((p) => p.includes("entries_edits") || /\b(SCAN|SEARCH) h\b/.test(p) || p.includes("AUTOMATIC")), scan.join("\n"));
      assert.ok(!SEARCH_SCAN_LIST_DIRECT.includes("merged") && !SEARCH_SCAN_LIST_DIRECT.includes("sessions h"));
      const over = plan(EDITS_OVER);
      assert.ok(over.some((p) => /SCAN entries USING COVERING INDEX entries_edits/.test(p)), over.join("\n"));
      assert.ok(over.some((p) => /SEARCH s USING INTEGER PRIMARY KEY/.test(p)), over.join("\n"));
      assert.ok(!over.some((p) => p.includes("AUTOMATIC") || p.includes("TEMP B-TREE")), over.join("\n"));
      assert.deepEqual(plan(ANY_EDIT), ["SCAN entries USING COVERING INDEX entries_edits"]);
      assert.deepEqual(plan(MANY_EDITS_AT, 4), ["SCAN entries USING COVERING INDEX entries_edits"]);
      // Sought by the chats: each one's state, its edit, then the message edited, all by their keys.
      const of = plan(EDITS_OVER_OF, "[]");
      assert.equal(of.filter((p) => /SEARCH s USING INTEGER PRIMARY KEY/.test(p)).length, 2, of.join("\n"));
      assert.equal(of.filter((p) => /SEARCH entries USING COVERING INDEX entries_edits \(thread=\? AND target=\?\)/.test(p)).length, 2, of.join("\n"));
      const xs = of.flatMap((p, i) => /^SEARCH x USING INDEX/.test(p) ? [i] : []);
      const origs = of.flatMap((p, i) => /^SEARCH orig USING INDEX/.test(p) ? [i] : []);
      assert.equal(xs.length, 2, of.join("\n"));
      assert.ok(origs.length === 2 && xs[0]! < origs[0]! && xs[1]! < origs[1]!, of.join("\n"));
      assert.ok(!of.some((p) => (/^SCAN /.test(p) && !/^SCAN j VIRTUAL TABLE/.test(p)) || p.includes("TEMP B-TREE") || p.includes("AUTOMATIC")), of.join("\n"));
    }
  } finally { store.close(); }
});

// The words of each chat as `merged` reads them: the same view, with its edit lookup written another way, which the
// search reads as it is.
const MERGED_ELSEWISE = MERGED.replace(NATIVE_EDIT_LATEST, "SELECT MAX(x.n) FROM entries x WHERE x.target = m.n AND x.thread = m.thread");

for (const reader of [false, true]) test(`chats' words read from their messages with the edits laid over answer as merged does (reader ${reader})`,
  { skip: reader && readerSkip(binary, "the reader is not built here") }, async () => {
  const data = mkdtempSync(join(tmpdir(), "chat-words-"));
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const db = store.db;
  const program = reader ? readersOf(data, binary) : null;
  const search = async (ws: string | null, query: string, filter: ChatListFilter): Promise<RecentChatList> => program
    ? JSON.parse(await program.read("searchChatList", { ws, home: "home", query, limit: 50, ...filter }, "en"))
    : store.searchChatList(ws, "home", 50, query, filter);
  const long = "长".repeat(150) + "😀".repeat(100) + "edited-long" + "x".repeat(100);
  try {
    store.insertSession({ key: "live", connect: "ember", runtime: "claude", profile: "cc", workspace: "/work",
      token: "live", createdAt: 1, lastActiveAt: 1, ws: "home" });
    const put = db.prepare("INSERT INTO entries(thread,n,kind,target,author_kind,author,text,at) VALUES (?,?,?,?,?,?,?,?)");
    const chat = (name: string, entries: [kind: string, target: number | null, author: string, text: string | null][]) => {
      const id = store.openThread("ember", "CHAT", name, null, null).id;
      store.joinThread(id, "live", "ember");
      entries.forEach(([kind, target, author, text], i) => put.run(id, i + 1, kind, target, author, "a", text, 100 + i));
      return id;
    };
    chat("plain", [["message", null, "person", "first plain"], ["message", null, "agent", "said plain"]]);
    chat("once", [["message", null, "person", "first once"], ["message", null, "agent", "said before-once"], ["edit", 2, "agent", "said after-once"]]);
    chat("twice", [["message", null, "person", "first twice"], ["message", null, "agent", "said before-twice"],
      ["edit", 2, "agent", "said middle-twice"], ["edit", 2, "agent", "said after-twice"]]);
    chat("from-null", [["message", null, "person", "first from-null"], ["message", null, "agent", null], ["edit", 2, "agent", "said after-from-null"]]);
    chat("to-null", [["message", null, "person", "first to-null"], ["message", null, "agent", "said before-to-null"], ["edit", 2, "agent", null]]);
    chat("same", [["message", null, "person", "said before-same"], ["edit", 1, "person", "said after-same"]]);
    chat("first", [["message", null, "person", "before-first"], ["message", null, "agent", "said first-kept"], ["edit", 1, "person", long]]);
    chat("first-null", [["message", null, "person", "before-first-null"], ["message", null, "agent", "said first-null-kept"], ["edit", 1, "person", null]]);
    const notice = chat("notice", [["message", null, "person", "first notice"], ["message", null, "agent", "said notice-kept"],
      ["notice", null, "agent", "notice before-notice"], ["edit", 3, "agent", "notice after-notice"]]);
    // A chat whose latest words name what is no message: neither reads its edit.
    db.prepare("UPDATE thread_state SET said_n = 3, person_n = 3 WHERE thread = ?").run(notice);
    const noticeFirst = chat("notice-first", [["message", null, "person", "first notice-first"], ["message", null, "agent", "said notice-first-kept"],
      ["notice", null, "agent", "notice before-notice-first"], ["edit", 3, "agent", "notice after-notice-first"]]);
    db.prepare("UPDATE thread_state SET person_n = 3 WHERE thread = ?").run(noticeFirst);
    chat("bare", []);
    const queries = ["", "said", "first", "before", "after", "middle", "kept", "edited-long", "长", "😀", "notice", "plain", "null"];
    const answers = async () => {
      const out: unknown[] = [];
      for (const ws of [null, "home"]) {
        for (const filter of [{}, { archived: false }, { project: "" }] as ChatListFilter[]) {
          for (const query of queries) out.push(await search(ws, query, filter));
        }
      }
      return out;
    };
    const asMerged = async () => {
      db.exec(`DROP VIEW merged; ${MERGED_ELSEWISE}`);
      try { return await answers(); } finally { db.exec(`DROP VIEW merged; ${MERGED}`); }
    };
    const view = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'view' AND name = 'merged'").get() as { sql: string };
    // Fewer edits than chats: every edit read once.
    const chats = (db.prepare("SELECT COUNT(*) AS n FROM threads").get() as { n: number }).n;
    assert.ok(view.sql.includes(NATIVE_EDIT_LATEST) && db.prepare(ANY_EDIT).get() !== undefined && db.prepare(MANY_EDITS_AT).get(chats) === undefined);
    const direct = await answers();
    assert.deepEqual(direct, await asMerged());
    // More edits than chats searched (those of a chat elsewhere): each chat's sought instead, the same cases.
    store.insertSession({ key: "away", connect: "ember", runtime: "claude", profile: "cc", workspace: "/work",
      token: "away", createdAt: 1, lastActiveAt: 1, ws: "other" });
    const away = store.openThread("ember", "CHAT", "away", "away", null).id;
    store.joinThread(away, "away", "ember");
    put.run(away, 1, "message", null, "person", "a", "away words", 1);
    put.run(away, 2, "message", null, "agent", "a", "away said", 2);
    for (let n = 3; n < 303; n++) put.run(away, n, "edit", 1, "person", "a", `away edited ${n}`, n);
    assert.ok(db.prepare(MANY_EDITS_AT).get(chats) !== undefined);
    assert.deepEqual(await answers(), await asMerged());
    assert.deepEqual((await answers()).filter((_, i) => i >= queries.length * 3), direct.filter((_, i) => i >= queries.length * 3));
    const words = (r: unknown) => (r as RecentChatList).threads.map((t) => [t.thread.id, t.firstText]);
    const firsts = new Map(words(await search(null, "first", {})) as [number, string | null][]);
    assert.equal([...firsts.values()].find((t) => t?.startsWith("长")), [...long].slice(0, 300).join(""));
    assert.equal((await search(null, "before-first-null", {})).total, 0);
    assert.equal((await search(null, "middle", {})).total, 0);
    // The edits of no chat it reads, as many as `merged` alone reads.
    db.exec("DELETE FROM entries WHERE kind = 'edit'");
    assert.deepEqual(await answers(), await asMerged());
    const t = chat("many", [["message", null, "person", "first many"], ["message", null, "agent", "said before-many"]]);
    const many = db.prepare(`INSERT INTO entries(thread,n,kind,target,author_kind,author,text,at) VALUES (?,?,'edit',2,'agent','a',?,1)`);
    for (let n = 3; n <= EDITS_OVER_MOST + 3; n++) many.run(t, n, `said after-many ${n}`);
    assert.deepEqual(await answers(), await asMerged());
    assert.equal((await search(null, `after-many ${EDITS_OVER_MOST + 3}`, {})).total, 1);
  } finally {
    program?.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("empty-query and filtered searchChatList skip merged scans on excluded rows", () => {
  const store = Store.open(":memory:");
  const db = store.db;
  try {
    store.insertSession({ key: "agent", connect: "ember", runtime: "claude", profile: "cc", workspace: "/work",
      token: "token", createdAt: 1, lastActiveAt: 1 });
    const put = db.prepare("INSERT INTO entries(thread,n,kind,author_kind,author,text,at) VALUES (?,1,'message','person',?,?,?)");
    for (let n = 1; n <= 120; n++) {
      const title = n <= 2 ? null : `Chat ${n}`;
      const thread = store.openThread("ember", "CHAT", `chat-${n}`, title, null).id;
      store.joinThread(thread, "agent", "ember");
      store.setThreadClassification(thread, { project: n <= 10 ? "alpha" : "beta", force: true });
      put.run(thread, "person", n === 3 ? "findable alpha body" : `words ${n}`, 1000 + n);
    }
    const sqls: string[] = [];
    const instrumented = new Proxy(db, {
      get(target, property) {
        if (property === "prepare") return (sql: string) => { sqls.push(sql); return target.prepare(sql); };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    Object.defineProperty(store, "db", { value: instrumented, configurable: true });
    const emptyRes = store.searchChatList(null, null, 5, "", { project: "alpha" });
    assert.equal(emptyRes.total, 10);
    assert.deepEqual(emptyRes.threads.map((t) => t.thread.id), [10, 9, 8, 7, 6]);
    assert.ok(!sqls.some((s) => s.includes("FROM threads t") && s.includes("merged")), "empty-query driving SQL must not touch merged");

    const page2 = store.searchChatList(null, null, 5, "", { project: "alpha", offset: 8 });
    assert.deepEqual(page2.threads.map((t) => [t.thread.id, t.firstText]), [[2, "words 2"], [1, "words 1"]]);

    sqls.length = 0;
    const filtRes = store.searchChatList(null, null, 5, "findable alpha", { project: "alpha" });
    assert.equal(filtRes.total, 1);
    assert.deepEqual(filtRes.threads.map((t) => [t.thread.id, t.firstText]), [[3, "findable alpha body"]]);
    assert.ok(!sqls.some((s) => s.includes("FROM threads t") && s.includes("merged")), "filtered driving SQL must not touch merged");

    sqls.length = 0;
    const zeroRes = store.searchChatList(null, null, 5, "findable", { project: "missing" });
    assert.equal(zeroRes.total, 0);
    assert.ok(!sqls.some((s) => s.includes("merged")), "zero-candidate filtered search must not touch merged");
  } finally {
    Object.defineProperty(store, "db", { value: db, configurable: true });
    store.close();
  }
});

for (const reader of [false, true]) {
  test(`empty search counts every match but reads details only on the page (reader ${reader})`,
    { skip: reader ? readerSkip(binary, "the reader is not built here") : false }, async () => {
    const data = mkdtempSync(join(tmpdir(), "chat-page-"));
    const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
    const db = store.db;
    const program = reader ? readersOf(data, binary) : null;
    const page = async (filter: ChatListFilter, limit = 2): Promise<RecentChatList> => {
      if (!program) return store.searchChatList("here", "here", limit, "", filter);
      return JSON.parse(await program.read("searchChatList", { ws: "here", home: "here", query: "", limit, ...filter }, "en"));
    };
    try {
      for (const key of ["live", "archived", "away", "outside"]) {
        store.insertSession({ key, connect: "ember", runtime: "claude", profile: "cc", workspace: "/work",
          token: key, createdAt: 1, lastActiveAt: 1, ws: key === "away" ? "there" : "here" });
      }
      db.exec("UPDATE sessions SET archived_at = 0 WHERE key = 'archived'");
      for (let id = 1; id <= 60; id++) {
        const t = store.openThread("ember", "CHAT", String(id), `chat ${id}`, null).id;
        store.joinThread(t, id === 1 ? "outside" : id === 58 ? "archived" : "live", "ember");
        if (id === 56) store.joinThread(t, "away", "ember");
        db.prepare(`UPDATE threads SET created_at = 10, home = ?, project = ?, hidden_at = ? WHERE id = ?`)
          .run(id === 60 ? "away" : id >= 58 ? "archived" : null, id === 56 ? "" : id === 55 ? "项目" : null, id === 57 ? 0 : null, t);
      }
      // All four sort keys tie except id. 59's archived home isn't a member. 60's home wins over its local member.
      const ids = (r: RecentChatList) => r.threads.map((t) => t.thread.id);
      const active = { archived: false, project: "" };
      const first = await page(active);
      assert.equal(first.total, 56);
      assert.deepEqual(ids(first), [59, 56]);
      assert.deepEqual(first.sessions.map((s) => s.key).sort(), ["away", "live"]);
      assert.deepEqual(ids(await page({ archived: true })), [58, 57]);
      assert.deepEqual(ids(await page({ project: "项目" })), [55]);
      assert.deepEqual(ids(await page({ ...active, offset: 55 })), [1]);
      assert.deepEqual(await page(active, 0), { threads: [], sessions: [], total: 0 });

      // Either reading the off-page wide row or encoding its member in JSON would fail. Check both traps independently.
      db.exec("ALTER TABLE threads ADD COLUMN probe AS (CASE WHEN id = 1 THEN abs(-9223372036854775808) END)");
      assert.throws(() => db.prepare("SELECT * FROM threads WHERE id = 1").get(), /overflow/);
      assert.deepEqual(ids(await page({ ...active, offset: 1 })), [56, 54]);
      db.exec("ALTER TABLE threads DROP COLUMN probe");
      db.exec("UPDATE sessions SET title = x'FF' WHERE key = 'outside'");
      assert.throws(() => db.prepare("SELECT json_object('title', title) FROM sessions WHERE key = 'outside'").get(), /BLOB/);
      assert.deepEqual(await page(active), first);
      if (program) {
        // peer_chat_list always supplies the optional keys, unlike the Node hub.
        const raw = await program.read("searchChatList", { ws: "here", home: "here", query: "", limit: 2,
          offset: 1, model: "", createdBy: "", project: null, archived: null }, "en");
        assert.deepEqual(ids(JSON.parse(raw)), [58, 57]);
      }
      assert.deepEqual(await page({ ...active, offset: 99 }), { threads: [], sessions: [], total: 56 });
      assert.deepEqual(await page({ project: "absent" }), { threads: [], sessions: [], total: 0 });
      db.exec("UPDATE sessions SET title = NULL WHERE key = 'outside'");
      db.exec("ALTER TABLE threads RENAME COLUMN project TO old_project");
      assert.equal((await page(active)).total, 57);
    } finally {
      program?.close();
      store.close();
      rmSync(data, { recursive: true, force: true });
    }
  });
}

test("nonstandard page arguments keep the original search and its coercions", () => {
  const store = Store.open(":memory:");
  const db = store.db;
  try {
    const inputs: [unknown, unknown][] = [
      ...[-1, 1.5, 501, Infinity, NaN, "2", ""].map((limit): [unknown, unknown] => [limit, {}]),
      ...[-1, 1.5, 2 ** 32, Infinity, NaN, "2", ""].map((offset): [unknown, unknown] => [2, { offset }]),
      [2, { archived: "true" }], [2, { project: null }], [2, { model: 2 }], [2, { createdBy: 1 }],
    ];
    for (const [limit, filter] of inputs) {
      const seen: string[] = [];
      const instrumented = new Proxy(db, {
        get(target, property) {
          if (property === "prepare") return (sql: string) => { seen.push(sql); return target.prepare(sql); };
          return Reflect.get(target, property, target);
        },
      });
      searchChats(instrumented, null, null, limit as number, "", () => null, undefined, filter as ChatListFilter);
      // A filter SQL cannot take as the page read does is applied to the whole rows, as before.
      const f = filter as ChatListFilter;
      assert.deepEqual(seen, [f.archived !== undefined || f.project !== undefined ? SEARCH_SCAN_LIST_WIDE : searchScan(false, false, "none", "none", false)]);
    }
  } finally { store.close(); }
});

for (const reader of [false, true]) test(`chat filters agree with the original predicates (reader ${reader})`,
  { skip: reader ? readerSkip(binary, "the reader is not built here") : false }, async () => {
  const data = mkdtempSync(join(tmpdir(), "chat-filters-"));
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const db = store.db;
  const program = reader ? readersOf(data, binary) : null;
  const ids = async (ws: string | null, query: string, filter: ChatListFilter) => {
    const result: RecentChatList = program
      ? JSON.parse(await program.read("searchChatList", { ws, home: "home", query, limit: 50, ...filter }, "en"))
      : store.searchChatList(ws, "home", 50, query, filter);
    assert.equal(result.total, result.threads.length);
    return result.threads.map(t => t.thread.id);
  };
  try {
    for (const key of ["live", "past", "away"]) {
      store.insertSession({ key, connect: "ember", runtime: "claude", profile: "cc", workspace: "/work",
        token: key, createdAt: 1, lastActiveAt: 1, ws: key === "away" ? "other" : "home" });
    }
    // TEXT affinity would turn the integer into a string before either predicate could read it.
    db.exec(`UPDATE sessions SET archived_at=0 WHERE key='past';
      DROP INDEX threads_project;
      ALTER TABLE threads RENAME COLUMN project TO old_project;
      ALTER TABLE threads ADD COLUMN project;
      CREATE INDEX threads_project ON threads(project,id) WHERE project IS NOT NULL AND project != '';`);
    for (const [i, home] of ["live", "missing", "past", null, "live", "past", "away"].entries()) {
      const id = store.openThread("ember", "CHAT", String(i), "needle", null).id;
      if (home && i !== 2 && i !== 1) store.joinThread(id, home, "ember");
      db.prepare("UPDATE threads SET home=?, created_at=?, hidden_at=?, project=? WHERE id=?")
        .run(home, id, i === 4 ? 0 : null, [null, "", null, "123", "target", "target", "target"][i]!, id);
    }
    db.exec("UPDATE threads SET project=123 WHERE id=3");
    assert.equal(db.prepare("SELECT typeof(project) AS t FROM threads WHERE id=3").get()?.t, "integer");
    for (const query of ["", "needle"]) {
      assert.deepEqual(await ids(null, query, { archived: false }), [7, 4, 3, 2, 1]);
      assert.deepEqual(await ids(null, query, { archived: true }), [6, 5]);
      assert.deepEqual(await ids(null, query, { project: "" }), [3, 2, 1]);
      assert.deepEqual(await ids(null, query, { project: "123" }), [4]);
      for (const ws of [null, "home", "other"]) {
        for (const project of [undefined, "", "123", "target"]) {
          for (const archived of [undefined, false, true]) {
            const args: (string | number | null)[] = [ws, "home"];
            if (project !== undefined) args.push(project);
            if (archived !== undefined) args.push(Number(archived));
            const original = searchScan(false, false, project !== undefined, archived !== undefined);
            const expected = db.prepare(original + " ORDER BY t.id DESC").all(...args).map(r => r.id);
            assert.deepEqual(await ids(ws, query, { project, archived }), expected);
          }
        }
      }
    }
    db.exec("DROP INDEX threads_project");
    for (const query of ["", "needle"]) assert.deepEqual(await ids(null, query, { project: "target" }), [7, 6, 5]);
    db.exec("ALTER TABLE threads RENAME COLUMN hidden_at TO old_hidden_at");
    for (const query of ["", "needle"]) assert.deepEqual(await ids(null, query, { archived: false }), [7, 5, 4, 3, 2, 1]);
    db.exec("ALTER TABLE threads RENAME COLUMN project TO missing_project");
    for (const query of ["", "needle"]) assert.deepEqual(await ids(null, query, { project: "target" }), []);
  } finally {
    program?.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("chat search seeks the project at 1x, 3x and 10x unrelated threads", () => {
  const data = mkdtempSync(join(tmpdir(), "chat-project-"));
  const path = join(data, "stillfail.db");
  const store = Store.open(path, join(data, "archive"));
  const db = store.db;
  try {
    const capture = (ws: string | null, query: string, filter: ChatListFilter) => {
      const statements: string[] = [];
      const observed = new Proxy(db, {
        get(target, key) {
          if (key === "prepare") return (sql: string) => { statements.push(sql); return target.prepare(sql); };
          return Reflect.get(target, key, target);
        },
      });
      searchChats(observed, ws, "home", 10, query, () => null, undefined, filter);
      const sql = statements[0];
      const params: (string | number | null)[] = ws !== null ? [ws, "home"] : [];
      if (filter.project) params.push(filter.project);
      if (!query) params.push(10, 0);
      const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all(...params).map(row => String(row.detail));
      if (filter.project) {
        assert.ok(plan.includes("SEARCH t USING INDEX threads_project (project=?)"), plan.join("\n"));
        assert.ok(!plan.some(line => /^SCAN t(\s|$)/.test(line)), plan.join("\n"));
      } else {
        assert.equal(plan.filter(line => line.startsWith("CORRELATED")).length, 2, plan.join("\n"));
      }
      return [sql, params];
    };
    capture(null, "", { archived: false });
    const queries = [
      capture(null, "", { project: "target" }),
      capture("home", "", { project: "target", archived: false }),
      capture(null, "target", { project: "target", archived: false }),
    ];
    // node:sqlite has no progress handler. Step the captured statements on the same file.
    const samples = [100, 300, 1000].map(noise => {
      db.prepare(`WITH RECURSIVE x(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM x WHERE i<?)
        INSERT OR IGNORE INTO threads(id,surface,channel,thread_ts,created_at,title,project,hidden_at)
        SELECT i,'ember','CHAT',i,i,'target',CASE WHEN i<=10 THEN 'target' ELSE 'other' END,CASE WHEN i>10 THEN 1 END FROM x`).run(noise + 10);
      return JSON.parse(execFileSync("python3", ["-c", `
import json, sqlite3, sys
db = sqlite3.connect(sys.argv[1])
samples = []
def step():
    global steps
    steps += 1
for sql, args in json.load(sys.stdin):
    db.execute(sql, args).fetchall()
    steps = 0
    db.set_progress_handler(step, 1)
    rows = db.execute(sql, args).fetchall()
    db.set_progress_handler(None, 0)
    assert len(rows) == 10 and steps > 0
    samples.append(steps)
print(json.dumps(samples))
`, path], { input: JSON.stringify(queries), encoding: "utf8" }));
    });
    assert.deepEqual(samples[1], samples[0]);
    assert.deepEqual(samples[2], samples[0]);
  } finally {
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});
