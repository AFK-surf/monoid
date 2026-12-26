// What the sidebar's marks of a viewer's chats (chatMarks) and the archive whole (chats archived) run as a station
// grows: every chat taken through a card waiting, one closed, a system card, options, a need,
// the viewer's dismissals, keeps, pins and reads beside, at a size and at three times it. The reader
// (stillfail-pion readops_views chatmarks.pion) runs the same statements whatever the size (each read by the chats'
// ids, never once a chat), reads them by their indexes, answers as its reference does, and reads a page of the archive
// by the archived alone (no table read whole).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { wall } from "../src/ops/fibers.ts";
import { pionBinary } from "../src/read/mb-reader.ts";
import type { Readers } from "../src/read/pool.ts";
import { newMessage } from "../src/store/rows.ts";
import { readersOf } from "./reference.ts";
import { makeScaleStore } from "./scale-fixture.ts";
import { SCALE_WS, T0 } from "./support/scale/fixture.ts";
import { readerSkip } from "./prereq.ts";

const binary = pionBinary();
const viewer = { email: "pat@example.com", home: true, workspace: SCALE_WS, slack: [], workspaces: [SCALE_WS], roles: { [SCALE_WS]: "owner" } };
const dirs: string[] = [];
const kept = { now: wall.now, after: wall.after, every: wall.every };
after(() => {
  Object.assign(wall, kept);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

type Tweaks = {
  /// What each chat's agent says of its latest turn, by the chat's number: `need` (the default) as each branch has it.
  declared?: (i: number) => string | null;
  /// Anything more, before the store closes.
  more?: (h: { store: ReturnType<typeof makeScaleStore>["store"]; say: (t: number, kind: "person" | "agent", author: string, text: string, extra?: Record<string, unknown>) => number; tid: (k: string) => number }) => void;
};

/// A station of `chats` chats, half archived, each through one of the branches the marks read.
function station(chats: number, tweaks: Tweaks = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "chat-marks-bounded-"));
  dirs.push(dir);
  mkdirSync(join(dir, "archive"), { recursive: true });
  const { store } = makeScaleStore(join(dir, "stillfail.db"), { chats, archived: 0.5, entries: 6, turns: 3 });
  const db = store.db;
  const tid = (k: string) => Number((db.prepare("SELECT thread FROM thread_sessions WHERE session = ?").get(k) as { thread: number }).thread);
  const maxN = (t: number) => Number((db.prepare("SELECT MAX(n) AS n FROM entries WHERE thread = ?").get(t) as { n: number }).n);
  let ts = 0;
  const say = (t: number, kind: "person" | "agent", author: string, text: string, extra: Record<string, unknown> = {}) => {
    store.insertMessage({ ...newMessage(t, `1900000000.${String(++ts).padStart(6, "0")}`, kind, author, text), at: T0 - 50_000 + ts, ...extra } as ReturnType<typeof newMessage>);
    return maxN(t);
  };
  const turn = (k: string, need: string, about: [number, number, string] | null = null) => {
    const declared = tweaks.declared ? tweaks.declared(Number(k.slice(2))) : need;
    if (declared === null) return;
    db.prepare("INSERT INTO turns(id,session_key,kind,started_at,ended_at,outcome,declared,need,about_thread,about_n,about_ts) VALUES (?,?,'input',?,?,'completed',?,'a decision',?,?,?)")
      .run(`marks-${k}-${++ts}`, k, T0 - 60_000, T0 - 1000 + ts, declared, about?.[0] ?? null, about?.[1] ?? null, about?.[2] ?? null);
  };
  const card = (assignee: string) => ({ type: "options", options: [{ label: "Yes" }, { label: "No" }], assignee });
  const vault = { type: "text", vault: { request: "r1", name: "KEY", mode: "env", hosts: [] } };
  for (let i = 0; i < chats; i++) {
    const k = `k-${i}`;
    const t = tid(k);
    switch (i % 8) {
      case 0: { const n = say(t, "agent", k, "pick one", { card: card("pat@example.com") }); if (i % 16 === 0) store.dismiss("pat@example.com", t, n); break; }
      case 1: say(t, "agent", k, "for pat", { card: card("pat@example.com") }); say(t, "agent", k, "for lin", { card: card("lin@example.com") }); break;
      case 2: say(t, "agent", k, "card", { card: card("pat@example.com") }); say(t, "person", "pat@example.com", "done"); turn(k, "need_help"); say(t, "agent", k, "may I go on?"); break;
      case 3: say(t, "agent", k, "may I use the key?", { card: vault }); break;
      case 4: { const n = say(t, "agent", k, "card", { card: card("lin@example.com") }); db.prepare("INSERT INTO closed_cards (thread, n, viewer, at) VALUES (?, ?, ?, ?)").run(t, n, k, T0 - 5000); turn(k, "need_decision"); break; }
      case 5: say(t, "agent", k, "a or b", { options: ["a", "b"] }); break;
      case 6: { say(t, "person", "lin@example.com", "please decide"); const n = say(t, "agent", k, "which way?"); turn(k, "need_decision", [t, n, `1900000000.${String(ts).padStart(6, "0")}`]); break; }
      default: turn(k, "block"); break;
    }
    if (i % 4 === 0) store.keepChat("pat@example.com", t);
    if (i % 5 === 0) store.setPin("pat@example.com", k, true);
    if (i % 2 === 0) store.setRead("pat@example.com", t, 2);
    if (i % 10 === 0 && i + 1 < chats) store.joinThread(t, `k-${i + 1}`, "cl");
    if (i % 11 === 5) store.dismiss("pat@example.com", t, 1);
  }
  tweaks.more?.({ store, say, tid });
  store.close();
  writeFileSync(join(dir, "config.json"), JSON.stringify({}));
  return dir;
}

type Taken = { entries: { fp: string; text: string; calls: number; steps: number; fullscan: number }[] };

async function measured(r: Readers, op: string, args: Record<string, unknown>) {
  await r.meterAll({ take: true });
  const answer = JSON.parse(await r.read(op, args, "en"));
  const taken = (await r.meterAll({ take: true })) as Taken[];
  const calls = new Map<string, number>();
  let fullscan = 0;
  for (const t of taken) for (const e of t.entries) {
    calls.set(e.text, (calls.get(e.text) ?? 0) + e.calls);
    fullscan += e.fullscan;
  }
  return { answer, calls, fullscan };
}

const ASKS: [string, Record<string, unknown>][] = [
  ["chatMarks", { viewer }],
  ["chatMarks", { viewer, own: true }],
  ["chats", { viewer, archived: true, page: "" }],
];

test("chatMarks and a page of the archive run the same statements at three times the station, and answer as their reference", { skip: readerSkip(binary, "the reader is not built here") }, async () => {
  wall.now = () => T0;
  wall.after = () => () => {};
  wall.every = () => () => {};
  const runs: { calls: Map<string, number>; fullscan: number; chats: number }[][] = [];
  for (const chats of [24, 72]) {
    const data = station(chats);
    const program = readersOf(data, binary);
    const reference = readersOf(data, null);
    try {
      // (what the reads need built, built first)
      for (const [op, args] of ASKS) await program.read(op, args, "en").catch(() => "");
      const sized = [];
      for (const [op, args] of ASKS) {
        const m = await measured(program, op, args);
        assert.deepEqual(m.answer, JSON.parse(await reference.read(op, args, "en")), `${op} ${JSON.stringify(args)} at ${chats}`);
        if (op === "chatMarks") {
          for (const sql of m.calls.keys()) assert.doesNotMatch(sql, /archive_suggestions|archive_verdicts/i);
        }
        sized.push({ calls: m.calls, fullscan: m.fullscan, chats });
      }
      // Exercise live marks at both sizes.
      const marks = JSON.parse(await program.read("chatMarks", { viewer }, "en"));
      assert.deepEqual(marks.verdicts, {});
      assert.deepEqual(marks.suggested, []);
      assert.equal(marks.reviews, false);
      for (const part of ["card", "need"]) assert.ok(Object.keys(marks[part]).length > 0, `${part} empty at ${chats}`);
      assert.ok(marks.kept.length > 0 && marks.dismissed.length > 0, `marks at ${chats}`);
      runs.push(sized);
    } finally {
      program.close();
      reference.close();
    }
  }
  for (let i = 0; i < ASKS.length; i++) {
    const [small, big] = [runs[0]![i]!, runs[1]![i]!];
    const label = `${ASKS[i]![0]} ${JSON.stringify(ASKS[i]![1])}`;
    // (a statement run once a chat more at three times: an N+1; one run once where the smaller station's data took no
    // such branch, as a page with two pins where the smaller had one, is none)
    const grew = [...big.calls].filter(([text, n]) => n > Math.max(1, small.calls.get(text) ?? 0)).map(([text, n]) => `${small.calls.get(text) ?? 0} → ${n}: ${text}`);
    assert.deepEqual(grew, [], `${label}: statements run more at three times`);
    // (the archive a page at a time reads by the indexes of those archived; chatMarks' list of sessions is a scan the
    // scale gate's FULLSCAN names)
    if (ASKS[i]![0] === "chats") assert.equal(big.fullscan, 0, `${label}: a table read whole`);
  }
});

/// A copy of a station's database with its statistics gathered (ANALYZE), opened.
function analyzedCopy(data: string): DatabaseSync {
  const dir = mkdtempSync(join(tmpdir(), "chat-marks-analyzed-"));
  dirs.push(dir);
  const src = new DatabaseSync(join(data, "stillfail.db"));
  src.exec(`VACUUM INTO '${join(dir, "analyzed.db")}'`);
  src.close();
  const db = new DatabaseSync(join(dir, "analyzed.db"));
  db.exec("ANALYZE");
  return db;
}

/// A statement of chatmarks.pion's (or of another source's), by its name there.
function statement(source: string, name: string): string {
  const m = source.match(new RegExp(`pub let ${name} : String = ("(?:[^"\\\\]|\\\\.)*")`));
  assert.ok(m, `no ${name} in the source`);
  return JSON.parse(m[1]!) as string;
}

test("the marks' statements read by the chats' ids, through indexes", () => {
  const source = readFileSync(new URL("../../pion/station/packages/readops_views/src/chatmarks.pion", import.meta.url), "utf8");
  assert.doesNotMatch(source, /archive_suggestions|archive_verdicts/i);
  const data = station(8);
  // (the index CLOSED_CARDS_ONCE_SQL reads by, as the closed-card lookup builds it)
  const made = new DatabaseSync(join(data, "stillfail.db"));
  made.exec("CREATE INDEX IF NOT EXISTS closed_cards_thread_at ON closed_cards (thread, at)");
  made.close();
  const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
  try {
    for (const [name, args] of [
      ["MARKS_THREADS_SQL", ["[1,2,3]"]],
      ["DISMISSED_KEPT_SQL", ["pat@example.com", "[1,2,3]"]],
      ["KEPT_OF_SQL", ["pat@example.com", "[1,2,3]"]],
      ["DISMISSED_OF_SQL", ["pat@example.com", "[1,2,3]"]],
      ["CARDS_AT_ONCE_SQL", ["[1,2,3]"]],
      ["CARDS_ONLY_AT_ONCE_SQL", ["[1,2,3]"]],
      ["CARDS_CARD_ONLY_SQL", ["[1,2,3]"]],
      ["CARDS_OPTS_ONLY_SQL", ["[1,2,3]"]],
      ["THREADS_WITH_CARD_ONLY_SQL", ["[1,2,3]"]],
      ["THREADS_WITH_OPTS_ONLY_SQL", ["[1,2,3]"]],
    ] as const) {
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${statement(source, name)}`).all(...args) as { detail: string }[]).map((r) => r.detail).join("\n");
      // (only the ids given, json_each's, are read through; every table by an index)
      for (const line of plan.split("\n")) assert.doesNotMatch(line, /^(?!.*\bVIRTUAL TABLE INDEX\b)SCAN (?!j\b)/, `${name}:\n${plan}`);
      assert.match(plan, /SEARCH/, `${name}:\n${plan}`);
      // (in the chats' order as json_each gives them, each chat's rows as its index does: nothing sorted)
      assert.doesNotMatch(plan, /TEMP B-TREE/, `${name}:\n${plan}`);
    }
    // (whether the store holds any card, options or system card: each table's first row by an index, none read
    // through; the cards closed lately behind the same probe of closed_cards)
    const chatparts = readFileSync(new URL("../../pion/station/packages/readops_chats/src/chatparts.pion", import.meta.url), "utf8");
    for (const analyzed of [false, true]) {
      const plans = analyzed ? analyzedCopy(data) : db;
      const plan = (sql: string, ...args: (string | number)[]) => (plans.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((r) => r.detail).join("\n");
      // (the sessions listed by sessions_live in its order, only their key and workspace: no session's wide columns)
      const live = statement(source, "LIVE_SESSION_KEYS_SQL");
      assert.match(live, /^SELECT key, ws FROM /);
      const livePlan = plan(live);
      assert.match(livePlan, /^SCAN sessions USING INDEX sessions_live$/m, livePlan);
      assert.doesNotMatch(livePlan, /TEMP B-TREE/, livePlan);
      // (sessions and threads by their keys, driven from json_each)
      for (const name of ["SESSION_KEYS_OF_SQL", "SESSION_BRIEFS_OF_SQL", "SESSION_BRIEFS_OLD_OF_SQL", "OWN_THREADS_OF_SQL"]) {
        const p = plan(statement(source, name), name === "OWN_THREADS_OF_SQL" ? "[1,2,3]" : '["k-0","k-1"]');
        assert.match(p, /^SCAN j VIRTUAL TABLE INDEX/m, `${name}:\n${p}`);
        assert.match(p, /^SEARCH (s|t) USING ((COVERING )?INDEX \w+ \(key=\?\)|INTEGER PRIMARY KEY \(rowid=\?\))$/m, `${name}:\n${p}`);
        assert.doesNotMatch(p, /TEMP B-TREE|AUTOMATIC|^SCAN (s|t)\b/m, `${name}:\n${p}`);
      }
      // (each session's latest turn by turns_by_session, none read through)
      for (const name of ["LAST_NEED_TURNS_SQL", "LAST_NEED_TURNS_ALL_SQL"]) {
        const p = plan(statement(chatparts, name), '["k-0","k-1"]');
        assert.match(p, /SEARCH turns USING (COVERING )?INDEX turns_by_session \(session_key=\?\)/, `${name}:\n${p}`);
        assert.match(p, /SEARCH t USING INTEGER PRIMARY KEY \(rowid=\?\)/, `${name}:\n${p}`);
        assert.doesNotMatch(p, /^SCAN (t|turns)\b|TEMP B-TREE|AUTOMATIC/m, `${name}:\n${p}`);
      }
      if (analyzed) plans.close();
    }
    for (const [name, sql, args] of [
      ["CARDS_EXISTS_WITH_SYS_SQL", statement(source, "CARDS_EXISTS_WITH_SYS_SQL"), []],
      ["CARDS_EXISTS_SQL", statement(source, "CARDS_EXISTS_SQL"), []],
      ["CLOSED_CARDS_ONCE_SQL", statement(chatparts, "CLOSED_CARDS_ONCE_SQL"), ["[1,2,3]", 0]],
    ] as const) {
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((r) => r.detail);
      for (const line of plan) {
        if (!line.startsWith("SCAN ")) continue;
        assert.match(line, /^SCAN (j VIRTUAL TABLE INDEX\b|g$|CONSTANT ROW$|pending_system_cards( EXISTS)?$|\w+ (EXISTS )?USING (COVERING )?INDEX \w+$)/, `${name}:\n${plan.join("\n")}`);
        assert.doesNotMatch(line, /^SCAN entries$/, `${name}:\n${plan.join("\n")}`);
      }
      assert.doesNotMatch(plan.join("\n"), /TEMP B-TREE|LIST SUBQUERY/, `${name}:\n${plan.join("\n")}`);
    }
  } finally {
    db.close();
  }
});

const DECLARED = ["final", "waiting", "need_human", "block", "need_help", "need_decision"];

/// chatMarks' asks of a station: whole, the viewer's own, and scoped (live, archived and unknown sessions, two chats).
function asksOf(data: string): [string, Record<string, unknown>][] {
  const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
  const tid = (k: string) => Number((db.prepare("SELECT thread FROM thread_sessions WHERE session = ?").get(k) as { thread: number }).thread);
  const threads = [tid("k-2"), tid("k-3"), tid("k-6")];
  db.close();
  const sessions = ["k-0", "k-1", "k-2", "k-4", "k-6", "k-7", "k-8", "k-10", "k-11", "nope", "k-0"];
  return [
    ["chatMarks", { viewer }],
    ["chatMarks", { viewer, own: true }],
    ["chatMarks", { viewer, scope: { sessions, threads } }],
    ["chatMarks", { viewer, scope: { sessions: [], threads } }],
  ];
}

test("chatMarks answers as its reference whatever its sessions' latest turns say, and reads only those that need a person", { skip: readerSkip(binary, "the reader is not built here") }, async () => {
  wall.now = () => T0;
  wall.after = () => () => {};
  wall.every = () => () => {};
  // (a card in a listed chat by an archived session, by one of another chat and by no session at all: their names read
  // beside the chat's own)
  const strangers: Tweaks["more"] = ({ store, say, tid }) => {
    // (chats opened by others, in an order other than the list's: openers and opened follow the list's)
    const open = store.db.prepare("INSERT INTO opened_chats (child_station, child, parent_station, parent, key, title, created_at) VALUES ('', ?, '', ?, ?, ?, ?)");
    for (const [child, parent] of [["k-10", "k-0"], ["k-2", "k-8"], ["k-6", "k-4"], ["k-12", "k-14"]] as const) open.run(child, parent, `o-${child}`, `opened ${child}`, T0 - 1000);
    const card = { type: "options", options: [{ label: "Yes" }], assignee: "lin@example.com" };
    say(tid("k-0"), "agent", "k-1", "from an archived chat", { card });
    say(tid("k-2"), "agent", "k-4", "from another chat", { card: { ...card, assignee: "pat@example.com" } });
    say(tid("k-6"), "agent", "ghost", "from no session", { card });
    say(tid("k-8"), "agent", "k-5", "from an archived chat of no listed chat's", { card: { ...card, assignee: "pat@example.com" } });
  };
  const variants: [string, Tweaks, (db: DatabaseSync) => void][] = [
    // (no turn ever needed a person)
    ["none", { declared: () => null, more: ({ store }) => void store.db.exec("UPDATE turns SET declared = 'final' WHERE declared = 'need_human'") }, () => {}],
    ["mixed", { declared: (i) => DECLARED[i % DECLARED.length]!, more: strangers }, () => {}],
    // (a store from before turns_waiting and sessions' original_runtime)
    ["old", { declared: (i) => DECLARED[(i + 3) % DECLARED.length]!, more: strangers }, (db) => {
      db.exec("DROP INDEX IF EXISTS turns_waiting");
      for (const r of db.prepare("SELECT type, name FROM sqlite_master WHERE type IN ('index', 'trigger') AND sql LIKE '%original_runtime%'").all() as { type: string; name: string }[]) db.exec(`DROP ${r.type.toUpperCase()} ${r.name}`);
      db.exec("ALTER TABLE sessions DROP COLUMN original_runtime");
    }],
  ];
  for (const [name, tweaks, after] of variants) {
    const data = station(24, tweaks);
    const db = new DatabaseSync(join(data, "stillfail.db"));
    after(db);
    const waiting = db.prepare("SELECT count(*) AS n FROM turns WHERE declared IN ('block', 'need_help', 'need_human', 'need_decision')").get() as { n: number };
    db.close();
    const program = readersOf(data, binary);
    const reference = readersOf(data, null);
    try {
      for (const [op, args] of asksOf(data)) await program.read(op, args, "en").catch(() => "");
      for (const [op, args] of asksOf(data)) {
        const label = `${name}: ${op} ${JSON.stringify(args)}`;
        const m = await measured(program, op, args);
        // (byte for byte: its keys and lists in the reference's order too)
        assert.equal(await program.read(op, args, "en"), await reference.read(op, args, "en"), label);
        const ran = [...m.calls.keys()];
        const asked = ran.some((s) => /t\.wait_watch FROM json_each/.test(s));
        if (args.own === true) {
          assert.ok(!asked && !ran.some((s) => /FROM turns WHERE declared IN/.test(s)), `${label}: no turn read`);
          continue;
        }
        // (no session's wide columns: neither the listed sessions nor those whose names are read)
        assert.ok(!ran.some((s) => /SELECT \* FROM sessions INDEXED BY sessions_live/.test(s) || /SELECT s\.\* FROM json_each\(\?\) j CROSS JOIN sessions\b/.test(s)), `${label}: ${ran.join("\n")}`);
        if (name === "none") {
          assert.equal(waiting.n, 0);
          assert.deepEqual(m.answer.need, {}, label);
        }
        // (the chats' names read their agents' sessions at once: one by one only the card's author with no session)
        if (name !== "none" && args.scope === undefined) assert.ok((m.calls.get("SELECT * FROM sessions WHERE key = ?") ?? 0) <= 2, `${label}: ${ran.join("\n")}`);
        if (name === "mixed" && args.scope === undefined) {
          assert.ok(waiting.n > 0 && asked, label);
          assert.ok(Object.keys(m.answer.need).length > 0 && Object.keys(m.answer.card).length > 0, `${label}: ${JSON.stringify(m.answer)}`);
        }
      }
    } finally {
      program.close();
      reference.close();
    }
  }
});
