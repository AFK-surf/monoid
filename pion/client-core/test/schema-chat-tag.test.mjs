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
  async call(sql, op, args) {
    this.sql = sql;
    this.ran = [];
    const resp = await new Promise((resolve) => {
      this.waiting.push(resolve);
      this.proc.stdin.write(`${JSON.stringify({ op, args })}\n`);
    });
    this.sql = null;
    if ("err" in resp) throw new Error(resp.err);
    return resp.ok;
  }

  async open(sql) {
    assert.equal((await this.call(sql, "l5real.initPionDb", {})).readOnly, false);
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

test("mention search uses indexed candidates and exact chat keys at 3,000 chats", async () => {
  const file = path.join(dir, "mentions.db");
  let sql = nodeSql(file);
  // The account existed before the Pion core installed its mention index.
  migrate(sql);
  sql.exec("BEGIN");
  for (let i = 0; i < 3000; i++) putChat(sql, String(i), { title: `调试长期弹窗 ${i}` });
  putChat(sql, "trip", { title: "API 旅行清单" });
  putChat(sql, "raw", { title: "LX" });
  putChat(sql, "notes", { title: "Notes", last: { preview: "lx" } });
  sql.exec("COMMIT");
  ensureChatColumns(sql, derive);
  await pion.open(sql);
  sql.exec("UPDATE chat SET thread=37 WHERE id='trip'; INSERT INTO log_use(kind,station,id,opened) VALUES('entry','ws/st','37',100); UPDATE chat SET pinned_at=100,last_active=101 WHERE id='notes'");
  const find = async (query, station = "ws/st", exclude) => (await pion.call(sql, "l5real.mentionSearch", { query, station, exclude })).items.map(r => r.id);
  assert.deepEqual(await find("lüxing"), ["trip"]);
  while ((await pion.call(sql, "l5real.mentionBackfill", {})).more) {}
  const posts = sql.all("SELECT count(*) FROM mention_post")[0][0];
  assert.ok(posts > 3000);
  sql.close();
  sql = nodeSql(file);
  const opened = await pion.open(sql);
  assert.equal(opened.filter(q => /mention/i.test(q) && !/^SELECT/.test(q)).length, 0, "no index rebuild on reopen");
  sql.exec("PRAGMA query_only=ON");
  assert.deepEqual(await find("lüxing"), ["trip"]);
  assert.deepEqual(await find(""), ["trip", "notes", "0"]);
  const recent = pion.ran.find(q => q.startsWith("SELECT d.station,d.id,0,d.opened"));
  const emptyPlan = sql.all("EXPLAIN QUERY PLAN " + recent, ["ws/st", "[]", "ws/st", 3, null]).map(r => r[3]).join("\n");
  assert.match(emptyPlan, /SEARCH d USING (?:COVERING )?INDEX mention_recent_v2/);
  assert.doesNotMatch(emptyPlan, /TEMP B-TREE|SCAN c\b/);
  sql.exec("PRAGMA query_only=OFF");
  assert.equal(sql.all("SELECT count(*) FROM mention_post")[0][0], posts);
  assert.deepEqual(await find("lx"), ["raw", "trip", "notes"]);
  for (const q of ["lv", "lvx", "lüxing", "LÜXING", "清单 旅行", "API lxqd"]) {
    assert.deepEqual(await find(q), ["trip"]);
    assert.equal(pion.ran.filter(s => !/^(SELECT|WITH)/.test(s)).length, 0, "warm keystrokes only read the index");
  }
  const query = pion.ran.find(s => s.startsWith("WITH needles"));
  const plan = sql.all("EXPLAIN QUERY PLAN " + query, ['["ws/st"]', '[[0,1,"lvxing"]]', 1, 3, null]).map(r => r[3]).join("\n");
  assert.match(plan, /SEARCH p USING PRIMARY KEY .*scope=\? AND kind=\? AND head>/);
  const hydrate = pion.ran.find(q => q.startsWith("SELECT c.station,c.archived,c.id,c.thread,c.last_active,c.json FROM json_each"));
  const selected = sql.all("EXPLAIN QUERY PLAN " + hydrate, ['[["ws/st","trip"]]']).map(r => r[3]).join("\n");
  assert.match(selected, /SEARCH c USING INDEX sqlite_autoindex_chat_1 \(station=\? AND archived=\? AND id=\?\)/);
  assert.doesNotMatch(plan, /SCAN c\b|chat_recent/);
  assert.deepEqual(await find("x"), ["raw", "notes"]);
  assert.deepEqual(await find("q"), []);
  assert.deepEqual(await find(""), ["trip", "notes", "0"]);
  for (const q of ["tiaoshi", "changqi", "tanchuang"]) assert.equal((await find(q)).length, 3);
  assert.deepEqual(await find("lvxing", "other/st"), []);
  sql.exec("BEGIN");
  putChat(sql, "trip", { title: "开发" });
  assert.deepEqual(await find("kaifa"), ["trip"]);
  sql.exec("ROLLBACK");
  assert.deepEqual(await find("kaifa"), []);
  assert.deepEqual(await find("lvxing"), ["trip"]);
  putChat(sql, "trip", { title: "重庆银行" });
  assert.deepEqual(await find("lvxing"), []);
  assert.deepEqual(await find("cqyh"), ["trip"]);
  sql.run("UPDATE chat SET archived=1 WHERE id='trip'");
  assert.deepEqual(await find("cqyh"), []);
  sql.run("UPDATE chat SET archived=0 WHERE id='trip'");
  assert.deepEqual(await find("cqyh"), ["trip"]);
  putChat(sql, "trip", { title: "CAFÉ Ω 调试", agents: [{ key: "exclude-this" }] });
  const unicode = await pion.call(sql, "l5real.mentionSearch", { station: "ws/st", query: "CAFÉ　café Ω" });
  assert.deepEqual(unicode.words, ["café", "ω"]);
  assert.deepEqual(unicode.items.map(r => r.id), ["trip"]);
  assert.deepEqual(await find("café", "ws/st", "exclude-this"), []);
  // A replacement with the same title and preview must reuse its text and postings.
  sql.exec("CREATE TEMP TRIGGER detect_reindex BEFORE INSERT ON mention_field BEGIN SELECT RAISE(ABORT,'unchanged field indexed'); END");
  putChat(sql, "trip", { title: "CAFÉ Ω 调试", agents: [{ session: { key: "alias" } }] });
  assert.deepEqual(await find("café", "ws/st", "alias"), []);
  assert.deepEqual(await find("café", "ws/st", "exclude-this"), ["trip"]);
  sql.exec("DROP TRIGGER detect_reindex");
  putChat(sql, "trip", { title: "CAFÉ", agents: [{ session: { agentText: "Test Agent" } }], originText: "Canal", last: { preview: "Réponse" } });
  assert.deepEqual(await find("café réponse agent canal"), ["trip"]);
  assert.deepEqual(sql.all("SELECT raw FROM mention_text WHERE station='ws/st' AND id='trip' AND kind=3"), []);
  assert.deepEqual(sql.all("SELECT text FROM mention_field WHERE station='ws/st' AND id='trip' AND kind=3"), [["réponse\ncanal\ntest agent"]]);
  putChat(sql, "trip", { title: "CAFÉ", last: { preview: "" } });
  assert.deepEqual(await find("réponse"), []);
  assert.deepEqual(sql.all("SELECT text FROM mention_field WHERE station='ws/st' AND id='trip' AND kind=3"), []);
  putChat(sql, "trip", { title: "CAFÉ", connect: "slack", origin: { teamName: "Atelier", channelName: "planning" },
    agents: [{ model: "gpt-6-sol", effort: "high" }] });
  assert.deepEqual(await find("slack atelier planning gpt high"), ["trip"]);
  sql.run("DELETE FROM chat WHERE id='trip'");
  assert.deepEqual(await find("café"), []);
  assert.deepEqual(sql.all("SELECT id FROM mention_field WHERE station='ws/st' AND id='trip'"), []);
  assert.deepEqual(sql.all("SELECT p.field FROM mention_post p LEFT JOIN mention_field f ON f.rowid=p.field WHERE f.rowid IS NULL LIMIT 1"), []);
  sql.close();
});

test("mention search on a forward-version database never tries to create its missing index", async () => {
  const sql = nodeSql(":memory:");
  migrate(sql);
  putChat(sql, "a", { title: "Test chat 旅行 ÉTÉ", agents: [{ key: "self", agentText: "Outil" }], originText: "Canal", last: { preview: "Réponse" } });
  sql.exec("PRAGMA user_version=1000; PRAGMA query_only=ON");
  assert.equal((await pion.call(sql, "l5real.initPionDb", {})).readOnly, true);
  const find = async (query, exclude) => (await pion.call(sql, "l5real.mentionSearch", { station: "ws/st", query, exclude })).items.map(r => r.id);
  assert.deepEqual(await find("chat"), ["a"]);
  assert.deepEqual(await find("", "self"), []);
  for (const q of ["été", "lvxing", "réponse outil", "canal ws/st"]) assert.deepEqual(await find(q), ["a"]);
  assert.deepEqual(sql.all("SELECT name FROM sqlite_master WHERE name LIKE 'mention_%'"), []);
  sql.close();
});

test("a 3,000-chat backfill resumes in bounded transactions and stores postings only for titles", async () => {
  const file = path.join(dir, "backfill.db");
  let sql = nodeSql(file);
  migrate(sql);
  sql.exec("BEGIN");
  for (let i = 0; i < 3000; i++) {
    const title = ["旅行清单", "长期调试", "银行账户", "弹窗设置", "项目开发"][i % 5] + " " + i;
    const preview = ("出发前请再检查一次行程，确认时间、地点和交通信息。" + i + " ").repeat(3).slice(0, 50);
    sql.run("INSERT INTO chat (station,id,archived,ord,last_active,mine,json) VALUES ('workstation/laptop',?,0,?,?,1,?)",
      ["session-" + String(i).padStart(6, "0"), i, i, JSON.stringify({ title, last: { preview } })]);
  }
  sql.exec("COMMIT");
  ensureChatColumns(sql, derive);
  await pion.open(sql);
  const count = () => sql.all("SELECT count(*) FROM mention_doc")[0][0];
  const batch = () => pion.call(sql, "l5real.mentionBackfill", {});
  assert.equal(count(), 0, "opening the account does not backfill chats");
  const interrupted = { ...sql, run(stmt, params) {
    if (stmt.startsWith("UPDATE mention_cursor")) throw new Error("interrupted batch");
    return sql.run(stmt, params);
  }};
  await assert.rejects(pion.call(interrupted, "l5real.mentionBackfill", {}), /interrupted batch/);
  assert.equal(count(), 0, "the rows and the cursor roll back together");
  assert.equal((await batch()).more, true);
  assert.equal(count(), 64);
  const batchPlan = pion.ran.filter(stmt => stmt.startsWith("INSERT INTO mention_source") || stmt.startsWith("SELECT station,archived,id FROM chat"))
    .map(stmt => sql.all("EXPLAIN QUERY PLAN " + stmt, stmt.startsWith("INSERT") ? ["[]"] : ["", -1, ""]).map(r => r[3]).join("\n"));
  assert.equal(batchPlan.length, 2);
  assert.match(batchPlan[0], /SEARCH chat USING COVERING INDEX.*\(station,archived,id\)>/);
  assert.match(batchPlan[1], /SEARCH c USING INDEX.*station=\? AND archived=\? AND id=\?/);
  const find = async q => (await pion.call(sql, "l5real.mentionSearch", { station: "workstation/laptop", name: "Atelier", query: q })).items.map(i => i.id);
  const during = await find("lvxing 2995");
  assert.deepEqual(during, ["session-002995"], "the unindexed tail remains searchable by pinyin");
  sql.close();
  sql = nodeSql(file);
  await pion.open(sql);
  assert.equal(count(), 64, "reopening preserves progress");
  assert.equal((await batch()).more, true);
  assert.equal(count(), 128);
  let steps = 2;
  let more;
  do {
    more = (await batch()).more;
    steps++;
    assert.ok(steps <= 47);
  } while (more);
  assert.equal(steps, 47);
  assert.deepEqual(await find("lvxing 2995"), during);
  assert.deepEqual(await find("atelier 旅行清单 2995"), during);
  assert.equal(count(), 3000);
  assert.equal(sql.all("SELECT count(*) FROM mention_post WHERE kind=3")[0][0], 0);
  assert.equal(sql.all("SELECT count(*) FROM mention_text WHERE kind=3")[0][0], 0);
  assert.equal(sql.all("SELECT count(*) FROM mention_field WHERE kind=3")[0][0], 3000);
  assert.ok(sql.all("PRAGMA page_count")[0][0] * sql.all("PRAGMA page_size")[0][0] < 10_000_000);
  sql.close();
});

test("upgrading the preview writer discards old raw copies in batches and keeps the searchable fields", async () => {
  const sql = nodeSql(":memory:");
  await pion.open(sql);
  for (let i = 0; i < 70; i++) putChat(sql, String(i), { title: "旅行清单", last: { preview: "ÉTÉ " + i } });

  // Reproduce the previous writer's on-disk state: title postings, both preview copies, a finished cursor.
  const [[derive]] = sql.all("SELECT sql FROM sqlite_master WHERE name='mention_derive'");
  sql.exec("DROP TRIGGER mention_derive; DROP TRIGGER mention_put_v3; DELETE FROM mention_cursor");
  sql.exec("INSERT INTO mention_text SELECT station,id,3,preview FROM mention_source");
  sql.exec(derive);
  sql.exec("CREATE TRIGGER mention_put INSTEAD OF INSERT ON mention_source BEGIN SELECT 1; END");
  const copies = () => sql.all("SELECT count(*) FROM mention_text WHERE kind=3")[0][0];
  const postings = () => sql.all("SELECT count(*) FROM mention_post")[0][0];
  const before = postings();
  await pion.open(sql);
  assert.equal(copies(), 70);
  assert.equal((await pion.call(sql, "l5real.mentionBackfill", {})).more, true);
  assert.equal(copies(), 6);
  await pion.open(sql);
  assert.equal((await pion.call(sql, "l5real.mentionBackfill", {})).more, false);
  assert.equal(copies(), 0);
  assert.equal(postings(), before);
  assert.equal(sql.all("SELECT count(*) FROM mention_field WHERE kind=3")[0][0], 70);
  const find = async query => (await pion.call(sql, "l5real.mentionSearch", { station: "ws/st", query })).items.map(i => i.id);
  assert.deepEqual(await find("été 69"), ["69"]);
  putChat(sql, "69", { title: "旅行清单", last: { preview: "HIVER" } });
  assert.deepEqual(await find("hiver"), ["69"]);
  assert.deepEqual(await find("été 69"), []);
  assert.equal(copies(), 0);
  sql.close();
});
