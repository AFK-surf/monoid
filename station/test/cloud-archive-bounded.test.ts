// The store's reads for the cloud archive (src/store/cloud-archive.ts) seek by a key or an index, whatever else the
// station holds: none walks every thread, entry, session or turn.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cloudAway, cloudAwayCounts, cloudConversation, cloudEvictInTx, cloudEvictedThreads, cloudHasOf, cloudLeftThere, cloudOwedThere, cloudLastEvictAt, cloudReceipts, cloudRows, setCloudLastEvictAt, transcriptReferencedOutside } from "../src/store/cloud-archive.ts";
import { Store } from "../src/store/store.ts";

const BIG = new Set(["threads", "entries", "letters", "sessions", "turns", "thread_sessions", "runtime_sessions", "opened_chats", "cloud_archives", "deliveries", "pending_cards", "pending_system_cards"]);

test("a conversation's reads for its cloud archive seek, whatever else the station holds", () => {
  const store = Store.open(":memory:");
  const db = store.db;
  try {
    db.exec("BEGIN");
    const session = db.prepare("INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, created_at, last_active_at, archived_at) VALUES (?, 'c', 'thread', 'claude', 'cc', '/w', ?, 1, 1, 2)");
    const thread = db.prepare("INSERT INTO threads (id, surface, channel, thread_ts, created_at) VALUES (?, 's', 'C', ?, 1)");
    const joined = db.prepare("INSERT INTO thread_sessions (thread, session, connect, joined_at) VALUES (?, ?, 'c', 1)");
    const entry = db.prepare("INSERT INTO entries (thread, n, kind, ts, author_kind, author, text, at) VALUES (?, ?, 'message', ?, 'person', 'p', 't', 1)");
    const turn = db.prepare("INSERT INTO turns (id, session_key, kind, started_at, ended_at) VALUES (?, ?, 'prompt', ?, ?)");
    for (let i = 1; i <= 800; i++) {
      session.run(`s${i}`, `tok${i}`);
      thread.run(i, `t${i}`);
      joined.run(i, `s${i}`);
      for (let n = 1; n <= 5; n++) entry.run(i, n, `m${i}-${n}`);
      turn.run(`u${i}`, `s${i}`, i, i + 1);
    }
    db.exec("COMMIT");
    db.exec("ANALYZE");
    const asked: string[] = [];
    const prepare = (sql: string) => db.prepare(sql);
    const seen = new Proxy(db, {
      get(target, property) {
        if (property === "prepare") return (sql: string) => { asked.push(sql); return target.prepare(sql); };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const conv = cloudConversation(seen, "s7");
    assert.deepEqual(conv.threads, [7]);
    assert.equal(conv.blocked, null);
    for (const _ of cloudRows(seen, conv)) { /* each page */ }
    cloudReceipts(seen, "s7");
    cloudEvictedThreads(seen, [7]);
    transcriptReferencedOutside(seen, "claude", "r1", new Set(["s7"]));
    db.exec("BEGIN IMMEDIATE");
    assert.equal(cloudEvictInTx(seen, { anchor: "s7", members: ["s7"], threads: [7], maxArchivedAt: 2, maxN: { "7": [5, 0] }, targets: [] }, 3), true);
    db.exec("ROLLBACK");
    const scans: string[] = [];
    for (const sql of new Set(asked)) {
      if (sql.startsWith("PRAGMA") || /^\s*(BEGIN|COMMIT|ROLLBACK)/.test(sql)) continue;
      const numbered = [...sql.matchAll(/\?(\d+)/g)].map((m) => Number(m[1]));
      const args = numbered.length > 0 ? Math.max(...numbered) : (sql.match(/\?/g) ?? []).length;
      const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array.from({ length: Math.max(args, 0) }, () => null)).map((r) => String((r as { detail: string }).detail));
      for (const step of plan) {
        assert.doesNotMatch(step, /^SCAN (?:ts|pc|psc|d|t)\b/, sql);
        const m = /^SCAN (\w+)(?! USING)/.exec(step);
        if (m !== null && BIG.has(m[1]!) && !/USING (COVERING )?INDEX|USING INTEGER PRIMARY KEY|USING ROWID/.test(step)) scans.push(`${step} :: ${sql.replace(/\s+/g, " ").slice(0, 160)}`);
      }
    }
    assert.deepEqual(scans, [], "every read seeks");
  } finally {
    store.close();
  }
});

test("what lies in another workspace's target, and what a workspace still has here, seek whatever else the station holds", () => {
  const store = Store.open(":memory:");
  const db = store.db;
  try {
    db.exec("ANALYZE");
    const asked: string[] = [];
    const seen = new Proxy(db, {
      get(target, property) {
        if (property === "prepare") return (sql: string) => { asked.push(sql); return target.prepare(sql); };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    assert.deepEqual(cloudAway(seen, [["t", "s", "home"]], [], 8), []);
    assert.deepEqual(cloudAwayCounts(seen, [["t", "s", "home"]]), []);
    assert.equal(cloudHasOf(seen, "ws", false), false);
    assert.equal(cloudLeftThere(seen, "t", "s", "home", []), false);
    assert.equal(cloudOwedThere(seen, "t", "s", "ws"), false);
    assert.equal(asked.length, 5);
    for (const sql of asked) {
      const args = Math.max(...[...sql.matchAll(/\?(\d+)/g)].map((m) => Number(m[1])));
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array.from({ length: args }, () => null)).map((r) => String((r as { detail: string }).detail));
      // (the receipts let go of alone, by their partial index; each archive and deletion by its workspace; the
      // sessions of one this station left, asked as it leaves and as its last goes, by their small covering index)
      for (const step of plan) assert.doesNotMatch(step, /^SCAN (?:c|o|sessions|cloud_archives|cloud_delete_queue|cloud_fence_pins)\b(?! USING (?:INDEX cloud_archives_evicted|COVERING INDEX sessions_ws)\b)/, `${step} :: ${plan.join("; ")}`);
    }
  } finally {
    store.close();
  }
});

test("when a round last let conversations go: one row, read and written by its key", () => {
  const store = Store.open(":memory:");
  const db = store.db;
  try {
    const asked: string[] = [];
    const seen = new Proxy(db, {
      get(target, property) {
        if (property === "prepare") return (sql: string) => { asked.push(sql); return target.prepare(sql); };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    assert.equal(cloudLastEvictAt(seen), null, "none yet");
    setCloudLastEvictAt(seen, 5_000);
    assert.equal(cloudLastEvictAt(seen), 5_000);
    setCloudLastEvictAt(seen, 9_000);
    assert.equal(cloudLastEvictAt(seen), 9_000, "written over");
    assert.equal((db.prepare("SELECT COUNT(*) AS c FROM cloud_evict_cooldown").get() as { c: number }).c, 1, "one row");
    // (what the reads asked, as they asked it: the schema's own lookup aside, each by the row's key)
    const reads = [...new Set(asked)].filter((sql) => /^\s*SELECT/i.test(sql) && !sql.includes("sqlite_master"));
    assert.deepEqual(reads, ["SELECT at FROM cloud_evict_cooldown WHERE id = 1"]);
    for (const sql of reads) {
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => String((r as { detail: string }).detail));
      assert.ok(plan.length > 0 && plan.every((step) => /USING PRIMARY KEY/.test(step)), `by its key: ${plan.join("; ")}`);
      assert.ok(plan.every((step) => !/^SCAN /.test(step) && !/TEMP B-TREE/.test(step)), `a seek, never a scan or a sort: ${plan.join("; ")}`);
    }
    db.exec("DROP TABLE cloud_evict_cooldown");
    assert.equal(cloudLastEvictAt(seen), null, "no table: none");
  } finally {
    store.close();
  }
});

test("cloudConversation seeks both log tails in constant VM steps and preserves guard priority", () => {
  const root = mkdtempSync(join(tmpdir(), "archive-seek-"));
  const path = join(root, "store.db");
  const store = Store.open(path);
  const db = store.db;
  try {
    db.exec(`INSERT INTO sessions (key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at,archived_at,conv)
      VALUES ('a','c','thread','claude','cc','/w','ta',1,1,2,NULL), ('b','c','thread','claude','cc','/w','tb',1,1,3,'a');
      INSERT INTO threads (id,surface,channel,thread_ts,created_at) VALUES (1,'s','C','t1',1),(2,'s','C','t2',1);
      INSERT INTO thread_sessions (thread,session,connect,joined_at) VALUES (1,'a','c',1),(2,'b','c',1)`);
    const logs: string[] = [];
    const seen = new Proxy(db, {
      get(target, property) {
        if (property === "prepare") return (sql: string) => {
          if (/FROM (entries|letters)\b/i.test(sql)) logs.push(sql);
          return target.prepare(sql);
        };
        return Reflect.get(target, property, target);
      },
    });
    const samples = [10, 2000].map((n) => {
      const letters = Math.min(n, 500);
      const series = "WITH RECURSIVE x(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM x WHERE i<?)";
      db.prepare(`${series} INSERT OR IGNORE INTO entries(thread,n,kind,ts,author_kind,author,text,at)
        SELECT 1,i,'message','m'||i,'person','p','t',1 FROM x`).run(n);
      db.prepare(`${series} INSERT OR IGNORE INTO letters(thread,n,ts,author_kind,author,text,at,letter)
        SELECT 1,i,'l'||i,'person','p','t',1,'{}' FROM x`).run(letters);
      logs.length = 0;
      const c = cloudConversation(seen, "a");
      assert.deepEqual(c.maxN, { 1: [n, letters], 2: [0, 0] });
      assert.equal(c.maxArchivedAt, 3);
      assert.ok(logs.length > 0);
      // node:sqlite has no progress handler. Replay the observed SQL on the same file.
      return Number(execFileSync("python3", ["-c", `
import json, sqlite3, sys
db = sqlite3.connect(sys.argv[1])
steps = 0
def step():
    global steps
    steps += 1
for sql in json.load(sys.stdin):
    args = ("[1,2]",)
    db.execute(sql, args).fetchall()
    db.set_progress_handler(step, 1)
    db.execute(sql, args).fetchall()
    db.set_progress_handler(None, 0)
print(steps)
`, path], { input: JSON.stringify(logs), encoding: "utf8" }));
    });
    assert.ok(samples[0]! > 0);
    assert.equal(samples[0], samples[1]);
    assert.equal(logs.length, 1);
    const ops = db.prepare("EXPLAIN " + logs[0]).all("[1,2]").map((r) => r.opcode);
    assert.equal(ops.filter((op) => op === "SeekLE").length, 2);
    assert.ok(!ops.includes("Next"));
    for (let mask = 0; mask < 16; mask++) {
      db.exec("SAVEPOINT guards");
      if (mask & 1) db.exec("INSERT INTO deliveries VALUES (1,1,'b',NULL)");
      if (mask & 2) db.exec("INSERT INTO pending_system_cards VALUES (2,1)");
      if (mask & 4) db.exec("INSERT INTO pending_cards VALUES (1,1)");
      if (mask & 8) db.exec("INSERT INTO thread_sessions (thread,session,connect,joined_at) VALUES (2,'other','c',1)");
      assert.equal(cloudConversation(db, "a").blocked, mask & 8 ? "shared thread" : mask & 6 ? "card waiting" : mask ? "undelivered" : null);
      db.exec("ROLLBACK TO guards; RELEASE guards");
    }
    db.exec("UPDATE sessions SET cloud_evicted_at=4; UPDATE threads SET cloud_evicted_at=4 WHERE id=1");
    const partial = cloudConversation(db, "a");
    assert.ok(partial.evicted && !partial.wholly);
    db.exec("UPDATE threads SET cloud_evicted_at=4 WHERE id=2");
    assert.ok(cloudConversation(db, "a").wholly);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
