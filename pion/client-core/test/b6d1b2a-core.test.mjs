// The Pion core's own cases on real SQLite (`node:sqlite`) of `b6d1b2a-core-tests.mjs`: the accounts' list as a
// workspace's roster, order, roles and words change, workspace marks read by key, the opened chats' cache, a database
// opened read-only, borrowed profiles, minute reads off UTC, a station the cloud takes out; and an old database's
// migration, the indexes left to after the first views, a full disk's burst rolled back, a station not linked yet kept
// apart from the one that is. Each case drives `parity_cli` (`store::open_account_db`, then its ops) over a database
// this host keeps, answering its `sql.*` asks.
//
//   PIONC=<pionc> node --test pion/client-core/test/b6d1b2a-core.test.mjs
//   PION_PARITY_BIN=<parity_cli> node --test ...  (a parity_cli already built, as CI's contract job gives it)

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { registerCoreTests } from "./b6d1b2a-core-tests.mjs";
import { tsMade } from "./ts-core-made.mjs";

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

/// `parity_cli` as a process, its `sql.*` asks answered on the database a call names.
class Pion {
  constructor(bin) {
    this.proc = spawn(bin, [], { stdio: ["pipe", "pipe", "pipe"] });
    this.buf = "";
    this.waiting = [];
    this.sql = null;
    this.ran = [];
    this.proc.stdout.setEncoding("utf8").on("data", (chunk) => {
      this.buf += chunk;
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
      if (op === "sql.begin") {
        if (this.sql.raw.isTransaction) return reply({ err: "refused: in_transaction" });
        this.sql.raw.exec("BEGIN IMMEDIATE");
        return reply({ ok: null });
      }
      if (op === "sql.end") {
        if (this.sql.raw.isTransaction) this.sql.raw.exec(args.commit ? "COMMIT" : "ROLLBACK");
        return reply({ ok: null });
      }
      this.ran.push(args.sql);
      if (op === "sql.exec") return reply({ ok: (this.sql.exec(args.sql), null) });
      if (op === "sql.run") return reply({ ok: this.sql.run(args.sql, args.params ?? []) });
      if (op === "sql.all") return reply({ ok: this.sql.all(args.sql, args.params ?? []) });
      reply({ err: `unsupported ${op}` });
    } catch (e) {
      if (op === "sql.end" && this.sql?.raw?.isTransaction) this.sql.raw.exec("ROLLBACK");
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

/// What of the statements ran wrote (a read and the schema's own looks left out, a version set kept).
const writes = (ran) => ran.filter((s) => !/^\s*(SELECT|PRAGMA (user_version|table_info)\b)/i.test(s) || /^PRAGMA user_version\s*=/.test(s));

let pion;
let dir;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-b6d1b2a-"));
  let bin = process.env.PION_PARITY_BIN;
  if (!bin) {
    bin = path.join(dir, "parity_cli");
    execFileSync(pioncBin, ["build", "-o", bin, "pion/client-core/packages/parity_cli"], { cwd: repoRoot, stdio: "inherit" });
  }
  pion = new Pion(bin);
});
after(() => {
  pion?.close();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

const putChat = (sql, id, json, extra = "") =>
  sql.run(`INSERT OR REPLACE INTO chat (station, id, archived, ord, last_active, mine, json${extra ? ", " + extra : ""}) VALUES ('ws/st', ?, 0, 1, 5, 1, ?${extra ? ", 3" : ""})`, [id, JSON.stringify(json)]);

registerCoreTests((name) => nodeSql(path.join(dir, name)), () => pion, putChat, writes);

// ── What the Pion core does of a database on real SQLite that the cores' cross tests held it to (the TypeScript core's
// own `schema.ts` side gone with it: git show fc6fef1bae:pion/client-core/test/schema-chat-tag.test.mjs) ──

const num = (v) => (typeof v === "bigint" ? Number(v) : v);
const columns = (sql, table) => sql.all(`PRAGMA table_info(${table})`).map((r) => String(r[1]));
const agents = (sql) => sql.all("SELECT session, id FROM chat_agent ORDER BY session, id").map((r) => r.map(num));
const tags = (sql) => sql.all("SELECT tag, station, id, project, hidden FROM chat_tag ORDER BY tag, id").map((r) => r.map(num));
/// The `meta` key a remake of `chat_agent` and `chat_tag` left to after the first views is marked by (schema.ts `CHAT_REMAKE`).
const CHAT_REMAKE = "chat_tag_rebuild";

/// A database with the account's schema, made by `store::open_account_db`.
async function made(name) {
  const sql = nodeSql(path.join(dir, name));
  await pion.open(sql);
  return sql;
}

test("an old Pion database migrates once: columns added, rows derived, chat_tag filled; the next open writes nothing", async () => {
  const sql = nodeSql(path.join(dir, "old.db"));
  // What Pion made before: the first migration (the TypeScript core's `migrate`, `fixtures/ts-core-made.json`
  // `migrated`), with `core_runtime`'s typed `hidden`, `led`, `watched`.
  tsMade(sql, "migrated");
  sql.exec("PRAGMA user_version = 1");
  for (const c of ["hidden", "led", "watched"]) sql.exec(`ALTER TABLE chat ADD COLUMN ${c} INTEGER NOT NULL DEFAULT 0`);
  putChat(sql, "c1", { tags: ["red", "blue", "red", "", 7], project: "Alpha", hidden: true });
  putChat(sql, "c2", { tags: "red", project: 3 });
  putChat(sql, "c3", { title: "T", archived: { at: 9 }, agents: [{ key: "s-a" }, { key: "s-b" }, { key: 4 }, "s-c"] });

  const opened = await pion.open(sql);
  // (`chat` holding rows: its indexes, `chat_agent` and `chat_tag` made after the first views, marked till then)
  assert.equal(opened.some((q) => /CREATE INDEX IF NOT EXISTS chat_(listed|group|project)\b/.test(q)), false, "no index of chat made at the open (those of chat_tag, made empty now, are)");
  assert.equal(opened.some((q) => /^\s*INSERT OR (IGNORE|REPLACE) INTO chat_(agent|tag)/.test(q)), false, "chat_agent and chat_tag not made again at the open");
  assert.deepEqual(sql.all("SELECT value FROM meta WHERE key = ?", [CHAT_REMAKE]), [["1"]], "marked in its transaction");
  // (the rows derived at the open, a page at most, keep their agents by `agents_json` as it is made: no table made)
  assert.deepEqual(agents(sql), [["s-a", "c3"], ["s-b", "c3"]]);
  const later = await pion.call(sql, "l5real.runDeferredUpgrades", {});
  assert.ok(later.chatSteps > 1, `the indexes and the remake made after: ${later.chatSteps}`);
  assert.deepEqual(sql.all("SELECT value FROM meta WHERE key = ?", [CHAT_REMAKE]), [], "the mark deleted with the remake");
  assert.deepEqual(agents(sql), [["s-a", "c3"], ["s-b", "c3"]], "chat_agent of every agent's text key, once");
  const cols = columns(sql, "chat");
  for (const c of ["state", "watched", "waiting", "made", "hidden", "led", "title", "archived_mark", "archived_at", "project", "origin_thread", "tags_json", "agents_json"]) assert.ok(cols.includes(c), `chat.${c}`);
  assert.equal(cols.filter((c) => c === "hidden").length, 1, "hidden kept, not added twice");
  const rows = sql.all("SELECT id, project, hidden, title, archived_mark, archived_at, made FROM chat ORDER BY id").map((r) => r.map(num));
  assert.deepEqual(rows, [
    ["c1", "Alpha", 1, null, 0, null, 6],
    ["c2", null, 0, null, 0, null, 6],
    ["c3", null, 0, "T", 1, 9, 6],
  ], "derived and marked current");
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

test("zero-gap deferred index upgrade: a populated database keeps its old indexes on a cold open, avoids chat_ord, and swaps them after", async () => {
  const NAMED_MANY_SQL =
    "SELECT c.station, c.archived, c.id, c.id AS req_id, c.ord, c.title, c.thread, c.archived_mark, c.mine FROM json_each(?1) AS k CROSS JOIN chat AS c WHERE c.station = json_extract(k.value, '$[0]') AND c.archived IN (0, 1) AND c.id = json_extract(k.value, '$[1]') UNION ALL SELECT c.station, c.archived, c.id, c.session AS req_id, c.ord, c.title, c.thread, c.archived_mark, c.mine FROM json_each(?1) AS k CROSS JOIN chat AS c WHERE c.station = json_extract(k.value, '$[0]') AND c.session = json_extract(k.value, '$[1]') AND c.id <> c.session";
  const JOB_MANY_SQL =
    "SELECT c.station, c.archived, c.id, c.id AS req_id, c.ord, c.title, c.mine FROM json_each(?1) AS k CROSS JOIN chat AS c WHERE c.station = json_extract(k.value, '$[0]') AND c.archived IN (0, 1) AND c.id = json_extract(k.value, '$[1]') UNION ALL SELECT c.station, c.archived, c.id, c.session AS req_id, c.ord, c.title, c.mine FROM json_each(?1) AS k CROSS JOIN chat AS c WHERE c.station = json_extract(k.value, '$[0]') AND c.session = json_extract(k.value, '$[1]') AND c.id <> c.session";

  // (the account's schema as the core makes it, its rows, then the indexes from before #12370 planted over it)
  const seedLegacy = async (which, populate) => {
    const sql = await made(`zero-gap-${which}.db`);
    if (populate) {
      putChat(sql, "c1", { tags: ["red"], project: "P", agents: [{ key: "s-1" }] });
      putChat(sql, "c2", { tags: ["blue"], project: "Q" });
    }
    sql.exec(`
      DROP INDEX IF EXISTS chat_session;
      DROP INDEX IF EXISTS chat_session_order;
      DROP INDEX IF EXISTS chat_listed;
      DROP INDEX IF EXISTS chat_group;
      DROP INDEX IF EXISTS chat_thread;
      DROP INDEX IF EXISTS chat_recent;
      DROP INDEX IF EXISTS chat_archive;
      DROP INDEX IF EXISTS chat_tag_archive;
      DROP INDEX IF EXISTS chat_marks;
      DROP INDEX IF EXISTS chat_marked;
      CREATE INDEX chat_session ON chat (station, session, archived, id, title, thread, mine, archived_mark);
      CREATE INDEX chat_session_order ON chat (station, session, archived, ord, id);
      CREATE INDEX chat_listed ON chat (station, archived, state);
      CREATE INDEX chat_group ON chat (station, archived, project, last_active DESC) WHERE archived = 0 AND coalesce(led, 0) = 0;
      CREATE INDEX chat_thread ON chat (station, thread) WHERE thread IS NOT NULL;
      CREATE INDEX chat_recent ON chat (archived, last_active DESC, station, ord, id);
      CREATE INDEX chat_archive ON chat (archived, coalesce(archived_at, 0) DESC, ord, id) WHERE archived = 1;
      CREATE INDEX chat_tag_archive ON chat_tag (station, archived, tag, ord, id) WHERE archived = 1;
      CREATE INDEX chat_marks ON chat (station, archived, id, tone, asks) WHERE archived = 0 AND (tone IS NOT NULL OR asks = 1);
      CREATE INDEX chat_marked ON chat (station) WHERE archived = 0 AND (tone IS NOT NULL OR asks = 1);
    `);
    return sql;
  };
  const indexNames = (sql) => new Set(sql.all("SELECT name FROM sqlite_master WHERE type = 'index'").map((r) => String(r[0])));
  const indexSql = (sql, name) => String(sql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?", [name])[0]?.[0] ?? "");

  // 1. A populated database: its cold open drops no outdated or redundant index before the register runs.
  const pn = await seedLegacy("pion", true);
  await pion.open(pn);
  const names = indexNames(pn);
  for (const keep of ["chat_session", "chat_session_order", "chat_listed", "chat_group", "chat_thread", "chat_recent", "chat_archive", "chat_tag_archive", "chat_marks", "chat_marked"]) {
    assert.ok(names.has(keep), `${keep} must remain on disk during cold open before idle maintenance`);
  }
  // (both reads by session take chat_session on the session arm, never chat_ord or a scan of chat)
  for (const [qName, q] of [["named_many", NAMED_MANY_SQL], ["job_many", JOB_MANY_SQL]]) {
    const plan = pn.all("EXPLAIN QUERY PLAN " + q, ['[["ws/st","s-1"]]']).map((r) => String(r[3])).join("\n");
    assert.match(plan, /SEARCH c USING (?:COVERING )?INDEX chat_session/, `${qName}: must use chat_session during deferred window\n${plan}`);
    assert.doesNotMatch(plan, /chat_ord|SCAN c\b|SCAN chat\b/, `${qName}: must never fall back to chat_ord or SCAN chat\n${plan}`);
  }

  // 2. The register's swap (l5real.runDeferredUpgrades): the old ones retired, chat_session made with ord before id.
  await pion.call(pn, "l5real.runDeferredUpgrades", {});
  const swapped = indexNames(pn);
  assert.ok(!swapped.has("chat_session_order"), "chat_session_order retired after chat_session swap");
  assert.ok(!swapped.has("chat_marked"), "chat_marked retired after chat_marks swap");
  assert.match(indexSql(pn, "chat_session"), /\(station,\s*session,\s*archived,\s*ord,\s*id/, "chat_session upgraded with ord before id");

  // 3. The second cold open writes nothing.
  assert.deepEqual(writes(await pion.open(pn)), [], "second cold open performs 0 writes");
  pn.close();

  // 4. An empty database: its cold open upgrades the outdated indexes at once.
  const pnEmpty = await seedLegacy("pion-empty", false);
  await pion.open(pnEmpty);
  assert.ok(!indexNames(pnEmpty).has("chat_session_order"), "empty DB drops chat_session_order immediately");
  assert.match(indexSql(pnEmpty, "chat_session"), /\(station,\s*session,\s*archived,\s*ord,\s*id/);
  await pion.call(pnEmpty, "l5real.runDeferredUpgrades", {});
  assert.ok(!indexNames(pnEmpty).has("chat_marked"), "empty DB retires chat_marked when chat_marks upgrades");
  assert.deepEqual(writes(await pion.open(pnEmpty)), [], "empty DB second cold open performs 0 writes");
  pnEmpty.close();

  // 5. A legacy chat_unmade predicate is dropped on the first cold open, so a second one before chat_unmade is made
  //    again does not reset the chat.derive cursor (`meta['chat_made']`).
  const udb = await made("zero-gap-unmade.db");
  putChat(udb, "c1", { title: "one" });
  putChat(udb, "c2", { title: "two" });
  udb.exec("DROP INDEX IF EXISTS chat_unmade; CREATE INDEX chat_unmade ON chat (made) WHERE made IS NULL OR made != 4;");
  await pion.open(udb);
  assert.ok(!indexNames(udb).has("chat_unmade"), "legacy chat_unmade dropped once on first cold open");
  // (a cursor mid-derive right after c1, which is left at made = 4; opened again before chat_unmade is made)
  const cursor = '["ws/st",0,"c1"]';
  udb.run("UPDATE chat SET made = 4 WHERE id = 'c1'");
  udb.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('chat_made', ?)", [cursor]);
  await pion.open(udb);
  assert.equal(Number(udb.all("SELECT made FROM chat WHERE id = 'c1'")[0]?.[0] ?? -1), 4, "second cold open must not reset chat_made cursor and re-scan c1");
  const afterVal = String(udb.all("SELECT value FROM meta WHERE key = 'chat_made'")[0]?.[0] ?? "");
  assert.ok(afterVal === cursor || afterVal === "6", `second cold open must preserve or advance chat_made cursor (got ${afterVal})`);
  udb.close();
});

test("a full disk rolls back the station burst, reports its trouble and keeps the local message", async () => {
  const db = await made("full-burst.db");
  try {
    const { exec, run } = db;
    let writing = false;
    let refused = false;
    let afterRollback;
    db.run = (sql, params) => {
      if (/\bINTO chat\s*\(/i.test(sql)) writing = true;
      return run(sql, params);
    };
    db.exec = (sql) => {
      if (!refused && writing && sql === "COMMIT") {
        refused = true;
        throw new Error("SQLITE_FULL: database or disk is full");
      }
      exec(sql);
      if (sql === "ROLLBACK" && refused) afterRollback = db.all("SELECT id FROM chat");
    };
    const [first, failed, recovered] = await pion.call(db, "l5real.fullStationBurst", {});
    assert.equal(refused, true);
    assert.deepEqual(afterRollback, []);
    assert.equal(failed.items.filter((x) => x.state === "trouble").length, 1);
    assert.deepEqual(recovered, first);
    assert.deepEqual(db.all("SELECT id FROM chat"), [["new-row"]]);
    assert.match(db.all("SELECT json FROM outbox WHERE station='ws/st' AND thread=7")[0][0], /queued here/);
  } finally {
    db.close();
  }
});

test("SQLite rolling back a derived cache write aborts the whole station batch", async () => {
  const db = await made("derived-full.db");
  try {
    db.exec("CREATE INDEX allocate_fit ON station_fit(zeroblob(4194304))");
    const pages = db.all("PRAGMA page_count")[0][0];
    db.exec("PRAGMA max_page_count=" + (pages + 16));
    const run = db.run;
    let autoRollback = false;
    const writesAfterFull = [];
    let inFailedBatch = false;
    db.run = (sql, params) => {
      if (inFailedBatch) writesAfterFull.push(sql);
      try {
        return run(sql, params);
      } catch (error) {
        assert.equal(error.errcode, 13);
        assert.match(sql, /INTO station_fit/i);
        autoRollback = !db.raw.isTransaction;
        inFailedBatch = true;
        db.exec("PRAGMA max_page_count=1073741823");
        db.exec("DROP INDEX allocate_fit");
        throw error;
      }
    };
    const exec = db.exec;
    db.exec = (sql) => {
      if (sql === "ROLLBACK" && inFailedBatch) inFailedBatch = false;
      exec(sql);
    };
    const [first, failed, recovered] = await pion.call(db, "l5real.fullStationBurst", {});
    assert.equal(autoRollback, true);
    assert.deepEqual(writesAfterFull, []);
    assert.equal(failed.items.filter((x) => x.state === "trouble").length, 1);
    assert.deepEqual(recovered, first);
    assert.deepEqual(db.all("SELECT id FROM chat"), [["new-row"]]);
  } finally {
    db.close();
  }
});

test("an unregistered station B never leaks a request to the default station A, its message waits in B's outbox and goes to B once registered", async () => {
  const stA = "ws-1/st-a";
  const stB = "ws-1/st-b";
  // (a database as the TypeScript core made it, `fixtures/ts-core-made.json` `full`, holding station B's thread 1 and its
  // session as a read of its threads keeps them: `thread`, `thread_member`)
  const db = nodeSql(path.join(dir, "unregistered-b.db"));
  tsMade(db, "full");
  try {
    const thread = { id: 1, surface: "chat", last: 5, read: 1, unread: 4, createdAt: 100, sessions: [{ session: "s-b" }] };
    db.run("INSERT INTO thread (station, id, listed, last, read, unread, sort_at, created_at, surface, first_member, json) VALUES (?, 1, 1, 5, 1, 4, 100, 100, 'chat', 's-b', ?)", [stB, JSON.stringify(thread)]);
    db.run("INSERT INTO thread_member (station, session, thread) VALUES (?, 's-b', 1)", [stB]);
    const res = await pion.call(db, "l5real.unregisteredStationGuard", { stationA: stA, stationB: stB });
    assert.equal(res.reqsABefore, 0, "Station A MUST receive 0 HTTP requests when Station B is unregistered");
    assert.equal(res.reqsBBefore, 0, "Station B has 0 requests while unregistered");
    assert.equal(res.pendingBefore, 1, "Station B chat.send safely queued as unreached pending");
    assert.equal(res.requestsA.length, 0, "Station A MUST STILL have 0 HTTP requests after Station B registers & flushes");
    assert.equal(res.pendingAfter, 0, "Station B outbox reconciled after registering B transport");
    assert.ok(res.requestsB.some((r) => r.method === "POST" && r.path === "/threads/1/messages" && r.idem === "idem-b-unreg"), "Station B received queued chat.send after registering transport");
  } finally {
    db.close();
  }
});
