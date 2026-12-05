// The Pion core's reads held to what a phone can afford, as numbers that do not move between runs (no clock, no
// machine: what SQLite says it will do and what was asked of it), so the switch from the TypeScript core cannot slide
// back unseen. Two parts:
//
// 1. Plans. Every statement `packages/store/src` writes out whole (its string literals, joined where `+` joins them) is
//    asked `EXPLAIN QUERY PLAN` on a real database both cores made (`client/core-ts/src/db/schema.ts` `migrate`, then
//    `store::open_account_db`), and so is every statement the store's reads below ran (those built of parts). A plan
//    that reads a table whole (`SCAN <table>` with no index) or sorts in a temporary B-tree is a gap: never one of
//    `chat`'s, and the rest only those `KNOWN_PLAN_GAPS` names (which only falls: a gap gone is taken off it, a new one
//    fails). A statement that does not prepare on that database is a gap of its own (`KNOWN_UNPREPARED`).
// 2. Work at 1× and 3× the workspace (`SIZES`: chats, a chat's messages, stations). The store's reads a page asks
//    (`parity_cli`'s `perf.openChat`, `chats.filter`, `l5real.history`, `l5slack.said`/`names`), their statements, rows
//    and bytes of text counted at the database's door (`sqlReq`): a cold chat open writes nothing before its first
//    view, then flushes in one transaction; and none of them reads more statements, rows or bytes at 3× than at 1×
//    (`GROWS` names those that do, and only falls).
//
//   PIONC=<pionc> node --test pion/client-core/test/core-perf-gate.test.mjs
//
// Wall clock, RSS and what a core sends its UI are `scripts/core-perf-bench.mjs`'s (two real processes), not this.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { CHAT_READS } from "../../../client/core-ts/src/db/chat-reads.ts";
import { ensureChatColumns, ensureFilesKept, ensureKept, ensureLetters, ensureLogBytes, ensureLogNumbers, ensureMdKept, ensureMoved, ensureSlackSaid, ensureSlackWho, migrate } from "../../../client/core-ts/src/db/schema.ts";
import { makeRng, slackItem } from "./slack-fuzz.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const storeDir = path.join(repoRoot, "pion/client-core/packages/store/src");

function pionc() {
  if (process.env.PIONC) return process.env.PIONC;
  const pin = fs.readFileSync(path.join(repoRoot, "pion/app/TOOLCHAIN"), "utf8").trim();
  const pinned = path.join(os.homedir(), ".cache/pion-ui-toolchain", pin, "bin/pionc");
  return fs.existsSync(pinned) ? pinned : path.join(os.homedir(), ".pion/bin/pionc");
}

// ── the gaps known today (each only falls) ──

/// Statements that read a table whole or sort in a temporary B-tree, by `<file>:<the statement's first 72 characters,
/// spaced> #<6 hex of its SHA-1>` (`ran:` for one built of parts, seen as the reads below ran it) → what the plan
/// says. Those of the chat list's tables apart (`KNOWN_CHAT_PLAN_GAPS`): never one reading `chat` whole but those
/// `KNOWN_CHAT_SCANS` names.
const KNOWN_PLAN_GAPS = {
  "cache_usage.pion:SELECT tbl, station, id, bytes FROM log_bytes #d0e53c": "SCAN log_bytes",
  "cache_usage.pion:SELECT 'entry', station, thread, sum(length(json)) FROM entry GROUP BY s #e50a21": "SCAN entry",
  "cache_usage.pion:SELECT 'transcript', station, session, sum(length(json)) FROM transcript #a63b4e": "SCAN transcript",
  "chat_held.pion:SELECT n, json FROM entry INDEXED BY entry_person WHERE station = ?1 AND #fa30e9": "USE TEMP B-TREE FOR ORDER BY",
  "chat_list.pion:DELETE FROM station WHERE kind = ? #27b4b1": "SCAN station",
  "history_reads.pion:SELECT key FROM session WHERE station = ? AND listed = 1 ORDER BY COALES #38e6c5": "USE TEMP B-TREE FOR ORDER BY",
  "jobs_kept.pion:SELECT rowid FROM job NOT INDEXED WHERE open = 0 ORDER BY rowid DESC LIM #ee2177": "SCAN job",
  "md.pion:SELECT coalesce(sum(size), 0) FROM md_kept #e1a0e9": "SCAN md_kept",
  "ops.pion:SELECT station, thread, seq, n, at, text FROM said WHERE station = ? AND #318759": "USE TEMP B-TREE FOR ORDER BY",
  "ops.pion:SELECT station, thread, seq, n, at, text FROM said WHERE instr(lower(tex #c082b3": "SCAN said; USE TEMP B-TREE FOR ORDER BY",
  "slack_said.pion:SELECT user, who FROM slack_who WHERE station = ? ORDER BY first, user #3a2633": "USE TEMP B-TREE FOR ORDER BY",
  "transcript.pion:SELECT t.json FROM json_each(?) AS k CROSS JOIN thread AS t WHERE t.stat #7c62c1": "USE TEMP B-TREE FOR ORDER BY",
  "transcript_room.pion:WITH RECURSIVE x(station, session) AS ( SELECT station, session FROM (SE #0eacbe": "SCAN x; SCAN x; SCAN x; USE TEMP B-TREE FOR ORDER BY",
  "transcript_room.pion:SELECT kind, station, id FROM log_use WHERE evicted = 1 #37cccb": "SCAN log_use",
};
/// (every one but `chat_tag.pion`'s fill of `chat_agent`, which runs once as the columns come, sorts as the TypeScript
/// core's own declarations do on this database: `chat-reads.ts`' `window*` the stations' order after the index's,
/// `groupSummary*` their groups; printed beside with `CORE_PERF_PRINT=1`)
const KNOWN_CHAT_PLAN_GAPS = {
  "chat_filter.pion:SELECT c.station, c.archived, c.id, c.pinned_at, c.last_active, c.ord FR #948c60": "USE TEMP B-TREE FOR ORDER BY",
  "chat_list.pion:SELECT c.station, c.archived, c.id, c.pinned_at, c.last_active, c.ord FR #0efc5c": "USE TEMP B-TREE FOR LAST 3 TERMS OF ORDER BY",
  "chat_list.pion:SELECT c.station, c.archived, c.id, c.pinned_at, c.last_active, c.ord FR #e70658": "USE TEMP B-TREE FOR LAST 3 TERMS OF ORDER BY",
  "chat_list.pion:SELECT station, archived, id, json FROM chat WHERE station = ? AND +arch #28cd61": "USE TEMP B-TREE FOR ORDER BY",
  "chat_list.pion:SELECT station, archived, id, json FROM chat WHERE station = ? AND sessi #f56966": "USE TEMP B-TREE FOR LAST TERM OF ORDER BY",
  "chat_list.pion:SELECT station, archived, id, title FROM chat WHERE station = ? AND +arc #c82e3e": "USE TEMP B-TREE FOR ORDER BY",
  "chat_list.pion:SELECT c.station, c.archived, c.id, c.title, c.mine FROM chat_agent AS a #176637": "USE TEMP B-TREE FOR ORDER BY",
  "chat_tag.pion:INSERT OR IGNORE INTO chat_agent (station, session, archived, id) SELECT #afeba6": "SCAN c",
  "ran:SELECT c.station, c.archived, c.id, c.pinned_at, c.last_active, c.ord FR #e2609d": "USE TEMP B-TREE FOR LAST 3 TERMS OF ORDER BY",
  "ran:SELECT c.station, c.archived, c.id, c.pinned_at, c.last_active, c.ord FR #83788b": "USE TEMP B-TREE FOR LAST 3 TERMS OF ORDER BY",
  "ran:SELECT c.station, c.archived, c.id, c.pinned_at, c.last_active, c.ord FR #cfbf94": "USE TEMP B-TREE FOR LAST 3 TERMS OF ORDER BY",
  "ran:SELECT t.station, t.archived, t.id, t.pinned_at, t.last_active, t.ord FR #68b827": "USE TEMP B-TREE FOR LAST 3 TERMS OF ORDER BY",
  "ran:SELECT t.station, t.archived, t.id, t.pinned_at, t.last_active, t.ord FR #e4d197": "USE TEMP B-TREE FOR LAST 3 TERMS OF ORDER BY",
  "ran:SELECT CASE WHEN c.project IS NULL OR c.project = '' THEN 1 ELSE 2 END A #083906": "USE TEMP B-TREE FOR GROUP BY",
};
/// Statements that do not prepare on the database both cores made.
const KNOWN_UNPREPARED = {};
/// A filtered window may fill up as the workspace grows. The statement count must stay fixed.
const GROWS = {
  "chats.1:{\"unread\":true}": "rows 49→101, bytes 4002→8500",
  "chats.3:{\"project\":\"Alpha\"}": "rows 61→101, bytes 4779→8137",
  "chats.4:{\"unclassified\":true}": "rows 61→101, bytes 4688→7987",
  "chats.5:{\"tag\":\"red\"}": "rows 61→101, bytes 4688→7987",
  "chats.6:{\"unread\":true,\"tag\":\"red\"}": "rows 13→37, bytes 949→2896",
  // slackSaid reads the full session in both cores.
  "slack.said": "rows 1093→3423, bytes 87847→276617",
};


// ── the statements written out in `packages/store/src` ──

/// Each string literal of `src` (`"…"` with its escapes; `//` comments skipped) with where it stands.
function literals(src) {
  const out = [];
  for (let i = 0; i < src.length; i++) {
    if (src[i] === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (src[i] !== '"') continue;
    const start = i++;
    let value = "";
    while (i < src.length && src[i] !== '"') {
      if (src[i] === "\\") {
        const n = src[i + 1];
        value += n === "n" ? "\n" : n === "t" ? "\t" : n;
        i += 2;
        continue;
      }
      value += src[i++];
    }
    out.push({ start, end: i + 1, value });
  }
  return out;
}

/// The statements of the store's sources: literals beginning a statement, joined with the literals `+` joins to them;
/// one joined to anything else (a call, a name) is built of parts and left to the reads run below.
function storeStatements() {
  const whole = [];
  let parts = 0;
  for (const file of fs.readdirSync(storeDir).filter((f) => f.endsWith(".pion") && !f.endsWith("_test.pion")).sort()) {
    const src = fs.readFileSync(path.join(storeDir, file), "utf8");
    const lits = literals(src);
    for (let k = 0; k < lits.length; k++) {
      if (!/^\s*(SELECT|WITH|UPDATE|DELETE|INSERT|REPLACE)\b/i.test(lits[k].value)) continue;
      let sql = lits[k].value;
      let built = false;
      const at = lits[k].start;
      // (a statement's head kept apart, `let counts_head : String = "SELECT …"` or a `*_head()`, is built of parts)
      const before = src.slice(Math.max(0, at - 160), at);
      // (`let q = "SELECT …"` whole is a statement: only a `*_head` or `*_cols` let is a head)
      const head = /write_string\(\s*$/.test(before) || /let\s+\w+_(head|cols)\s*(:\s*String)?\s*=\s*$/.test(before) || /fn\s+\w*_head\s*\(\)[^{]*\{\s*$/.test(before);
      for (;;) {
        const next = lits[k + 1];
        const gap = src.slice(lits[k].end, next?.start ?? src.length);
        if (next && /^\s*\+\s*$/.test(gap)) {
          sql += next.value;
          k++;
          continue;
        }
        built = /^\s*\+/.test(gap) || /\+\s*$/.test(src.slice(Math.max(0, at - 40), at));
        break;
      }
      if (built || head) parts++;
      else whole.push({ file, line: src.slice(0, at).split("\n").length, sql });
    }
  }
  return { whole, parts };
}

const spaced = (s) => s.replace(/\s+/g, " ").trim();
/// `<file>:<the statement's first 72 characters, spaced> #<6 hex of its SHA-1>`: two statements alike in their first
/// characters are two keys.
const keyOf = (file, sql) => `${file}:${spaced(sql).slice(0, 72)} #${createHash("sha1").update(spaced(sql)).digest("hex").slice(0, 6)}`;

/// What a plan says it does badly: tables read whole (`SCAN t`, not through an index; a table-valued function's or a
/// subquery's own rows are not tables) and sorts in a temporary B-tree.
function badOf(planRows) {
  const bad = [];
  for (const r of planRows) {
    const d = String(r.detail);
    const scan = /^SCAN (\w+)(?: AS \w+)?$/.exec(d);
    // (`sqlite_master`: the schema's own few rows, read as a table is made)
    if (scan && !/^(json_each|json_tree|pragma_\w+|sqlite_master)$/i.test(scan[1])) bad.push(d);
    if (/USE TEMP B-TREE/.test(d)) bad.push(d);
  }
  return bad;
}
/// The names `chat` goes by in `sql`: itself and each alias it is given (`FROM chat AS c`, `JOIN chat c`; `chat_tag`
/// and `chat_agent` are other tables).
function chatNames(sql) {
  const names = new Set(["chat"]);
  const keywords = /^(WHERE|ON|USING|JOIN|LEFT|RIGHT|INNER|OUTER|CROSS|NATURAL|GROUP|ORDER|LIMIT|INDEXED|NOT|UNION|EXCEPT|INTERSECT|WINDOW|HAVING|SET|VALUES|RETURNING)$/i;
  for (const m of sql.matchAll(/\b(?:FROM|JOIN)\s+chat\b(?!_)(?:\s+(?:AS\s+)?(\w+))?/gi)) {
    if (m[1] && !keywords.test(m[1])) names.add(m[1]);
  }
  return names;
}
/// Whether the plan reads `chat` whole, by its name or an alias of it in `sql`.
const readsChat = (sql, bad) => {
  const names = chatNames(sql);
  return bad.some((d) => {
    const m = /^SCAN (\w+)(?: AS (\w+))?$/.exec(d);
    return !!m && (names.has(m[1]) || (m[2] !== undefined && names.has(m[2])));
  });
};
/// The statements allowed to read `chat` whole: `chat_tag.pion`'s fill of `chat_agent`, which runs once as the
/// columns come (`ensure_chat_tag`), as the TypeScript core's `ensureChatColumns` does.
const KNOWN_CHAT_SCANS = ["chat_tag.pion:INSERT OR IGNORE INTO chat_agent (station, session, archived, id) SELECT #afeba6 → SCAN c"];
/// A statement of the chat list's tables (`chat`, `chat_tag`, `chat_agent`): its gaps are `KNOWN_CHAT_PLAN_GAPS`'.
const ofChat = (sql) => /\b(FROM|JOIN|INTO|UPDATE)\s+(chat|chat_tag|chat_agent)\b/i.test(sql);

// ── a database both cores made, and the Pion store's reads on it, counted ──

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

const textBytes = (v) => (typeof v === "string" ? Buffer.byteLength(v) : v instanceof Uint8Array ? v.byteLength : 0);
const writes = (sql) => /^\s*(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i.test(sql);

/// `parity_cli`, its `sql.*` asks answered by the database of the call, each counted: statements, rows returned, bytes
/// of text in them, statements that write, transactions begun; every statement seen kept for its plan.
class Pion {
  constructor(bin) {
    this.proc = spawn(bin, [], { stdio: ["pipe", "pipe", "pipe"] });
    this.buf = "";
    this.waiting = [];
    this.sql = null;
    this.count = null;
    this.seen = new Map();
    this.stderr = "";
    this.dead = null;
    this.closing = false;
    this.proc.stderr.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(-4000);
    });
    // (a `parity_cli` that dies or cannot start fails every call waiting on it, and every later one, with what it said)
    const die = (why) => {
      if (this.dead) return;
      this.dead = new Error(`parity_cli ${why}${this.stderr ? `: ${this.stderr.trim()}` : ""}`);
      for (const w of this.waiting.splice(0)) w.reject(this.dead);
    };
    this.proc.on("error", (e) => die(`failed: ${e.message}`));
    this.proc.on("exit", (code, signal) => {
      if (!this.closing) die(`exited (code ${code}, signal ${signal})`);
    });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => {
      this.buf += chunk;
      for (let nl; (nl = this.buf.indexOf("\n")) >= 0; ) {
        const msg = JSON.parse(this.buf.slice(0, nl));
        this.buf = this.buf.slice(nl + 1);
        if ("sqlReq" in msg) this.#answer(msg.sqlReq);
        else this.waiting.shift()?.resolve(msg);
      }
    });
  }

  #answer({ op, args }) {
    const reply = (o) => this.proc.stdin.write(`${JSON.stringify(o)}\n`);
    try {
      if (op === "sql.open") return reply({ ok: { id: 1 } });
      if (op === "sql.close") return reply({ ok: null });
      if (op === "sql.inTransaction") return reply({ ok: this.sql.raw.isTransaction });
      const c = this.count;
      const sql = args.sql;
      if (c) {
        c.statements++;
        if (/^\s*BEGIN\b/i.test(sql)) c.transactions++;
        else if (writes(sql)) c.writes++;
        if (!this.seen.has(sql)) this.seen.set(sql, c.op);
        const k = spaced(sql).slice(0, 90);
        c.by[k] = (c.by[k] ?? 0) + 1;
      }
      if (op === "sql.exec") return reply({ ok: (this.sql.exec(sql), null) });
      if (op === "sql.run") return reply({ ok: this.sql.run(sql, args.params ?? []) });
      if (op === "sql.all") {
        const rows = this.sql.all(sql, args.params ?? []);
        if (c) {
          c.rows += rows.length;
          for (const r of rows) for (const v of r) c.bytes += textBytes(v);
        }
        return reply({ ok: rows });
      }
      reply({ err: `unsupported ${op}` });
    } catch (e) {
      reply({ err: String(e?.message ?? e) });
    }
  }

  /// `op` on `sql`, counted: its answer and what it asked of the database.
  async call(sql, op, args, counted = true) {
    this.sql = sql;
    this.count = counted ? { op, statements: 0, rows: 0, bytes: 0, writes: 0, transactions: 0, by: {} } : null;
    const resp = await new Promise((resolve, reject) => {
      if (this.dead) return reject(this.dead);
      this.waiting.push({ resolve, reject });
      this.proc.stdin.write(`${JSON.stringify({ op, args })}\n`);
    }).finally(() => {
      this.sql = null;
    });
    const count = this.count;
    this.count = null;
    if ("err" in resp) throw new Error(`${op}: ${resp.err}`);
    return { ok: resp.ok, count };
  }

  close() {
    this.closing = true;
    this.proc.stdin.end();
    this.proc.kill();
  }
}

// ── the workspace at 1× and 3× ──

const NOW = 1795460000000;
const WS = "ws-p";
const SIZES = { 1: { chats: 120, messages: 600, stations: 2 }, 3: { chats: 360, messages: 1800, stations: 6 } };
const SLACK_SAID = 5000;
const PROJECTS = [null, "Alpha", "Beta", "伽马"];
const TAGS = ["red", "blue", "急"];
const stationsOf = (n) => Array.from({ length: n }, (_, i) => ({ address: `${WS}/st-${i}`, id: `st-${i}`, name: `Station ${i}` }));

/// A long answer of an agent's: Markdown with a heading, a code block, formulas, a table and links.
const longText = (n) =>
  `## 第 ${n} 步\n\n见 [PR #${n}](https://github.com/x/y/pull/${n}) 与 https://example.com/${n}。\n\n\`\`\`ts\nexport const f${n} = (x: number) => x * ${n};\n\`\`\`\n\n其中 $O(n \\log n)$：\n\n$$\n\\sum_{i=1}^{${n}} i\n$$\n\n| a | b |\n| - | - |\n| ${n} | ${n * 2} |\n`;

/// A database `schema.ts` made and `open_account_db` opened, holding `size`: `chats` chats spread over its stations
/// (a project, tags, unread, pinned, mine of each made of its index alone), the first station's chat 1 `messages` long
/// (people and agents in turn, every sixth long Markdown, every eleventh an edit), every other 12, and its agent's
/// Slack sayings (`slack_said`, 5,000 at 3×'s scale for its station alone).
async function workspaceDb(pion, dir, k) {
  const size = SIZES[k];
  const file = path.join(dir, `ws-${k}.db`);
  const sql = nodeSql(file);
  migrate(sql);
  ensureChatColumns(sql, () => ({ state: null, watched: false }));
  // (what `core_runtime`'s `account_db.pion` makes beside `open_account_db`, as `schema.ts` makes them)
  for (const ensure of [ensureLetters, ensureMoved, ensureKept, ensureLogBytes, ensureLogNumbers, ensureFilesKept, ensureMdKept, ensureSlackSaid, ensureSlackWho]) ensure(sql);
  await pion.call(sql, "l5real.initPionDb", {}, false);
  const stations = stationsOf(size.stations);
  sql.exec("BEGIN");
  for (let i = 0; i < size.chats; i++) {
    const st = stations[i % stations.length].address;
    const id = `c-${i}`;
    const project = PROJECTS[i % PROJECTS.length];
    const tags = TAGS.filter((_, t) => (i + t) % 4 === 0);
    const unread = i % 5 === 0;
    const pinned = i % 17 === 0 ? NOW - i * 1000 : null;
    const lastActive = NOW - i * 3_600_000;
    const json = { id, session: id, thread: i + 1, title: `Chat ${i}`, lastActiveAt: lastActive, mine: i % 3 !== 0, ...(pinned !== null ? { pinned } : {}), ...(project !== null ? { project } : {}), ...(tags.length > 0 ? { tags } : {}), agents: [] };
    sql.run(
      `INSERT INTO chat (station, id, archived, ord, thread, session, last_active, pinned_at, unread, mine, hidden, led, watched, project, state, running, tone, asks, json)
       VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, NULL, 0, NULL, 0, ?)`,
      [st, id, i, i + 1, id, lastActive, pinned, unread ? 1 : 0, i % 3 !== 0 ? 1 : 0, project, JSON.stringify(json)],
    );
    const count = i === 0 ? size.messages : 12;
    for (let n = 1; n <= count; n++) {
      const person = n % 2 === 1;
      const edit = n > 1 && n % 11 === 0;
      const text = edit ? `（改过）第 ${n - 1} 条` : person ? `第 ${n} 条？@alice https://example.com/${i}/${n}` : n % 6 === 0 ? longText(n) : `回复 ${n}：`.padEnd(60, "好");
      const e = { thread: i + 1, n, kind: edit ? "edit" : "message", target: edit ? n - 1 : null, ts: `${n}.0`, authorKind: person ? "person" : "agent", author: person ? "alice@example.com" : id, authorName: person ? "Alice" : null, text, at: NOW - (count - n) * 30_000, attachments: [], quotes: [], declared: null };
      sql.run("INSERT INTO entry (station, thread, n, json) VALUES (?, ?, ?, ?)", [st, i + 1, n, JSON.stringify(e)]);
    }
  }
  sql.exec("COMMIT");
  // The big chat's agent's Slack sayings on the first station (`slack_said`, `SLACK_SAID` at 3×, a third of it at 1×),
  // put as its transcript's items are (`l5slack.put`), and every other agent's few.
  const rng = makeRng(0x51ac + k);
  const calls = [];
  const said = Math.round((SLACK_SAID * k) / 3);
  for (let i = 0; i < said; i += 250) {
    const items = [];
    for (let j = i; j < Math.min(said, i + 250); j++) items.push([j, slackItem(rng, calls)]);
    await pion.call(sql, "l5slack.put", { station: stations[0].address, session: "c-0", items, cutAfter: null }, false);
  }
  for (let i = 1; i < 30; i++) {
    const items = Array.from({ length: 8 }, (_, j) => [j, slackItem(rng, calls)]);
    await pion.call(sql, "l5slack.put", { station: stations[i % stations.length].address, session: `c-${i}`, items, cutAfter: null }, false);
  }
  return { sql, stations, file };
}

let pion;
let dir;
let dbs;
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-perf-gate-"));
  const bin = path.join(dir, "parity_cli");
  execFileSync(pionc(), ["build", "-o", bin, "pion/client-core/packages/parity_cli"], { cwd: repoRoot, stdio: "inherit" });
  pion = new Pion(bin);
  dbs = { 1: await workspaceDb(pion, dir, 1), 3: await workspaceDb(pion, dir, 3) };
});
after(() => {
  pion?.close();
  for (const d of Object.values(dbs ?? {})) d.sql.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── 2. the reads a page asks, at 1× and 3× ──

const LISTS = [{}, { unread: true }, { mine: true }, { project: "Alpha" }, { unclassified: true }, { tag: "red" }, { unread: true, tag: "red" }, { groupBy: "project" }];

/// Each read, at size `k`: name → its count.
async function reads(k) {
  const { sql, stations } = dbs[k];
  const st0 = stations[0].address;
  const out = {};
  const run = async (name, op, args) => (out[name] = (await pion.call(sql, op, args)).count);
  await run("openChat.cold", "perf.openChat", { station: st0, thread: 1, now: NOW, rows: 30 });
  out["openChat.cold"].answer = (await pion.call(sql, "perf.openChat", { station: st0, thread: 1, now: NOW, rows: 30 }, false)).ok;
  await run("openChat.flush", "perf.openChat", { station: st0, thread: 1, now: NOW + 1, rows: 30, flush: true });
  await run("openChat.small", "perf.openChat", { station: st0, thread: 1 + stations.length, now: NOW, rows: 30 });
  for (const [i, l] of LISTS.entries()) await run(`chats.${i}:${JSON.stringify(l)}`, "chats.filter", { workspace: WS, stations, me: "alice@example.com", now: NOW, tzMin: 540, lang: "zh", window: 50, lists: [l] });
  await run("history.threadIds", "l5real.history", { what: "threadIds", station: st0, first: 20, older: false });
  await run("history.threadsBehind", "l5real.history", { what: "threadsBehind", station: st0, first: 20 });
  await run("history.threadLast", "l5real.history", { what: "threadLast", station: st0, thread: 1 });
  await run("history.sessionKeys", "l5real.history", { what: "sessionKeys", station: st0, first: 20, older: false });
  await run("slack.said", "l5slack.said", { station: st0, session: "c-0" });
  await run("slack.names", "l5slack.names", { station: st0 });
  return out;
}

let measured = null;
async function measuredOnce() {
  measured ??= { 1: await reads(1), 3: await reads(3) };
  return measured;
}

test("a cold chat open writes nothing before its first view and flushes in one transaction", async () => {
  const m = await measuredOnce();
  for (const k of [1, 3]) {
    const open = m[k]["openChat.cold"];
    assert.equal(open.writes, 0, `${k}×: no write before the first view`);
    assert.equal(open.transactions, 0, `${k}×: no transaction before the first view`);
    assert.ok(open.answer.entries > 0, `${k}×: the chat has its messages (${JSON.stringify(open.answer)})`);
    const flush = m[k]["openChat.flush"];
    assert.ok(flush.transactions <= 1, `${k}×: what it buffered goes in one transaction at most (${flush.transactions})`);
  }
});

test("no read the pages ask grows at 3× the workspace (statements, rows, bytes)", async () => {
  const m = await measuredOnce();
  const grew = {};
  for (const name of Object.keys(m[1])) {
    const a = m[1][name];
    const b = m[3][name];
    const g = [];
    if (name.startsWith("chats.")) {
      assert.equal(b.statements, a.statements, `${name} statement count at 2 and 6 stations`);
      assert.ok(b.statements <= 8, `${name} uses at most eight statements`);
    }
    if (b.statements > a.statements) g.push(`statements ${a.statements}→${b.statements}`);
    // (rows and bytes: 3× the workspace may change which rows a window holds, not how many; 5% and 1 KB of slack for
    // the words of the rows that come in another's place)
    if (b.rows > a.rows) g.push(`rows ${a.rows}→${b.rows}`);
    if (b.bytes > a.bytes * 1.05 + 1024) g.push(`bytes ${a.bytes}→${b.bytes}`);
    if (g.length) grew[name] = g.join(", ");
  }
  if (process.env.CORE_PERF_PRINT) console.log(JSON.stringify(m, null, 1));
  assert.deepEqual(grew, GROWS, "a read that grows at 3× (GROWS only falls)");
});

// ── 1. plans ──

test("no store statement reads chat whole, and the others' gaps are the known ones", async () => {
  await measuredOnce();
  const { whole, parts } = storeStatements();
  assert.ok(whole.length > 150, `the store's statements were found (${whole.length}, ${parts} built of parts)`);
  const db = dbs[3].sql.raw;
  const plan = (sql) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all();
  const gaps = {};
  const chatGaps = {};
  const unprepared = {};
  const chatScans = [];
  const asked = [...whole, ...[...pion.seen.keys()].map((sql) => ({ file: `ran:${pion.seen.get(sql)}`, sql }))];
  const done = new Set();
  for (const s of asked) {
    const key = keyOf(s.file.startsWith("ran:") ? "ran" : s.file, s.sql);
    if (done.has(spaced(s.sql))) continue;
    done.add(spaced(s.sql));
    if (/^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|PRAGMA|CREATE|DROP|ALTER)\b/i.test(s.sql)) continue;
    let rows;
    try {
      rows = plan(s.sql);
    } catch (e) {
      unprepared[key] = String(e.message).slice(0, 120);
      continue;
    }
    const bad = badOf(rows);
    if (bad.length === 0) continue;
    if (readsChat(s.sql, bad)) chatScans.push(`${key} → ${bad.join("; ")}`);
    const into = ofChat(s.sql) ? chatGaps : gaps;
    assert.ok(!(key in into), `two statements share the key ${key}`);
    into[key] = bad.join("; ");
  }
  // The TypeScript core's declared chat reads (`chat-reads.ts`) on the same database, by the same measure: printed
  // beside the Pion core's, not held here (`client/core-ts/test/chat-plans.test.ts` holds them).
  const tsGaps = {};
  for (const [name, decl] of Object.entries(CHAT_READS)) {
    try {
      const bad = badOf(plan(decl.sql));
      if (bad.length) tsGaps[name] = bad.join("; ");
    } catch (e) {
      tsGaps[name] = `unprepared: ${String(e.message).slice(0, 80)}`;
    }
  }
  if (process.env.CORE_PERF_PRINT) console.log(JSON.stringify({ chatGaps, gaps, unprepared, tsGaps }, null, 1));
  assert.deepEqual(chatScans, KNOWN_CHAT_SCANS, "a statement reads chat whole (KNOWN_CHAT_SCANS only falls)");
  assert.deepEqual(chatGaps, KNOWN_CHAT_PLAN_GAPS, "chat list plans that sort apart (KNOWN_CHAT_PLAN_GAPS only falls)");
  assert.deepEqual(unprepared, KNOWN_UNPREPARED, "statements that do not prepare (KNOWN_UNPREPARED only falls)");
  assert.deepEqual(gaps, KNOWN_PLAN_GAPS, "plans that read a table whole or sort apart (KNOWN_PLAN_GAPS only falls)");
});

test("scoped marks probe the composite key and return the same rows at 10 and 1000 marks", () => {
  const source = fs.readFileSync(path.join(repoRoot, "pion/client-core/packages/sync/src/station_shared_row.pion"), "utf8");
  const definition = source.slice(source.indexOf("let shared_mark_points_sql"));
  const sql = literals(definition).slice(0, 2).map(({ value }) => value).join("");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE shared_mark (station TEXT, kind TEXT, k TEXT, v TEXT, PRIMARY KEY (station, kind, k)) WITHOUT ROWID");
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all();
    assert.deepEqual(badOf(plan), []);
    assert.ok(plan.some(({ detail }) => /SEARCH m USING PRIMARY KEY \(station=\? AND kind=\? AND k=\?\)/.test(detail)), JSON.stringify(plan));
    const put = db.prepare("INSERT INTO shared_mark VALUES (?, ?, ?, ?)");
    const read = db.prepare(sql);
    put.run("example", "pin", "row-key", "9000");
    put.run("example", "read", "2", "7");
    put.run("other", "pin", "row-key", "1234");
    const keys = JSON.stringify([["pin", "row-key"], ["read", "2"], ["hidden", "2"], ["dismissed", "2:12"]]);
    const query = () => read.all({ 1: keys, 2: "example" }).map(({ kind, k, v }) => [kind, k, v]);
    const add = (from, to) => { for (let i = from; i < to; ++i) put.run("example", "read", String(100 + i), "1"); };
    add(0, 10);
    const small = query();
    add(10, 1000);
    assert.deepEqual(small, [["pin", "row-key", "9000"], ["read", "2", "7"]]);
    assert.deepEqual(query(), small);
  } finally {
    db.close();
  }
});
