import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";

const AT = 1_790_000_000_000;
const PAGE = 50;
const LENGTH = 10 * PAGE;

function row(id, at) {
  return { id, title: id, session: "s-" + id, lastActiveAt: at, archived: { at, by: "lin@example.com" } };
}

function seedPages(rows) {
  const pages = [];
  for (let i = 0; i < rows.length; i += PAGE) pages.push(rows.slice(i, i + PAGE));
  return pages;
}

function respondPages(station, pages, inspect = () => {}) {
  let requested = 0;
  station.archive = async (cursor) => {
    const page = requested++;
    const previous = pages[page - 1]?.at(-1);
    assert.equal(cursor, previous ? `${previous.archived.at}:${previous.id}` : "", "each cursor is fetched once and in order");
    await inspect(page);
    const rows = pages[page];
    const last = rows.at(-1);
    return { rows, next: page < pages.length - 1 ? `${last.archived.at}:${last.id}` : null };
  };
  return () => requested;
}

export function registerArchiveTest({ Loopback, Core, signedIn, onAbort, STATION_ID, WS, BUILD, viewOf }) {
  test("live contract: archive pages keep ordinal order and touch only page rows on real SQLite", { timeout: 30_000 }, async t => {
    const station = await new Loopback().listen();
    station.cloudDown = true;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-archive-"));
    signedIn(dir, station);

    let core;
    t.after(async () => {
      if (core && !core.exitError) await core.stop();
      await station.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const address = WS + "/" + STATION_ID;
    const openDb = () => new DatabaseSync(path.join(dir, "databases", "account-u-live.db"));
    const readIds = (db) => db.prepare("SELECT id, ord FROM chat WHERE station = ? AND archived = 1 ORDER BY ord").all(address);
    let diagnostics;
    const pause = async () => {
      core.proc.stdin.end();
      await core.exited;
      diagnostics.ended = true;
    };
    const start = async (origin) => {
      station.coreGone = undefined;
      core = new Core(dir, origin);
      diagnostics = { step: "archive" };
      onAbort(t, core, station, diagnostics);
      await core.waitFor(m => m.id === 0 && m.auth);
    };
    await start("");
    await pause();
    let db = openDb();
    try {
      db.prepare("INSERT INTO workspace(id,json) VALUES (?,?)").run(WS, JSON.stringify({ id: WS, stations: [{ id: STATION_ID }] }));
      db.exec(`
        CREATE TABLE archive_audit (id TEXT NOT NULL);
        CREATE TRIGGER archive_insert_test AFTER INSERT ON chat WHEN new.archived=1
          BEGIN INSERT INTO archive_audit VALUES (new.id); END;
        CREATE TRIGGER archive_update_test AFTER UPDATE ON chat WHEN new.archived=1
          BEGIN INSERT INTO archive_audit VALUES (new.id); END;
      `);
    } finally { db.close(); }

    const rows = Array.from({ length: LENGTH }, (_, i) => row("r" + String(i).padStart(4, "0"), AT - i * 1_000));
    const pages = seedPages(rows);
    const tieAt = pages[0].at(-1).archived.at;
    const tie = row("tie-on-page-2", tieAt);
    pages[1].unshift(tie);
    let requested = respondPages(station, pages);
    const beginSweep = async (id, limit = PAGE) => {
      station.seen.length = 0;
      await start(station.origin);
      const build = await core.call(5, "client.device", { app: "desktop", build: BUILD });
      assert.ok(!build.error, JSON.stringify(build));
      const connected = await core.call(6, "station.connect", { station: STATION_ID });
      assert.equal(connected.ok?.connecting, true, JSON.stringify(connected));
      // Subscribe after the initial non-resumed stream is open, so it cannot restart our sweep.
      await station.heard(e => e.path === "/chats" || e.path === "/changed/shared");
      core.send({ id, subscribe: { topic: "archive", scope: WS, limit } });
    };
    // (an archive read whole before is not waited on while it is read again: `views/archive.ts` waits only on a station
    // whose archive is not known yet (`listKnown`), or on a search; so a sweep of a known archive is over once its last
    // page was asked and its rows are all held)
    const sweep = async (id, total, pageCount = pages.length, { limit = PAGE, settled = () => true } = {}) => {
      await beginSweep(id, limit);
      await core.waitFor(m => {
        if (m.id !== id) return false;
        let seenTotal, reading;
        for (const msg of core.messages) {
          if (msg.id === id) {
            if ("value" in msg) {
              seenTotal = msg.value.total;
              reading = msg.value.wait?.reading;
            }
            for (const op of msg.delta ?? []) {
              if (op.path.length === 1 && op.path[0] === "total") seenTotal = op.set;
              if (op.path.length === 2 && op.path[0] === "wait" && op.path[1] === "reading") reading = op.set;
            }
          }
          if (msg === m) break;
        }
        return requested() === pageCount && seenTotal === total && reading === false && settled(viewOf(core, id));
      }, "all archived rows");
      assert.equal(requested(), pageCount);
      await pause();
    };
    await sweep(10, LENGTH + 1);

    db = openDb();
    try {
      const stored = readIds(db);
      assert.deepEqual(stored.map(x => x.id), pages.flat().map(x => x.id));
      assert.equal(db.prepare("SELECT count(*) AS n FROM archive_audit").get().n, LENGTH + 1, "exactly one row write per inserted chat");
      const plan = db.prepare("EXPLAIN QUERY PLAN SELECT id, archived_mark FROM chat WHERE station = ? AND archived = 1 AND archived_mark = 1 AND archived_at > ? AND archived_at <= ?").all(address, tieAt, AT);
      assert.ok(plan.some(r => /SEARCH chat USING COVERING INDEX chat_archived_at/.test(r.detail)), JSON.stringify(plan));
      db.exec("DELETE FROM archive_audit");
    } finally { db.close(); }

    const oldTail = pages.at(-1).pop();
    pages[0] = [row("new-top", AT + 1000), ...pages[0].filter(x => x.id !== "r0002")];
    pages[1].push(row("new-tail", pages[1].at(-1).archived.at - 500));
    let checkedBoundary = false;
    requested = respondPages(station, pages, async page => {
      if (page !== 1) return;
      // The next page is held until a second public view observes the already committed first page.
      core.send({ id: 12, subscribe: { topic: "archive", scope: WS, limit: LENGTH + 10 } });
      const reply = await core.waitFor(m => m.id === 12 && m.value, "first page before second reply");
      const current = new Set(reply.value.days.flatMap(d => d.items.map(x => x.id)));
      assert.ok(!current.has("r0002"), "delete strictly above the floor before fetching page two");
      assert.ok(current.has("new-top"), "the inserted row is visible before page two");
      assert.ok(current.has(tie.id), "keep equal-time row until its page arrives");
      assert.ok(current.has(oldTail.id), "keep the untouched tail until the sweep ends");
      core.send({ id: 12, unsubscribe: true });
      checkedBoundary = true;
    });
    const expected = pages.flat().map(x => x.id);
    await sweep(11, expected.length, pages.length, {
      limit: expected.length + 10,
      settled: (view) => {
        const current = new Set(view?.days?.flatMap(d => d.items.map(x => x.id)) ?? []);
        return current.has("new-tail") && !current.has(oldTail.id);
      },
    });
    assert.ok(checkedBoundary);
    db = openDb();
    try {
      const stored = readIds(db);
      assert.deepEqual(stored.map(x => x.id), expected);
      for (let i = 1; i < stored.length; i++) assert.ok(stored[i].ord > stored[i - 1].ord);
      assert.deepEqual(db.prepare("SELECT id FROM archive_audit ORDER BY id").all().map(x => x.id), ["new-tail", "new-top"]);
      db.exec("DELETE FROM archive_audit");
    } finally { db.close(); }

    const more = Array.from({ length: LENGTH }, (_, i) =>
      row("older-" + i, AT - (LENGTH + i) * 1_000));
    const longer = [...pages, ...seedPages(more)];
    requested = respondPages(station, longer);
    await sweep(13, expected.length + more.length, longer.length);
    db = openDb();
    try {
      assert.deepEqual(readIds(db).map(x => x.id), longer.flat().map(x => x.id));
      assert.equal(db.prepare("SELECT count(*) AS n FROM archive_audit").get().n, more.length,
        "twice as many pages write only the newly added rows");
    } finally { db.close(); }

    // Place the middle page's existing final row one representable step past the
    // previous page. Its new leading row needs integer spacing.
    const top = row("precision-top", AT);
    const inserted = row("precision-inserted", AT - 1_000);
    const anchor = row("precision-anchor", AT - 2_000);
    const tail = row("precision-tail", AT - 3_000);
    db = openDb();
    try {
      db.prepare("DELETE FROM chat WHERE station = ? AND archived = 1").run(address);
      const put = db.prepare(`
        INSERT INTO chat(station, archived, id, ord, session, title, last_active, archived_at, archived_mark, json)
        VALUES (?, 1, ?, ?, ?, ?, ?, ?, 1, ?)
      `);
      for (const [r, ord] of [[top, 1], [anchor, 1 + Number.EPSILON], [tail, 2]]) {
        put.run(address, r.id, ord, r.session, r.title, r.lastActiveAt, r.archived.at, JSON.stringify(r));
      }
    } finally { db.close(); }
    const nextPage = Promise.withResolvers();
    const hold = Promise.withResolvers();
    t.after(() => hold.resolve());
    requested = respondPages(station, [[top], [inserted, anchor], [tail]], async page => {
      if (page !== 2) return;
      nextPage.resolve();
      await hold.promise;
    });
    await beginSweep(14);
    const first = await core.waitFor(m => m.id === 14 && m.value, "precision sweep begins");
    // (its archive known, read before: not waited on as it is read again, `views/archive.ts` `listKnown`)
    assert.equal(first.value.wait.reading, false);
    await nextPage.promise;
    await pause();
    hold.resolve();
    assert.equal(requested(), 3);
    db = openDb();
    try {
      const stored = readIds(db);
      assert.deepEqual(stored.map(x => x.id), [top.id, inserted.id, anchor.id, tail.id],
        "precision fallback keeps the next page strictly after the current page");
      assert.ok(stored[2].ord < stored[3].ord, "precision fallback shifts the untouched tail before reading it");
    } finally { db.close(); }
  });

  test("live contract: a chat's links to archived chats ask their station once, many together, and say their agents' makers", { timeout: 60_000 }, async t => {
    const station = await new Loopback().listen();
    station.cloudDown = true;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-linked-"));
    signedIn(dir, station);
    const agent = (runtime, model) => ({ key: runtime + "-1", runtime, model, process: "exited" });
    station.linkedChats = [
      { id: "arch-g", session: "arch-g", title: "G", thread: 41, archived: { at: AT, by: "lin@example.com" }, agents: [agent("agy", "gemini-4-neon")] },
      { id: "arch-o", session: "arch-o", title: "O", thread: 42, archived: { at: AT, by: "lin@example.com" }, agents: [agent("codex", "gpt-6.3-astra")] },
    ];
    const core = new Core(dir, station.origin);
    const state = { step: "connect" };
    onAbort(t, core, station, state);
    try {
      await core.waitFor(m => m.id === 0 && m.auth);
      await core.call(9, "client.device", { app: "desktop", build: BUILD });
      assert.equal((await core.call(1, "station.connect", { station: STATION_ID })).ok?.connecting, true);
      await station.heard(e => e.path === "/events");
      // (a station's notice naming the chat it opened by its code, and an agent's message linking the others)
      station.threadPage = { last: 2, entries: [
        { thread: 1, n: 1, kind: "message", authorKind: "system", author: "station", text: "已创建对话：G", noticeCode: { key: "station.session.opened", args: { chat: "[G](/chats/arch-g)" } }, at: AT },
        { thread: 1, n: 2, kind: "message", authorKind: "agent", author: "s-1", text: "[O](/chats/arch-o) [gone](/chats/arch-none)", at: AT + 1 },
      ] };
      state.step = "open the chat naming them";
      core.send({ id: 10, subscribe: { topic: "chat", station: STATION_ID, thread: 1 } });
      const linked = e => e.path === "/chats" && e.url.searchParams.get("archived") === "1" && e.url.searchParams.getAll("session").length > 0;
      const asked = await station.heard(linked);
      assert.deepEqual(asked.url.searchParams.getAll("session").sort(), ["arch-g", "arch-none", "arch-o"], "one request names every link");
      state.step = "its agents said";
      const chatsOf = () => {
        const out = {};
        for (const m of viewOf(core, 10)?.messages ?? []) for (const c of m.chats ?? []) out[c.href] = c;
        return out;
      };
      await core.waitFor(m => m.id === 10 && chatsOf()["/chats/arch-g"]?.agents && chatsOf()["/chats/arch-o"]?.agents, state.step);
      const chats = chatsOf();
      assert.deepEqual(chats["/chats/arch-g"].agents, [{ runtime: "agy", maker: "gemini" }]);
      assert.deepEqual(chats["/chats/arch-o"].agents, [{ runtime: "codex", maker: "openai" }]);
      assert.equal(chats["/chats/arch-g"].archived, true);
      assert.equal(chats["/chats/arch-none"], undefined, "a chat its station names none of says nothing");
      assert.equal(station.seen.filter(linked).length, 1, "asked once");
    } finally {
      state.ended = true;
      await core.stop();
      await station.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
