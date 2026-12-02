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

import { MIGRATIONS, ensureChatColumns, migrate } from "../../../client/core-ts/src/db/schema.ts";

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
