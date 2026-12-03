// `chat_tag`, `chat_agent` and `chat.project` on real SQLite (`node:sqlite`), Pion's `store::open_account_db` against
// `client/core-ts/src/db/schema.ts` `ensureChatColumns`: the same table, indexes and triggers whichever core made them
// (neither makes the other's again), an old Pion database migrated once (its rows derived, `chat_tag` filled), nothing
// written at the next open, and the triggers keeping both as records change.
//
//   PIONC=<pionc> node --test pion/client-core/test/schema-chat-tag.test.mjs

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { MIGRATIONS, ensureChatColumns, ensureLogBytes, migrate } from "../../../client/core-ts/src/db/schema.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const pioncBin = process.env.PIONC || path.join(os.homedir(), ".pion/bin/pionc");

function nodeSql(file) {
  const db = new DatabaseSync(file);
  return {
    raw: db,
    exec: (sql) => db.exec(sql),
    run: (sql, params = []) => Number(db.prepare(sql).run(...params).changes ?? 0),
    all: (sql, params = []) => {
      const s = db.prepare(sql);
      s.setReturnArrays(true);
      return s.all(...params);
    },
    close: () => db.close(),
  };
}

// `parity_cli`, its `sql.*` asks answered by the database given to `call`.
class Pion {
  constructor(bin) {
    this.proc = spawn(bin, [], { stdio: ["pipe", "pipe", "pipe"] });
    this.buf = "";
    this.waiting = [];
    this.sql = null;
    this.ran = [];
    this.proc.stdout.on("data", (chunk) => {
      this.buf += chunk.toString("utf8");
      for (let nl; (nl = this.buf.indexOf("\n")) >= 0; ) {
        const msg = JSON.parse(this.buf.slice(0, nl));
        this.buf = this.buf.slice(nl + 1);
        if ("sqlReq" in msg) this.#answer(msg.sqlReq);
        else this.waiting.shift()(msg);
      }
    });
  }

  #answer({ op, args }) {
    const reply = (o) => this.proc.stdin.write(`${JSON.stringify(o)}\n`);
    try {
      if (op === "sql.open") return reply({ ok: { id: 1 } });
      if (op === "sql.close") return reply({ ok: null });
      if (op === "sql.inTransaction") return reply({ ok: this.sql.raw.isTransaction });
      this.ran.push(args.sql);
      if (op === "sql.exec") return reply({ ok: (this.sql.exec(args.sql), null) });
      if (op === "sql.run") return reply({ ok: this.sql.run(args.sql, args.params ?? []) });
      if (op === "sql.all") return reply({ ok: this.sql.all(args.sql, args.params ?? []) });
      reply({ err: `unsupported ${op}` });
    } catch (e) {
      reply({ err: String(e?.message ?? e) });
    }
  }

  // `store::open_account_db` on `sql`; the statements it ran.
  async open(sql) {
    this.sql = sql;
    this.ran = [];
    const resp = await new Promise((resolve) => {
      this.waiting.push(resolve);
      this.proc.stdin.write(`${JSON.stringify({ op: "l5real.initPionDb", args: {} })}\n`);
    });
    this.sql = null;
    if ("err" in resp) throw new Error(resp.err);
    assert.equal(resp.ok.readOnly, false);
    return this.ran;
  }

  // Another of `parity_cli`'s ops on `sql`.
  async call(sql, op, args) {
    this.sql = sql;
    const resp = await new Promise((resolve) => {
      this.waiting.push(resolve);
      this.proc.stdin.write(`${JSON.stringify({ op, args })}\n`);
    });
    this.sql = null;
    if ("err" in resp) throw new Error(resp.err);
    return resp.ok;
  }

  close() {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

const num = (v) => (typeof v === "bigint" ? Number(v) : v);
const spaced = (s) => s.replace(/\s+/g, " ").trim();
const NAMES = [
  "chat_tag", "chat_tag_window", "chat_tag_station", "chat_tag_row", "chat_project", "chat_tag_put", "chat_tag_set", "chat_tag_drop", "chat_made_set",
  "chat_agent", "chat_agent_row", "chat_agent_put", "chat_agent_set", "chat_agent_drop",
];
const madeOf = (sql) =>
  Object.fromEntries(
    sql.all(`SELECT name, sql FROM sqlite_master WHERE name IN (${NAMES.map(() => "?").join(", ")})`, NAMES).map(([n, s]) => [n, spaced(String(s))]),
  );
const columns = (sql, table) => sql.all(`PRAGMA table_info(${table})`).map((r) => String(r[1]));
const agents = (sql) => sql.all("SELECT session, id FROM chat_agent ORDER BY session, id").map((r) => r.map(num));
const tags = (sql) => sql.all("SELECT tag, station, id, project, hidden FROM chat_tag ORDER BY tag, id").map((r) => r.map(num));
const derive = () => ({ state: null, watched: false });
const writes = (ran) => ran.filter((s) => !/^\s*(SELECT|PRAGMA (user_version|table_info)\b)/i.test(s) || /^PRAGMA user_version\s*=/.test(s));

let pion;
let bin;
let dir;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-chat-tag-"));
  bin = path.join(dir, "parity_cli");
  execFileSync(pioncBin, ["build", "-o", bin, "pion/client-core/packages/parity_cli"], { cwd: repoRoot, stdio: "inherit" });
  pion = new Pion(bin);
});
after(() => {
  pion?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const putChat = (sql, id, json, extra = "") =>
  sql.run(`INSERT OR REPLACE INTO chat (station, id, archived, ord, last_active, mine, json${extra ? ", " + extra : ""}) VALUES ('ws/st', ?, 0, 1, 5, 1, ?${extra ? ", 3" : ""})`, [id, JSON.stringify(json)]);

test("chat_tag, its indexes and triggers, and chat_project are the same whichever core made them", async () => {
  const ts = nodeSql(path.join(dir, "ts.db"));
  migrate(ts);
  ensureChatColumns(ts, derive);
  const tsMade = madeOf(ts);
  assert.deepEqual(Object.keys(tsMade).sort(), [...NAMES].sort());

  const pn = nodeSql(path.join(dir, "pion.db"));
  await pion.open(pn);
  assert.deepEqual(madeOf(pn), tsMade, "Pion makes what schema.ts makes");
  for (const c of ["state", "watched", "made", "hidden", "led", "title", "archived_mark", "archived_at", "project"]) assert.ok(columns(pn, "chat").includes(c), `chat.${c}`);
  assert.deepEqual(columns(pn, "chat_tag"), columns(ts, "chat_tag"));

  // Pion opening schema.ts's database writes nothing; schema.ts opening Pion's makes none of these again.
  const ranOnTs = await pion.open(ts);
  assert.deepEqual(writes(ranOnTs).filter((s) => /chat_tag|chat_agent|chat_made_set|ALTER TABLE chat/.test(s)), [], "nothing of chat_tag or chat_agent made again on schema.ts's database");
  assert.deepEqual(madeOf(ts), tsMade);
  ensureChatColumns(pn, derive);
  assert.deepEqual(madeOf(pn), tsMade);
  ts.close();
  pn.close();
});

test("an old Pion database migrates once: columns added, rows derived, chat_tag filled; the next open writes nothing", async () => {
  const sql = nodeSql(path.join(dir, "old.db"));
  // What Pion made before: migration 0 (the same as schema.ts's), with `core_runtime`'s typed `hidden`, `led`, `watched`.
  sql.exec(MIGRATIONS[0]);
  sql.exec("PRAGMA user_version = 1");
  for (const c of ["hidden", "led", "watched"]) sql.exec(`ALTER TABLE chat ADD COLUMN ${c} INTEGER NOT NULL DEFAULT 0`);
  putChat(sql, "c1", { tags: ["red", "blue", "red", "", 7], project: "Alpha", hidden: true });
  putChat(sql, "c2", { tags: "red", project: 3 });
  putChat(sql, "c3", { title: "T", archived: { at: 9 }, agents: [{ key: "s-a" }, { key: "s-b" }, { key: 4 }, "s-c"] });

  await pion.open(sql);
  assert.deepEqual(agents(sql), [["s-a", "c3"], ["s-b", "c3"]], "chat_agent of every agent's text key, once");
  const cols = columns(sql, "chat");
  for (const c of ["state", "watched", "made", "hidden", "led", "title", "archived_mark", "archived_at", "project"]) assert.ok(cols.includes(c), `chat.${c}`);
  assert.equal(cols.filter((c) => c === "hidden").length, 1, "hidden kept, not added twice");
  const rows = sql.all("SELECT id, project, hidden, title, archived_mark, archived_at, made FROM chat ORDER BY id").map((r) => r.map(num));
  assert.deepEqual(rows, [
    ["c1", "Alpha", 1, null, 0, null, null],
    ["c2", null, 0, null, 0, null, null],
    ["c3", null, 0, "T", 1, 9, null],
  ], "derived as schema.ts CHAT_COLUMNS; made left for the TypeScript core");
  assert.deepEqual(tags(sql), [
    ["blue", "ws/st", "c1", "Alpha", 1],
    ["red", "ws/st", "c1", "Alpha", 1],
  ], "chat_tag of every text tag, once");

  // The next open: no write at all.
  const ran = await pion.open(sql);
  assert.deepEqual(writes(ran).filter((s) => !/^(BEGIN|COMMIT)/.test(s) && !/IF NOT EXISTS/.test(s) && !/^PRAGMA user_version/.test(s)), [], "nothing written at the next open");
  assert.equal(ran.filter((s) => /chat_tag|chat_agent|ALTER TABLE/.test(s) && !/^\s*SELECT|^PRAGMA/.test(s)).length, 0);
  sql.close();
});

test("the triggers keep chat_tag, chat_agent and the columns made of the JSON as Pion and schema.ts write records", async () => {
  const sql = nodeSql(path.join(dir, "live.db"));
  await pion.open(sql);
  // As Pion's station events put a chat (INSERT OR REPLACE, `made` not said).
  putChat(sql, "c1", { tags: ["a"], project: "P" });
  assert.deepEqual(tags(sql), [["a", "ws/st", "c1", null, 0]], "put: tagged (project derived only on update or by schema.ts)");
  // Its JSON changed in place (`made` the same): columns made again of it, chat_tag with them.
  sql.run("UPDATE chat SET json = ? WHERE id = 'c1'", [JSON.stringify({ tags: ["a", "b"], project: "Q", hidden: true })]);
  assert.deepEqual(sql.all("SELECT project, hidden FROM chat WHERE id = 'c1'").map((r) => r.map(num)), [["Q", 1]]);
  assert.deepEqual(tags(sql), [
    ["a", "ws/st", "c1", "Q", 1],
    ["b", "ws/st", "c1", "Q", 1],
  ]);
  // A column alone changed: chat_tag follows.
  sql.run("UPDATE chat SET last_active = 9, unread = 1 WHERE id = 'c1'");
  assert.deepEqual(sql.all("SELECT DISTINCT last_active, unread FROM chat_tag").map((r) => r.map(Number)), [[9, 1]]);
  // Its agents changed: chat_agent follows, those taken out gone.
  sql.run("UPDATE chat SET json = ? WHERE id = 'c1'", [JSON.stringify({ tags: ["a", "b"], project: "Q", hidden: true, agents: [{ key: "s-1" }, { key: "s-2" }] })]);
  assert.deepEqual(agents(sql), [["s-1", "c1"], ["s-2", "c1"]]);
  sql.run("UPDATE chat SET json = ? WHERE id = 'c1'", [JSON.stringify({ tags: ["a", "b"], project: "Q", hidden: true, agents: [{ key: "s-2" }] })]);
  assert.deepEqual(agents(sql), [["s-2", "c1"]]);
  // Deleted: gone from chat_tag and chat_agent.
  sql.run("DELETE FROM chat WHERE id = 'c1'");
  assert.deepEqual(tags(sql), []);
  assert.deepEqual(agents(sql), []);
  // schema.ts opening it after: nothing of chat_tag made again, a row put since derived by it.
  putChat(sql, "c2", { tags: ["z"], project: "R" });
  const before = madeOf(sql);
  ensureChatColumns(sql, derive);
  assert.deepEqual(madeOf(sql), before);
  assert.deepEqual(sql.all("SELECT project, made FROM chat WHERE id = 'c2'").map((r) => r.map(num)), [["R", 3]]);
  sql.close();
});

// The transcripts' room (`store`'s `transcript_room.pion` against `schema.ts` `ensureLogBytes` and `kept-cache.ts` /
// `logs.ts`): `log_bytes`, `log_bytes_done` and their eight triggers the same whichever core made them (neither makes
// the other's again, so neither lets the other's counts go), each station's logs counted once, the triggers keeping the
// counts as rows come, change and go, the least recently used first, and one let go of alone.
const ROOM = ["log_bytes", "log_bytes_done", ...["entry", "transcript"].flatMap((t) => ["was", "put", "set", "drop"].map((w) => `log_bytes_${t}_${w}`))];
const roomOf = (sql) =>
  Object.fromEntries(sql.all(`SELECT name, sql FROM sqlite_master WHERE name IN (${ROOM.map(() => "?").join(", ")})`, ROOM).map(([n, s]) => [n, spaced(String(s))]));
const putT = (sql, st, session, i, json) => sql.run("INSERT OR REPLACE INTO transcript (station, session, i, json) VALUES (?, ?, ?, ?)", [st, session, i, JSON.stringify(json)]);
const counts = (sql) => sql.all("SELECT tbl, station, id, bytes FROM log_bytes ORDER BY tbl, station, id").map((r) => r.map(num));
const summed = (sql) => sql.all("SELECT 'transcript', station, session, sum(length(json)) FROM transcript GROUP BY station, session ORDER BY station, session").map((r) => r.map(num));

test("log_bytes, log_bytes_done and their triggers are the same whichever core made them, and neither lets the other's counts go", async () => {
  const ts = nodeSql(path.join(dir, "room-ts.db"));
  migrate(ts);
  ensureLogBytes(ts);
  const tsMade = roomOf(ts);
  assert.deepEqual(Object.keys(tsMade).sort(), [...ROOM].sort());
  const pn = nodeSql(path.join(dir, "room-pion.db"));
  await pion.open(pn);
  assert.deepEqual(roomOf(pn), tsMade, "Pion makes what schema.ts makes");
  // (counts kept: each opening the other's leaves them)
  ts.run("INSERT INTO log_bytes_done (tbl, station) VALUES ('transcript', '')");
  const ranOnTs = await pion.open(ts);
  assert.deepEqual(writes(ranOnTs).filter((s) => /log_bytes/.test(s)), [], "nothing of log_bytes written on schema.ts's database");
  assert.equal(ts.all("SELECT count(*) FROM log_bytes_done").map((r) => num(r[0]))[0], 1, "schema.ts's counts kept");
  pn.run("INSERT INTO log_bytes_done (tbl, station) VALUES ('entry', '')");
  ensureLogBytes(pn);
  assert.equal(pn.all("SELECT count(*) FROM log_bytes_done").map((r) => num(r[0]))[0], 1, "Pion's counts kept");
  // A trigger not this core's: made again, every count let go to be counted anew.
  pn.exec("DROP TRIGGER log_bytes_transcript_put; CREATE TRIGGER log_bytes_transcript_put AFTER INSERT ON transcript BEGIN SELECT 1; END");
  await pion.open(pn);
  assert.deepEqual(roomOf(pn), tsMade, "made again as schema.ts makes it");
  assert.equal(pn.all("SELECT count(*) FROM log_bytes_done").map((r) => num(r[0]))[0], 0, "its counts let go");
  ts.close();
  pn.close();
});

test("the transcripts' room: counted once each station, kept by the triggers, least recently used first, one let go of alone", async () => {
  const sql = nodeSql(path.join(dir, "room.db"));
  await pion.open(sql);
  putT(sql, "w/a", "s1", 0, { kind: "assistant", text: "x".repeat(300) });
  putT(sql, "w/a", "s1", 1, { kind: "assistant", text: "早上好" });
  putT(sql, "w/a", "s2", 0, { kind: "user", text: "y".repeat(50) });
  putT(sql, "w/b", "s3", 0, { kind: "user", text: "z" });
  assert.deepEqual(counts(sql), [], "nothing counted before a station is");
  const first = await pion.call(sql, "l5real.room", { what: "count" });
  assert.equal(first.steps, 4, "two tables, each of its stations then all of them: entry once, transcript's two stations and all");
  assert.deepEqual(counts(sql).filter((r) => r[0] === "transcript"), summed(sql), "each transcript's count its rows' JSON");
  assert.equal(first.used, summed(sql).reduce((a, r) => a + r[3], 0), "what they take, of the counts");
  // the triggers keep them: one replaced, one added, one changed, one deleted
  putT(sql, "w/a", "s1", 1, { kind: "assistant", text: "replaced" });
  putT(sql, "w/b", "s3", 1, { kind: "user", text: "more" });
  sql.run("UPDATE transcript SET json = ? WHERE station = 'w/a' AND session = 's2' AND i = 0", [JSON.stringify({ t: 1 })]);
  sql.run("DELETE FROM transcript WHERE station = 'w/b' AND session = 's3' AND i = 0");
  assert.deepEqual(counts(sql).filter((r) => r[0] === "transcript"), summed(sql), "kept by the triggers");
  const again = await pion.call(sql, "l5real.room", { what: "count" });
  assert.equal(again.steps, 0, "counted once");
  // least recently used: last opened here or last active, whichever later
  sql.run("INSERT INTO log_use (kind, station, id, opened, evicted) VALUES ('transcript', 'w/a', 's1', 50, 0)");
  sql.run("INSERT INTO session (station, key, listed, ord, last_active) VALUES ('w/a', 's2', 1, 0, 90)");
  sql.run("INSERT INTO session (station, key, listed, ord, last_active) VALUES ('w/b', 's3', 1, 0, 10)");
  assert.deepEqual(await pion.call(sql, "l5real.room", { what: "byUse", limit: 10 }), [["w/b", "s3"], ["w/a", "s1"], ["w/a", "s2"]]);
  assert.deepEqual(await pion.call(sql, "l5real.room", { what: "byUse", limit: 1 }), [["w/b", "s3"]]);
  // one let go of: its rows and its count gone, marked so, every other kept
  assert.equal(await pion.call(sql, "l5real.room", { what: "evict", station: "w/a", session: "s1" }), 0);
  assert.deepEqual(sql.all("SELECT count(*) FROM transcript WHERE session = 's1'").map((r) => num(r[0])), [0]);
  assert.deepEqual(sql.all("SELECT evicted, opened FROM log_use WHERE id = 's1'").map((r) => r.map(num)), [[1, 50]]);
  assert.deepEqual(counts(sql).filter((r) => r[0] === "transcript"), summed(sql));
  assert.equal(summed(sql).length, 2);
  sql.close();
});

// What a station's history has yet to bring (`store`'s `history_reads.pion` against `client/core-ts/src/db/sessions-threads.ts`
// on the same real database): the threads brought first (its latest, those unread, those pinned) and every other,
// those behind, the sessions at work last and every other, and which of their details are to be read again.
test("the history's reads: the same threads, sessions and details whichever core asks", async () => {
  const { SessionsThreadsStore } = await import("../../../client/core-ts/src/db/sessions-threads.ts");
  const sql = nodeSql(path.join(dir, "history.db"));
  await pion.open(sql);
  const ts = new SessionsThreadsStore({ sql }, {});
  const st = "w/a";
  const thread = (id, sortAt, last, unread, listed = 1) =>
    sql.run("INSERT INTO thread (station, id, listed, last, read, unread, sort_at, created_at, json) VALUES (?, ?, ?, ?, 0, ?, ?, ?, '{}')", [st, id, listed, last, unread, sortAt, sortAt]);
  for (let id = 1; id <= 30; id++) thread(id, 1000 + id, id % 3 === 0 ? 4 : 0, 0);
  thread(31, 10, 2, 5); // old, but unread
  thread(32, 11, 1, 0); // old, but pinned
  thread(33, 5000, 9, 0, 0); // not listed
  putChat(sql, "c32", { id: "c32", thread: 32 });
  sql.run("UPDATE chat SET station = ?, thread = 32, pinned_at = 3 WHERE id = 'c32'", [st]);
  sql.run("INSERT INTO entry (station, thread, n, json) VALUES (?, 30, 4, '{}'), (?, 27, 2, '{}')", [st, st]);
  const h = (what, args) => pion.call(sql, "l5real.history", { what, station: st, ...args });
  for (const first of [0, 5, 20, 40]) {
    assert.deepEqual(await h("threadIds", { first, older: false }), ts.threadIds(st, first), `first ${first}`);
    assert.deepEqual(await h("threadIds", { first, older: true }), ts.threadIds(st, first, true), `older ${first}`);
    assert.deepEqual((await h("threadsBehind", { first })).sort((a, b) => a - b), ts.threadsBehind(st, first).sort((a, b) => a - b), `behind ${first}`);
  }
  assert.ok((await h("threadIds", { first: 20, older: false })).includes(31), "an unread one first");
  assert.ok((await h("threadIds", { first: 20, older: false })).includes(32), "a pinned one first");
  assert.ok(!(await h("threadIds", { first: 20, older: true })).includes(33), "one not listed in neither");
  assert.equal(await h("threadLast", { thread: 30 }), ts.threadLast(st, 30));
  assert.equal(await h("threadLast", { thread: 99 }), 0);
  const session = (key, lastActive, ord, summary, detail) =>
    sql.run("INSERT INTO session (station, key, listed, ord, last_active, summary, detail) VALUES (?, ?, 1, ?, ?, ?, ?)", [st, key, ord, lastActive, summary === undefined ? null : JSON.stringify(summary), detail === undefined ? null : JSON.stringify(detail)]);
  const turn = { kind: "chat", outcome: "done", startedAt: 1, endedAt: 2 };
  session("none", 50, 0, { turns: 1, lastTurn: turn });
  session("same", 40, 1, { turns: 1, lastTurn: turn }, { turns: [turn] });
  session("moved", 30, 2, { turns: 2, lastTurn: { ...turn, endedAt: 9 } }, { turns: [turn] });
  session("counted", 20, 3, { turns: 2, workMs: null, lastTurn: { ...turn, endedAt: 9 } }, { turns: [turn] });
  session("empty", null, 4, { turns: 0, lastTurn: null }, { turns: [] });
  session("nolast", 10, 5, { turns: 1 }, { turns: [turn] });
  session("fresh", 8, 6, { turns: 0 });
  session("ended", 7, 7, { turns: 1, lastTurn: { ...turn, endedAt: 9 } }, { turns: [turn] });
  sql.run("INSERT INTO session (station, key, listed, ord, last_active) VALUES (?, 'gone', 0, 9, 99)", [st]);
  for (const first of [0, 2, 20]) {
    assert.deepEqual(await h("sessionKeys", { first, older: false }), ts.sessionKeys(st, first), `sessions first ${first}`);
    assert.deepEqual(await h("sessionKeys", { first, older: true }), ts.sessionKeys(st, first, true), `sessions older ${first}`);
  }
  const keys = ["none", "same", "moved", "counted", "empty", "nolast", "fresh", "ended", "gone"];
  const read = await h("sessionsToRead", { keys });
  assert.deepEqual(read, ts.sessionsToRead(st, keys));
  assert.deepEqual(read, [["none", true], ["same", false], ["moved", true], ["counted", false], ["empty", false], ["nolast", true], ["fresh", true], ["ended", true]]);
  assert.deepEqual(await h("sessionsToRead", { keys: [] }), []);
  sql.close();
});
