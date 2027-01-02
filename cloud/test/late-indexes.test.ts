// The indexes a Directory with rows from before them is given once it started (src/directory/indexes.ts): one an alarm,
// a minute for calls between two, none while the Hub has yet to answer, going on after whatever ended the object or
// failed; and none named by a statement, which would fail until it is there. (What is asked meanwhile answers as ever:
// directory-scale.test.ts and sockets.test.ts, where the alarm is the Directory's own.)
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type { DirectoryHost } from "../src/directory/db.ts";
import { DirectoryIndexes, LATE_INDEXES, indexesLeft, type LateIndex } from "../src/directory/indexes.ts";
import { initSchema } from "../src/directory/schema.ts";
import { directoryDb } from "./_directory-db.ts";
import { FROM_BEFORE_LATE, LATE_NAMES } from "./late-indexes-fixture.ts";

const NOW = 1_900_000_000_000;
const MINUTE = 60_000;
const DAY = 86_400_000;
/** What making an index takes here (`platform`). */
const MAKING = 20_000;
const migrations = { freePlan() {}, stationMembers() {}, stationCapFloor() {} };

/** A store as code from before the late indexes left it. */
function fromBefore(sqlite: DatabaseSync) {
  initSchema(directoryDb(sqlite), migrations);
  for (const sql of FROM_BEFORE_LATE) sqlite.exec(sql);
}

/** The indexes and triggers of a store, as SQLite keeps them. */
const kept = (sqlite: DatabaseSync) => sqlite.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('index', 'trigger') ORDER BY name").all();
/** Those of a new Directory. */
function keptByNew() {
  const sqlite = new DatabaseSync(":memory:");
  try {
    initSchema(directoryDb(sqlite), migrations);
    return kept(sqlite);
  } finally {
    sqlite.close();
  }
}

/**
 * A Directory's store and the object on it, as the platform runs it: what it wrote is lost with it until it is stored,
 * its alarm is kept, and an object that ended is started again for the alarm. Each index takes MAKING.
 */
function platform(t: TestContext, before: (sqlite: DatabaseSync) => void) {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const log = t.mock.method(console, "log", () => {});
  const warn = t.mock.method(console, "warn", () => {});
  const error = t.mock.method(console, "error", () => {});
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  before(sqlite);

  const db = directoryDb(sqlite);
  const ran: string[] = [];
  let writing = false;
  let ended = false;
  /** What making an index does instead of making it. */
  let trouble: { index: string; ends: boolean } | null = null;
  /** What happens the next time what was written is stored; that fails if this does. */
  let storing = () => {};
  const storage = db.ctx.storage as unknown as { sql: { exec(query: string, ...args: SQLInputValue[]): unknown }; sync(): Promise<void> };
  const exec = storage.sql.exec;
  storage.sql.exec = (query, ...args) => {
    if (ended) throw new Error("this object ended");
    ran.push(query);
    if (!writing && !/^\s*SELECT\b/i.test(query)) {
      sqlite.exec("BEGIN");
      writing = true;
    }
    const index = /^CREATE INDEX IF NOT EXISTS (\w+)/.exec(query)?.[1];
    if (index && object) t.mock.timers.setTime(Date.now() + MAKING);
    if (index && index === trouble?.index) {
      ended = trouble.ends;
      throw new Error(`no ${index}`);
    }
    return exec(query, ...args);
  };
  const stored = () => {
    if (writing) sqlite.exec("COMMIT");
    writing = false;
  };
  /** What was not stored yet is gone. */
  const lost = () => {
    sqlite.exec("ROLLBACK");
    writing = false;
  };
  storage.sync = async () => {
    const happens = storing;
    storing = () => {};
    happens();
    stored();
  };

  let alarm: number | null = null;
  // (shared with all else that waits for a time: never set later than it is)
  const host = { async scheduleAlarm(at: number) { alarm = Math.min(alarm ?? Infinity, at); } } as DirectoryHost;
  let object: DirectoryIndexes | null = null;
  /** An object started on the store: by a call, or for the alarm. */
  async function start(at = Date.now()) {
    t.mock.timers.setTime(at);
    ended = false;
    object = null;
    const left = initSchema(db, migrations);
    object = new DirectoryIndexes(db, host, left);
    await object.arm();
    stored();
  }
  /** The alarm goes off: the one set, or one set for something else before it. */
  async function ring(at = alarm!) {
    t.mock.timers.setTime(Math.max(at, Date.now()));
    if (!object) await start();
    alarm = null;
    await object!.alarm().catch((e) => { if (!ended) throw e; });
    if (!ended) return stored();
    // The alarm, not done, goes off again.
    lost();
    object = null;
    alarm = Date.now() + 2_000;
  }
  return {
    sqlite, ran, log, warn, error, start, ring, lost,
    alarm: () => alarm,
    end() { object = null; },
    /** Each alarm until none is set, the object ended before it where nobody calls. */
    async toTheEnd(nobodyCalls = false) {
      for (let n = 0; alarm !== null; n++) {
        assert.ok(n < 2 * LATE_NAMES.length, "alarms without end");
        if (nobodyCalls) object = null;
        await ring();
      }
    },
    /** Code from before the late indexes runs for a while: it takes the alarm, and writes what it writes. */
    old(ms: number, ...wrote: string[]) {
      object = null;
      alarm = null;
      for (const sql of wrote) sqlite.exec(sql);
      t.mock.timers.setTime(Date.now() + ms);
    },
    trouble(index: string | null, ends = false) { trouble = index === null ? null : { index, ends }; },
    storing(happens: () => void) { storing = happens; },
    /** The late indexes there, in the order they were made. */
    made: () => sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY rowid").all().map((r) => r.name as string).filter((name) => LATE_NAMES.includes(name)),
    rows: () => [...new Set(LATE_INDEXES.map(([, table]) => table))].map((table) => sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()),
    /** It is as a new one now: each index and trigger, and each row in each index it belongs in. */
    asNew() {
      assert.deepEqual(kept(sqlite), keptByNew());
      assert.equal(sqlite.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
    },
  };
}

test("a Directory from before is given them one an alarm, a minute between two and in order, and is then as a new one", async (t) => {
  const d = platform(t, fromBefore);
  await d.start();
  assert.deepEqual(d.made(), [], "none as it starts");
  assert.deepEqual(LATE_NAMES.slice(0, 2), ["revocations_by_at", "enrollments_by_creator"], "those a revocation goes by first");
  const rows = d.rows();
  // An alarm for something else, sooner: calls come first for a minute all the same.
  await d.ring(NOW + 2_000);
  assert.deepEqual([d.made(), d.alarm()], [[], NOW + MINUTE]);
  for (const n of LATE_NAMES.keys()) {
    assert.equal(d.alarm(), NOW + MINUTE + n * (MAKING + MINUTE), `the ${n + 1}th`);
    await d.ring();
    assert.deepEqual(d.made(), LATE_NAMES.slice(0, n + 1));
    if (d.alarm() !== null) await d.ring(Date.now() + 10_000);
    assert.deepEqual(d.made(), LATE_NAMES.slice(0, n + 1), "no other before its minute");
  }
  assert.deepEqual(d.rows(), rows);
  d.asNew();
  assert.deepEqual(d.log.mock.calls.map(({ arguments: [line] }) => JSON.parse(line)), LATE_NAMES.map((name, n) => ({ kind: "directory_index", name, ms: MAKING, left: LATE_NAMES.length - n - 1 })));

  // Nothing more from then on: no alarm, nothing asked of the store as one goes off, and one look as it starts.
  assert.equal(d.alarm(), null);
  d.ran.length = 0;
  await d.ring(Date.now() + MINUTE);
  assert.deepEqual([d.ran, d.alarm()], [[], null]);
  await d.start();
  assert.deepEqual([d.ran.filter((sql) => sql.startsWith("SELECT name FROM sqlite_master") || sql.includes("'index:")).length, d.alarm()], [1, null]);
});

test("a new Directory has them all as it starts, and sets no alarm", async (t) => {
  const d = platform(t, () => {});
  await d.start();
  assert.deepEqual([d.made(), d.alarm()], [LATE_NAMES, null]);
  d.asNew();
});

test("an object called now and then ends between two alarms: each makes the next, as early", async (t) => {
  const d = platform(t, fromBefore);
  await d.start();
  for (const n of LATE_NAMES.keys()) {
    if (n % 2 === 1) await d.start(Date.now() + 10_000);
    d.end();
    assert.equal(d.alarm(), NOW + MINUTE + n * (MAKING + MINUTE));
    await d.ring();
    assert.deepEqual(d.made(), LATE_NAMES.slice(0, n + 1));
  }
  assert.equal(d.alarm(), null);
  d.asNew();
});

test("an object started again halfway goes on with the next, a minute after the last", async (t) => {
  const d = platform(t, fromBefore);
  await d.start();
  for (let n = 0; n < 3; n++) await d.ring();
  const next = d.alarm();
  await d.start();
  assert.deepEqual([d.made(), d.alarm()], [LATE_NAMES.slice(0, 3), next]);
  await d.toTheEnd();
  assert.deepEqual(d.made(), LATE_NAMES);
  d.asNew();
});

test("code from before them run in between: it goes on with the next, calls first", async (t) => {
  const d = platform(t, fromBefore);
  await d.start();
  for (let n = 0; n < 3; n++) await d.ring();
  d.old(2 * 3600_000, "INSERT INTO revocations (workspace, kind, id, at) VALUES ('before', 'sid', 'since', 2)", "DELETE FROM enrollments", "INSERT INTO devices (workspace, sub, device, first_seen, last_seen) VALUES ('before', 'dan', 'since', 1, 1)");
  await d.start();
  const from = Date.now();
  // What the start owes others goes off at once.
  await d.ring(from);
  assert.deepEqual([d.made(), d.alarm()], [LATE_NAMES.slice(0, 3), from + MINUTE]);
  await d.toTheEnd();
  assert.deepEqual(d.made(), LATE_NAMES);
  d.asNew();
});

test("another cloud moved into this one in between: it goes on all the same", async (t) => {
  const d = platform(t, fromBefore);
  await d.start();
  for (let n = 0; n < 3; n++) await d.ring();
  // (move.ts moveImport: that one's rows in place of this one's)
  d.sqlite.exec("DELETE FROM migrations");
  await d.toTheEnd();
  assert.deepEqual(d.made(), LATE_NAMES);
  d.asNew();
});

for (const ends of [true, false]) {
  test(`one ${ends ? "whose making ended the object" : "that could not be made"} is let be for a day, the others made`, async (t) => {
    const d = platform(t, fromBefore);
    const at = 3, bad = LATE_NAMES[at]!;
    d.trouble(bad, ends);
    await d.start();
    for (let n = 0; n <= at; n++) await d.ring();
    assert.deepEqual(d.made(), LATE_NAMES.slice(0, at));
    if (ends) {
      // The alarm goes off again and starts another object: calls first, however long the one before it was at it.
      t.mock.timers.setTime(Date.now() + MINUTE);
      await d.ring();
      assert.deepEqual([d.made(), d.alarm()], [LATE_NAMES.slice(0, at), Date.now() + MINUTE]);
    } else assert.match(d.error.mock.calls[0]!.arguments[0], new RegExp(`${bad}\\b`));
    const others = LATE_NAMES.filter((name) => name !== bad);
    await d.toTheEnd(true);
    assert.deepEqual(d.made(), others);
    // Not tried again as often as the object starts, but a day after.
    d.trouble(null);
    await d.start();
    assert.deepEqual([d.made(), d.alarm()], [others, null]);
    assert.match(d.warn.mock.calls.at(-1)!.arguments[0], new RegExp(`${bad}\\b`));
    t.mock.timers.setTime(Date.now() + DAY);
    await d.start();
    assert.equal(d.alarm(), Date.now() + MINUTE);
    await d.ring();
    assert.deepEqual([d.made(), d.alarm()], [[...others, bad], null]);
    d.asNew();
  });
}

for (const lost of [true, false]) {
  test(`one whose begin could not be stored is made a minute later, not a day, ${lost ? "the note of it lost" : "the note of it there"}`, async (t) => {
    const d = platform(t, fromBefore);
    await d.start();
    // By the same object, and by one started in between: that does not take it for one that ended the object.
    for (const [n, name] of LATE_NAMES.slice(0, 2).entries()) {
      const at = d.alarm()!;
      d.storing(() => {
        if (lost) d.lost();
        throw new Error("not stored");
      });
      const failed = await d.ring().then(() => null, String);
      assert.deepEqual([failed, d.made(), d.alarm()], [null, LATE_NAMES.slice(0, n), at + MINUTE]);
      assert.match(d.error.mock.calls[n]!.arguments[0], new RegExp(`${name}\\b`));
      if (n === 1) await d.start();
      await d.ring();
      assert.deepEqual(d.made(), LATE_NAMES.slice(0, n + 1));
    }
    await d.toTheEnd();
    d.asNew();
  });
}

test("of two noted in one second the later is the last, whichever way SQLite reads them", async (t) => {
  const d = platform(t, (sqlite) => {
    fromBefore(sqlite);
    // The first was begun and ended the object, and the next object started within that second: calls first.
    for (const name of [LATE_NAMES[0], ""]) sqlite.prepare("INSERT INTO migrations (name, at) VALUES (?, ?)").run(`index:${name}`, NOW / 1000);
    // (read along this one, those of one second come by name)
    sqlite.exec("CREATE INDEX migrations_by_at ON migrations (at, name)");
  });
  await d.start(NOW + 30_000);
  assert.equal(d.alarm(), NOW + MINUTE, "calls had half their minute already");
  await d.ring();
  assert.deepEqual(d.made(), LATE_NAMES.slice(1, 2));
});

test("an object started once the next one's time has passed sets the alarm for now, not for then", async (t) => {
  const d = platform(t, fromBefore);
  await d.start();
  d.old(3 * MINUTE);
  await d.start();
  assert.equal(d.alarm(), NOW + 3 * MINUTE);
});

test("a Directory as it was first made is given each index and trigger a new one has, and keeps its rows as they were", async (t) => {
  const d = platform(t, (sqlite) => sqlite.exec(`CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE members (workspace TEXT NOT NULL, sub TEXT NOT NULL, role TEXT NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (workspace, sub));
    CREATE TABLE enrollments (token_hash TEXT PRIMARY KEY, workspace TEXT NOT NULL, name TEXT NOT NULL, created_by TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE revocations (workspace TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (workspace, kind, id));
    CREATE TABLE activity_push (sub TEXT NOT NULL, sid TEXT NOT NULL, workspace TEXT NOT NULL, expires INTEGER NOT NULL, token TEXT UNIQUE, snapshot TEXT NOT NULL, PRIMARY KEY (sub, sid));
    CREATE TRIGGER activity_push_left AFTER DELETE ON members BEGIN
      DELETE FROM activity_push WHERE workspace = OLD.workspace AND sub = OLD.sub;
    END;
    INSERT INTO workspaces VALUES ('w', 'W', 'ann', 1), ('x', 'X', 'bob', 2);
    INSERT INTO members VALUES ('w', 'ann', 'owner', 1), ('w', 'bob', 'member', 2), ('x', 'bob', 'owner', 2);
    INSERT INTO enrollments VALUES ('h1', 'w', 'One', 'ann', 100), ('h2', 'x', 'Two', 'bob', 50);
    INSERT INTO revocations VALUES ('w', 'sub', 'cat', 9), ('x', 'station', 's', 3);
    INSERT INTO activity_push VALUES ('bob', 'phone', 'w', 1000, 'a', '{}'), ('bob', 'watch', 'x', 1000, 'b', '{}'), ('ann', 'phone', 'w', 1000, 'c', '{}');`));
  const rows = () => [
    "id, name, created_by, created_at FROM workspaces",
    "* FROM members",
    "token_hash, workspace, name, created_by, expires_at FROM enrollments",
    "* FROM revocations",
    "* FROM activity_push",
  ].map((what) => d.sqlite.prepare(`SELECT ${what} ORDER BY rowid`).all());
  const before = rows();
  await d.start();
  await d.start();
  // (those on tables without rows are there at once)
  assert.deepEqual(LATE_NAMES.filter((name) => !d.made().includes(name)), ["revocations_by_at", "enrollments_by_creator", "workspaces_sign_in_joins"]);
  await d.toTheEnd();
  assert.deepEqual(rows(), before);
  d.asNew();
  d.sqlite.exec("DELETE FROM members WHERE workspace = 'w' AND sub = 'bob'");
  assert.deepEqual(d.sqlite.prepare("SELECT token FROM activity_push ORDER BY token").all().map((r) => r.token), ["b", "c"]);
});

test("no statement names one of them, as INDEXED BY fails until it is there, and none is UNIQUE, as two rows get in until then", () => {
  const src = new URL("../src/", import.meta.url);
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts") && file !== "directory/indexes.ts");
  assert.ok(files.includes("directory/schema.ts") && files.includes("directory.ts"));
  const naming = files.flatMap((file) => {
    const text = readFileSync(new URL(file, src), "utf8");
    return LATE_NAMES.filter((name) => text.includes(name)).map((name) => `${file}: ${name}`);
  });
  assert.deepEqual(naming, []);
  assert.deepEqual(keptByNew().filter((r) => LATE_NAMES.includes(r.name as string) && /\bUNIQUE\b/i.test(r.sql as string)), []);
});

test("a Directory's own indexes after LATE_INDEXES are made as those are, and none is begun while it holds them", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  t.mock.method(console, "log", () => {});
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  fromBefore(sqlite);
  sqlite.exec("CREATE TABLE extra (a INTEGER); INSERT INTO extra VALUES (1)");
  const db = directoryDb(sqlite);
  (db.ctx.storage as unknown as { sync(): Promise<void> }).sync = async () => {};
  const own: LateIndex = ["extra_by_a", "extra", "(a)"];
  const left = indexesLeft(db, [...LATE_INDEXES, own]);
  assert.deepEqual(left.map(([name]) => name), [...LATE_NAMES, "extra_by_a"]);
  const there = () => new Set(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name as string));
  let held = true;
  let alarm: number | null = null;
  const object = new DirectoryIndexes(db, { async scheduleAlarm(at) { alarm = at; }, holdIndexes: () => held }, left);
  await object.arm();
  const ring = async () => {
    t.mock.timers.setTime(Math.max(alarm!, Date.now()));
    alarm = null;
    await object.alarm();
  };
  for (let n = 0; n < 3; n++) await ring();
  assert.equal([...LATE_NAMES, "extra_by_a"].some((name) => there().has(name)), false);
  assert.notEqual(alarm, null);
  held = false;
  for (let n = 0; alarm !== null; n++) {
    assert.ok(n < 2 * (LATE_NAMES.length + 1), "alarms without end");
    await ring();
  }
  for (const name of [...LATE_NAMES, "extra_by_a"]) assert.ok(there().has(name), name);
  assert.deepEqual(indexesLeft(db, [...LATE_INDEXES, own]), []);
});
