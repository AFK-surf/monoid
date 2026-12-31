// What each read the reader answers runs of the station's database, held to what it answers as the station grows
// (scripts/scale-gate.ts): a station of a size and of three times it (support/scale/fixture.ts `SIZES`: the larger the
// real large station's, some 1,500 chats a month and 12,000 turns), every read asked as the station asks it, each
// counted by the statement kernel in the reader that answered it (stillfail-pion `meter`): calls, steps, full-scan
// steps, automatic indexes, and the pages it touched (the reader's cache let go before it and large enough to let none
// go during it: misses are pages touched).
//
// The reader is asked straight (support/read/reader.ts), at the fixture's `T0`. The indexes its reads take are made
// first by the builders that make them on a station (`INDEXES`).
//
// Every read the reader answers (reader_data lib.pion `MOVED_OPS`) is measured or in `NOT_MEASURED` with why; what the
// gate finds over now is in scale-reads-known.ts, which only falls. The last tests hold reads bounded by something else
// than the station's size: a chat's length, its corrections, a window of time, a search's budget.
//
//   node ../scripts/native.ts run pion-reader -- node --test test/scale-reads.test.ts
//   SCALE_READS_PRINT=1 ... (every violation, and the tables as they would be)

import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { type Run, type Sums, dropOneFails, held, judge, pagesOver, said, wouldBe } from "../../scripts/scale-gate.ts";
import { digest } from "../../shared/digest.ts";
import { readerSkip } from "./prereq.ts";
import { ANSWER_GROWS, FULLSCAN, GROWS_RUN, KNOWN_RUN, KNOWN_TEN, WHY } from "./scale-reads-known.ts";
import { type Meter, Reader, Search, built, readerBinary } from "./support/read/reader.ts";
import { DAYS, SCALE_WS, SIZES, type ScaleSize, T0 } from "./support/scale/fixture.ts";
import { fixtureOf } from "./support/scale/fixture-file.ts";
import { insert, openStore } from "./support/store/fresh.ts";

const skip = readerSkip(readerBinary, "the station's reader (stillfail-pion) is not given");
const pion = (path: string) => readFileSync(new URL(`../../pion/${path}`, import.meta.url), "utf8");

/// The larger size measured: three times the station, or ten in the daily run (`SCALE_BIG=ten`: held to `KNOWN_TEN`
/// alone, every entry to its number and taken out once nothing fails it, the tables kept at three only to their whys).
const DAILY = process.env.SCALE_BIG === "ten";
const BIG = DAILY ? SIZES.ten : SIZES.three;
const print = process.env.SCALE_READS_PRINT === "1";
const DAY = 86_400_000;

/// The reads not measured, and why.
const NOT_MEASURED: Record<string, string> = {
  checkpoint: "writes the log into the database: no read",
  memory: "reads the agents' memory files, not the database",
  machineSessions: "reads this machine's Claude Code and Codex transcripts on disk, not the database",
  machineSession: "reads one transcript of this machine's on disk, not the database",
  sessionPlace: "reads a file a message names, and git, on disk",
  tailRead: "reads a transcript's tail on disk",
  timeline: "reads a session's transcript pages on disk",
  transcriptState: "reads where a transcript's reading stands on disk",
  transcriptFile: "reads a session's transcript file on disk",
  widgetState: "reads a widget's state file on disk",
  job: "the fixture keeps no jobs yet",
  jobLog: "the fixture keeps no jobs yet",
  internalJobsEnds: "the fixture keeps no jobs yet",
  resourceChats: "the fixture keeps no devices yet",
  internalMeshControl: "the fixture keeps no mesh registrations yet",
};

/// The reads a member's device asks the station for by a route (reader_serve proto.pion `route_read`, `chats_read` and
/// `changed_read`, which answer them on every station), each measured here or in `NOT_MEASURED`.
const ROUTED = ["changed", "chatMarks", "chatRows", "chats", "entries", "job", "jobLog", "letters", "openJobs", "session", "sessions", "sharedChats", "thread", "threads", "timeline"];

/// The indexes the reads take that a station makes in the background, by their builders, of every session and workspace.
const INDEXES = (size: ScaleSize): [string, { [more: string]: unknown }[]][] => [
  ["recent-chat", [{ scope: JSON.stringify([null, null]) }]],
  ["cc-index", Array.from({ length: size.chats }, (_, i) => ({ session: `k-${i}` }))],
  ["outflow-chats", [{ scope: `W${SCALE_WS}` }]],
];

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/// A data directory of the fixture of `size`, its database copied in.
function stationOf(name: string, size: ScaleSize): string {
  const dir = mkdtempSync(join(tmpdir(), `scale-reads-${name}-`));
  dirs.push(dir);
  mkdirSync(join(dir, "archive"), { recursive: true });
  copyFileSync(fixtureOf(name, size), join(dir, "stillfail.db"));
  return dir;
}

const viewer = { email: "pat@example.com", home: true, workspace: SCALE_WS, slack: [], workspaces: [SCALE_WS], roles: { [SCALE_WS]: "owner" } };

/// The reads told the time they are asked at, and the words the station says itself in them.
const TIMED: Record<string, Record<string, string>> = {
  ...Object.fromEntries(["sharedOf", "sharedChats", "chatMarks", "entries", "letters", "summary", "sessions", "session", "threads", "thread", "chats", "chatRows", "openJobs", "usage"].map((op) => [op, {}])),
  turnNotices: { localPage: "Local admin page", admin: "Admin", file: "(File)", untitled: "New chat" },
  saidNotices: { localPage: "Local admin page", admin: "Admin", file: "(File)", untitled: "New chat" },
  outflowChats: { localPage: "Local admin page", admin: "Admin", untitled: "New chat", directMessage: "DM" },
};
/// `args` of the read `op` as the station gives them (a changed list's own args the same).
const given = (op: string, args: Record<string, unknown>): Record<string, unknown> =>
  op === "changed" ? { ...args, args: given(args.op as string, args.args as Record<string, unknown>) }
    : TIMED[op] === undefined ? args : { ...args, words: TIMED[op], now: T0 };

/// Each read asked, as the station asks it, of the station's newest chat (its session `k-<n-1>`, its thread).
/// `mid`: where a page of the archive halfway through it begins (`<when>:<key or chat id>`, as a page before says it).
function asks(size: ScaleSize, thread: number, mid = ""): [string, string, Record<string, unknown>][] {
  const key = `k-${size.chats - 1}`;
  const now = T0;
  const since = T0 - (DAYS + 1) * DAY;
  return [
    ["historyPendingCard", "historyPendingCard", { thread }],
    ["statePendingCard", "statePendingCard", { threads: [thread] }],
    ["deliveryCardState", "deliveryCardState", { thread, n: 2 }],
    ["reviewPendingCard", "reviewPendingCard", { thread }],
    ["stateQuestion", "stateQuestion", { key, ts: `${1_700_000_000 + size.chats - 1}.000200`, threads: [thread] }],
    ["pendingDeliveries", "pendingDeliveries", { key }],
    ["latestMessages", "latestMessages", { thread, limit: 10 }],
    ["chatHistoryMessages", "chatHistoryMessages", { thread, limit: 10 }],
    ["openedChatSaid", "openedChatSaid", { thread, author: key, agentOnly: false }],
    ["sessionsAtWork", "sessionsAtWork", { processes: [key] }],
    ["recentConnectPeople", "recentConnectPeople", { connect: "cl", limit: 10 }],
    ["usageTurns", "usageTurns", { session: key, from: 0, until: now }],
    ["usageCalls", "usageCalls", { session: key, from: "0", to: String(now), beforeAt: String(now), beforeSeq: "0", limit: 10, viewer }],
    ["outflowMessages", "outflowMessages", { thread }],
    ["archiveLook", "archiveLook", { now, after: DAY, slackAfter: DAY }],
    ["recentChatList", "recentChatList", { ws: null, home: null, limit: 10 }],
    ["searchChatList", "searchChatList", { ws: null, home: null, query: "Chat 4", limit: 10 }],
    ["threadList", "threadList", {}],
    ["sharedOf", "sharedOf", { sessions: [key], threads: [thread] }],
    ["sharedChats", "sharedChats", { viewer, sessions: [key], threads: [thread] }],
    ["chatMarks", "chatMarks", { viewer }],
    ["entries", "entries", { thread: String(thread), params: {}, viewer }],
    ["letters", "letters", { thread: String(thread), params: {}, viewer }],
    ["summary", "summary", { key, viewer }],
    ["sessions", "sessions", { connect: null, archived: false, viewer, lang: "en" }],
    ["session", "session", { key, viewer }],
    ["threads", "threads", { viewer, session: null, lang: "en" }],
    ["threads active", "threads", { viewer, session: null, lang: "en", archived: false }],
    ["threads active page", "threads", { viewer, session: null, lang: "en", archived: false, page: "" }],
    ["threads active page mid", "threads", { viewer, session: null, lang: "en", archived: false, page: String(thread) }],
    ["thread", "thread", { id: String(thread), viewer }],
    ["turnNotices", "turnNotices", { key, since: 0, ended: null, lang: "en", now }],
    ["saidNotices", "saidNotices", { thread, entries: [{ n: 1, kind: "message", authorKind: "person", author: "pat@example.com", text: "hello", at: now }], since: 0, lang: "en", now }],
    ["chats", "chats", { viewer, archived: false }],
    ["chats archived", "chats", { viewer, archived: true }],
    ["chats archived page", "chats", { viewer, archived: true, page: "" }],
    ["chats archived page mid", "chats", { viewer, archived: true, page: mid }],
    ["chatRows", "chatRows", { viewer, sessions: [key], threads: [thread], archived: false }],
    ["outflowChats", "outflowChats", { ws: { workspace: SCALE_WS, home: false }, since, limit: 1000 }],
    ["openJobs", "openJobs", { viewer }],
    ["usage", "usage", { from: now - DAY, to: now, tz: 0, viewer }],
    ["usageRecap", "usageRecap", { year: String(new Date(now).getUTCFullYear()), tz: "0", reading: false, viewer: { ...viewer, email: "pat@example.com" } }],
    ["usageWorkload", "usageWorkload", { from: String(now - DAY), to: String(now), stepMs: String(15 * 60_000), asOf: String(now), viewer }],
    ["outflowUsage", "outflowUsage", { from: now - DAY, to: now, tz: 0, viewer }],
    ["internalCardEditPage", "internalCardEditPage", { thread, target: "1", before: null }],
    ["internalCardMessagePage", "internalCardMessagePage", { thread, target: "1", before: null }],
    ["internalProfileHours", "internalProfileHours", { quotaFromHour: 0, spendFromHour: 0, speedFromQuarter: 0 }],
    ["changed chats", "changed", { op: "chats", args: { viewer, archived: false }, id: "id", held: {} }],
    ["changed sharedChats", "changed", { op: "sharedChats", args: { viewer, sessions: null, threads: null }, id: "id", held: {} }],
    ["changed sessions", "changed", { op: "sessions", args: { connect: null, archived: false, viewer, lang: "en" }, id: "key", held: {} }],
    ["changed threads", "changed", { op: "threads", args: { viewer, session: null, lang: "en" }, id: "id", held: {} }],
    ["changed threads active", "changed", { op: "threads", args: { viewer, session: null, lang: "en", archived: false }, id: "id", held: {} }],
  ];
}

/// What the reader's meter took, by fingerprint; the pages touched beside.
function summed(taken: Meter, text: Map<string, string>, what: string): { sql: Record<string, Sums>; pages: number } {
  const sql: Record<string, Sums> = {};
  let pages = 0;
  assert.equal(taken.other.calls, 0, `${what}: the reader's meter spilled statements into other`);
  for (const e of taken.entries) {
    text.set(e.fp, e.text);
    const w = (sql[e.fp] ??= [0, 0, 0, 0, 0, 0]);
    w[0] += e.calls;
    w[1] += e.steps;
    w[2] += e.fullscan;
    w[3] += e.sorts;
    w[4] += e.autoindex;
    w[5] = Math.max(w[5], e.stepsMax);
    pages += e.misses;
  }
  return { sql, pages };
}

/// What a read gives out: how many items its first list says (`chats`, `rows`, `items`, ...), else its bytes.
function outOf(text: string): number {
  try {
    const v = JSON.parse(text);
    if (Array.isArray(v)) return v.length;
    for (const k of ["chats", "rows", "items", "entries", "sessions", "threads", "messages", "letters", "people"]) if (Array.isArray(v?.[k])) return v[k].length;
  } catch {}
  return Buffer.byteLength(text);
}

/// A read asked with nothing held: what it answered, ran and touched.
async function run(reader: Reader, op: string, args: Record<string, unknown>, text: Map<string, string>, what: string): Promise<{ answer: string; run: Run & { pages: number } }> {
  await reader.meter({ take: true, cold: true });
  const answer = await reader.read(op, given(op, args)).catch((e: Error) => {
    throw new Error(`${what}: ${e.message}`);
  });
  const { sql, pages } = summed(await reader.meter({ take: true }), text, what);
  return { answer, run: { sql, out: outOf(answer), pages } };
}

// The same entries read with a reference attached to a gap, or one message with its latest edit.
async function around(reader: Reader, name: string, text: Map<string, string>, thread: number, answer: string) {
  const page = JSON.parse(answer);
  assert.equal(Object.hasOwn(page, "seq"), false);
  assert.equal(page.last, 10);
  assert.equal(page.entries.length, 10);
  const target = page.entries[4];
  assert.equal(target.n, 5);
  assert.ok(typeof target.ts === "string" && target.ts.length > 0);
  const runs: Record<string, Run & { pages: number }> = {};
  const last = page.last;
  for (const [label, params, expected] of [
    ["entries around hit", [["from", "1"], ["to", "2"], ["aroundTs", target.ts]], { last, entries: page.entries, seq: 5 }],
    ["entries around miss", [["from", "1"], ["to", "2"], ["aroundTs", "missing"]], { last, entries: [], seq: null }],
    ["entry merged", [["from", "5"], ["to", "5"], ["merged", "1"]], { last, entries: [target] }],
  ] as const) {
    const what = `${name} ${label}`;
    const one = await run(reader, "entries", { thread: String(thread), params, viewer }, text, what);
    assert.ok(Object.keys(one.run.sql).length > 0, what);
    assert.deepEqual(JSON.parse(one.answer), expected, what);
    runs[label] = one.run;
  }
  return runs;
}

// The usage page's year, a day a row, and two of its days.
async function dailyUsage(reader: Reader, name: string, text: Map<string, string>) {
  const end = (Math.floor(T0 / DAY) + 1) * DAY;
  const runs: Record<string, Run & { pages: number }> = {};
  const index = { daily: "index", history: true, historyRange: { from: end - 365 * DAY, to: end }, from: end - 60 * DAY };
  const blocks = { daily: "blocks", parts: [60, 1].map((n) => new Date(end - n * DAY).toISOString().slice(0, 10) + ".0").join(","), from: 0 };
  for (const args of [index, blocks]) {
    const label = "usage " + args.daily;
    const one = await run(reader, "usage", { ...args, to: "9223372036854775807", tz: 0, viewer, remoteRuns: false }, text, `${name} ${label}`);
    assert.ok(Object.keys(one.run.sql).length > 0);
    if (print) console.log(name, label, "steps", Object.values(one.run.sql).reduce((n, v) => n + v[1], 0), "pages", one.run.pages);
    assert.equal(JSON.parse(one.answer).daily, 1);
    runs[label] = one.run;
  }
  return runs;
}

/// Each read at `size`: what it ran and touched, and gave out.
async function measured(name: string, size: ScaleSize, text: Map<string, string>): Promise<Record<string, Run & { pages: number }>> {
  const data = stationOf(name, size);
  const [thread, mid] = (() => {
    const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
    try {
      // (the archive's items as its pages go: the last of the page before the one halfway)
      const items = (db.prepare(ARCHIVED_ITEMS).get() as { n: number }).n;
      const before = db.prepare(`${ARCHIVED_ORDER} LIMIT 1 OFFSET ?`).get(Math.max(0, Math.floor(items / 2 / ARCHIVE_PAGE) * ARCHIVE_PAGE - 1)) as { at: number; id: string };
      return [Number((db.prepare("SELECT thread FROM thread_sessions WHERE session = ?").get(`k-${size.chats - 1}`) as { thread: number }).thread), `${before.at}:${before.id}`] as const;
    } finally {
      db.close();
    }
  })();
  // (the station's own connection, open beside its readers and builders as it always is: what they write stays in the
  // store's log, as on a station)
  const station = openStore(join(data, "stillfail.db"));
  for (const [kind, of] of INDEXES(size)) await built(data, kind, of);
  // (what the station keeps of itself that a reader is told once: its people's names and its sessions at work, a tenth
  // of its chats each, so they grow with it as a station's do)
  const tenth = Array.from({ length: size.chats / 10 }, (_, i) => i);
  const reader = new Reader(data, { names: tenth.map((i) => [`p${i}@example.com`, `Person ${i}`]), processes: tenth.map((i) => [`k-${i}`, "claude"]), clientKeys: [] });
  const out: Record<string, Run & { pages: number }> = {};
  try {
    // (the reader started and its first statements, of no read's, taken away)
    await reader.read("threadList", {});
    await reader.meter({ take: true });
    let page = "";
    for (const [label, op, args] of asks(size, thread, mid)) {
      const one = await run(reader, op, args, text, `${name} ${label}`);
      out[label] = one.run;
      if (label === "entries") page = one.answer;
    }
    // (a journey of this test's alone, made to be an N+1: each listed session read again by its key to answer the
    // first, so its reads grow with the station while its answer stays one)
    await reader.meter({ take: true, cold: true });
    const listed = JSON.parse(await reader.read("sessions", given("sessions", { connect: null, archived: false, viewer, lang: "en" })));
    const keys = (Array.isArray(listed) ? listed : listed.sessions ?? []).map((x: { key: string }) => x.key);
    let first = "";
    // (every key read: `first ||= await read(...)` stopped at the first, leaving the list's own N+1s all it measured)
    for (const k of keys) {
      const one = await reader.read("session", given("session", { key: k, viewer }));
      first ||= one;
    }
    out[INJECTED] = { ...summed(await reader.meter({ take: true }), text, `${name} injected`), out: Math.min(1, first.length) };
    Object.assign(out, await dailyUsage(reader, name, text));
    Object.assign(out, await around(reader, name, text, thread, page));
  } finally {
    await reader.close();
    station.close();
  }
  return out;
}

/// How many items a page of the archive has (readops_chats viewerrows.pion ARCHIVE_PAGE), and its items in the order its
/// pages go (ARCHIVED_ITEMS_SQL).
const ARCHIVE_PAGE = 50;
const ARCHIVED_ORDER = `SELECT at, id FROM (SELECT key AS id, archived_at AS at FROM sessions WHERE archived_at IS NOT NULL AND (conv IS NULL OR conv = key)
  UNION ALL SELECT CAST(id AS TEXT) AS id, hidden_at AS at FROM threads WHERE hidden_at IS NOT NULL) ORDER BY at DESC, id DESC`;
const ARCHIVED_ITEMS = `SELECT COUNT(*) AS n FROM (${ARCHIVED_ORDER})`;

/// The journey this test makes an N+1 of, to see the gate fail it (never in the tables).
const INJECTED = "injected: a session read for each listed";

test("every read a device's route is answered by is measured here, or said why not", () => {
  const measuredOps = new Set(asks(SIZES.one, 1).map(([, op]) => op));
  const proto = pion("station/packages/reader_serve/src/proto.pion");
  // (a read named where its route gives it; entries and letters are one route's, by its last part; the chats' four are
  // chats_read's)
  const routed = new Set([...proto.matchAll(/Route::Read\(\s*"(\w+)"|Some\(\(\s*"(\w+)",/g)].map((m) => m[1] ?? m[2]!));
  const byPart = proto.match(/parts\[3\] == "threads" && \(parts\[5\] == "(\w+)" \|\| parts\[5\] == "(\w+)"\)[^]*?Route::Read\(\s*parts\[5\],/);
  assert.ok(byPart, "route_read gives a thread's logs by their name");
  // (nothing else names its read by what it computes: `op` is chats_read's)
  assert.deepEqual([...proto.matchAll(/=> Route::Read\((?!\s*")(\w[^,)]*)|^ +Route::Read\(\s*(?!\s|"|_)([^,)]+),/gm)].map((m) => m[1] ?? m[2]), ["op", "parts[5]"]);
  assert.deepEqual([...routed, byPart[1]!, byPart[2]!].sort(), ROUTED);
  assert.deepEqual(ROUTED.filter((op) => !measuredOps.has(op) && NOT_MEASURED[op] === undefined), [], "a device's reads neither measured nor in NOT_MEASURED");
});

test("every read the reader answers is measured, or said why not", () => {
  const list = pion("station/packages/reader_data/src/lib.pion").match(/^let MOVED_OPS : ImmArray\[String\] = \[([^\]]+)\]/m)?.[1] ?? "";
  const ops = [...list.matchAll(/"(\w+)"/g)].map((m) => m[1]!);
  assert.ok(ops.length > 50, "reader_data's list of its reads is read");
  const measuredOps = new Set(asks(SIZES.one, 1).map(([, op]) => op));
  assert.deepEqual(ops.filter((op) => !measuredOps.has(op) && NOT_MEASURED[op] === undefined), [], "reads neither measured nor in NOT_MEASURED");
  assert.deepEqual([...measuredOps].filter((op) => !ops.includes(op)), [], "a read measured the reader does not list");
  assert.deepEqual(Object.keys(NOT_MEASURED).filter((op) => measuredOps.has(op) || (!ops.includes(op) && op !== "checkpoint")), [], "NOT_MEASURED names a read measured, or none the reader answers");
});

// Scale the number of corrections on the same thread. Asking near the end must seek
// directly into each log even when nearly the entire revision range precedes the cursor.
test("revised entries and letters seek past earlier corrections", { skip }, async () => {
  const measure = async (count: number) => {
    const data = mkdtempSync(join(tmpdir(), "scale-corrections-"));
    dirs.push(data);
    const db = openStore(join(data, "stillfail.db"));
    try {
      db.exec(`
        INSERT INTO threads(id,surface,channel,thread_ts,created_at) VALUES(1,'chat','CHAT','1',1);
        WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<${count})
          INSERT INTO entries(thread,n,kind,author_kind,author,text,at) SELECT 1,i,'message','person','pat@example.com','test',i FROM seq;
        INSERT INTO letters(thread,n,ts,author_kind,author,text,at,letter)
          SELECT thread,n,n,author_kind,author,text,at,'{}' FROM entries;
        UPDATE entries SET attachments='[]';
        UPDATE letters SET attachments='[]';
      `);
    } finally { db.close(); }
    const reader = new Reader(data);
    const runs: Record<string, Run & { pages: number }> = {};
    try {
      for (const [op, through] of [["entries", count], ["letters", count * 2]] as const) {
        const args = { thread: 1, params: { revisedAfter: String(through - 8), limit: "8" }, viewer };
        await reader.read(op, given(op, args));
        const one = await run(reader, op, args, new Map(), op);
        const page = JSON.parse(one.answer);
        assert.equal(page.revisedThrough, through);
        assert.equal(page[op].length, 8);
        runs[op] = { ...one.run, out: page[op].length };
      }
    } finally { await reader.close(); }
    return runs;
  };
  const one = await measure(SIZES.one.chats);
  const big = await measure(BIG.chats);
  for (const op of ["entries", "letters"]) {
    assert.deepEqual(judge(op, "corrections", one[op]!, big[op]!), []);
    assert.equal(pagesOver(op, "corrections", one[op]!, big[op]!), null);
  }
});

test("what each read runs and touches follows what it answers, not how large the station is", { skip }, async () => {
  const text = new Map<string, string>();
  const one = await measured("one", SIZES.one, text);
  const three = await measured(DAILY ? "ten" : "three", BIG, text);
  const violations = [];
  const answerGrows: string[] = [];
  // (the journey made to grow fails on its calls)
  assert.ok(judge(INJECTED, "station", one[INJECTED]!, three[INJECTED]!).some((v) => v.kind === "calls"), "an N+1 made to grow passed the gate");
  for (const [label, a] of Object.entries(one)) {
    const b = three[label];
    if (b === undefined || label === INJECTED) continue;
    violations.push(...judge(label, "station", a, b));
    const p = pagesOver(label, "station", a, b);
    if (p !== null) violations.push(p);
    const g = a.out > 0 ? b.out / a.out : 1;
    if (g > 1.1 && ANSWER_GROWS[label] === undefined) answerGrows.push(`${label}: its answer grows × ${g.toFixed(2)} with the station (${a.out} → ${b.out}): page it, or say why in ANSWER_GROWS`);
  }
  const [tables, others] = DAILY ? [{ KNOWN_TEN }, { KNOWN_RUN, GROWS_RUN, FULLSCAN }] : [{ KNOWN_RUN, GROWS_RUN, FULLSCAN }, { KNOWN_TEN }];
  const faults = held(violations, tables, WHY, new Set(Object.keys(one)), (fp) => text.get(fp), others);
  for (const [label, why] of Object.entries(ANSWER_GROWS)) {
    const a = one[label];
    const b = three[label];
    if (a === undefined || b === undefined) faults.push(`ANSWER_GROWS: ${label}: measured nowhere`);
    else if (!(a.out > 0 && b.out / a.out > 1.1)) faults.push(`ANSWER_GROWS: ${label}: its answer no longer grows: take it out (${why})`);
  }
  faults.push(...answerGrows);
  if (print) {
    for (const [label, a] of Object.entries(one)) console.log(`${label}: out ${a.out} → ${three[label]?.out}; pages ${a.pages} → ${three[label]?.pages}`);
    console.log(`${violations.map((v) => said(v, (fp) => text.get(fp))).join("\n")}\nThe tables as they would be:\n${JSON.stringify(wouldBe(violations), null, 1)}\nEND TABLES`);
  }
  assert.deepEqual(faults, []);
  // (what each table lists would fail it: each less its first entry, judged again on these counts)
  assert.ok(dropOneFails(violations, tables, WHY, new Set(Object.keys(one)), others), "a table less one entry passes: the gate would let it in");
});

/// A new store, `f` given its connection and its data directory.
async function withStore(name: string, f: (db: DatabaseSync, data: string) => Promise<void> | void): Promise<void> {
  const data = mkdtempSync(join(tmpdir(), `scale-reads-${name}-`));
  dirs.push(data);
  const db = openStore(join(data, "stillfail.db"));
  try {
    await f(db, data);
  } finally {
    db.close();
  }
}

/// How SQLite would run `sql`, a line a step.
const planOf = (db: DatabaseSync, sql: string, ...params: (string | number)[]) =>
  (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map((r) => r.detail);

/// The parts of statements that other packages have, by the name they are called by.
const ELSEWHERE: Record<string, string> = { "builders_core::NOTICE_GONE_SQL": "station/packages/builders_core/src/gone_notices.pion" };

/// The statement `name` of a Pion source, its named parts put in.
function sqlOf(path: string, name: string, source = pion(path)): string {
  const at = source.match(new RegExp(`^(?:pub )?let ${name} : String =\\s*(.+)$`, "m"));
  assert.ok(at, `${path} has ${name}`);
  return [...at[1]!.matchAll(/"((?:[^"\\]|\\.)*)"|(\w+::)?([A-Z][A-Z0-9_]+)/g)].map(([, words, from, part]) => {
    if (words !== undefined) return JSON.parse(`"${words}"`) as string;
    if (from === undefined) return sqlOf(path, part!, source);
    const other = ELSEWHERE[from + part];
    assert.ok(other, `${path}: where ${from}${part} is`);
    return sqlOf(other, part!);
  }).join("");
}

test("entries around a timestamp take one lookup and at most one window, however long the chat", { skip }, () => withStore("around", async (db, data) => {
  const last = "SELECT MAX(n) AS n FROM entries WHERE thread = ?";
  const lookup = "SELECT n FROM entries WHERE thread = ? AND ts = ? AND kind <> ? LIMIT ?";
  const range = "SELECT * FROM entries WHERE thread = ? AND n >= CAST(? AS INTEGER) AND n <= CAST(? AS INTEGER) ORDER BY n";
  const seed = (thread: number, depth: number) => {
    insert(db, "threads", { id: thread, surface: "chat", channel: "CHAT", thread_ts: String(depth), created_at: 1 });
    db.exec(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<${depth})
      INSERT INTO entries(thread,n,ts,kind,author_kind,author,text,at) SELECT ${thread},i,'t'||i,'message','person','pat@example.com','hello',i FROM seq`);
    return { thread, depth };
  };
  const shallow = seed(1, 200);
  const deep = seed(2, 5_000);
  const reader = new Reader(data);
  // (the target in the middle as the chat grows: an index walked from either end would visit more rows)
  const stepsOf = async ({ thread, depth }: { thread: number; depth: number }, hit: boolean) => {
    const n = depth / 2;
    const params = [["from", "1"], ["to", "50"], ["aroundTs", hit ? `t${n}` : "missing"]];
    await reader.meter({ take: true, cold: true });
    const answer = JSON.parse(await reader.read("entries", given("entries", { thread: String(thread), params, viewer: { email: "pat@example.com" } })));
    const meter = await reader.meter({ take: true });
    assert.equal(answer.last, depth);
    assert.equal(answer.seq, hit ? n : null);
    assert.deepEqual(answer.entries.map((e: { n: number; ts: string }) => [e.n, e.ts]), Array.from({ length: hit ? 100 : 0 }, (_, i) => [n - 50 + i, `t${n - 50 + i}`]));
    assert.equal(meter.other.calls, 0);
    const steps = new Map<string, number>();
    for (const s of meter.entries.filter((e) => /\bentries\b/i.test(e.text))) {
      assert.equal(s.calls, 1, s.text);
      assert.ok(s.steps > 0, s.text);
      assert.deepEqual([s.fullscan, s.sorts, s.autoindex], [0, 0, 0], s.text);
      steps.set(s.text, s.steps);
    }
    assert.deepEqual([...steps.keys()].sort(), (hit ? [last, lookup, range] : [last, lookup]).sort());
    return steps;
  };
  try {
    await reader.read("threadList", {});
    for (const hit of [true, false]) {
      const small = await stepsOf(shallow, hit);
      for (const [sql, steps] of await stepsOf(deep, hit)) assert.ok(steps <= small.get(sql)!, `${sql}: ${small.get(sql)} → ${steps} steps`);
    }
  } finally {
    await reader.close();
  }
}));

/// A chat of 1,001 messages and 34 empty ones of the session `s`, each message with a file.
function revisable(db: DatabaseSync): void {
  db.exec(`
    INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at,ws)
      VALUES('s','chat','thread','claude','cc','/w','t',1,1,'w');
    WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<35)
      INSERT INTO threads(id,surface,channel,thread_ts,home,created_at) SELECT i,'chat','CHAT',i,'s',i FROM seq;
    INSERT INTO thread_sessions(thread,session,connect,joined_at) SELECT id,'s','chat',id FROM threads;
    WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<1001)
      INSERT INTO entries(thread,n,kind,author_kind,author,text,at,attachments)
      SELECT 1,i,'message','agent','s','body '||i,i,'[{"name":"a.html","path":"old/a.html","size":3}]' FROM seq;
    INSERT INTO entries(thread,n,kind,target,author_kind,author,text,at) VALUES (1,1002,'edit',1,'agent','s','edit',1002);
    INSERT INTO letters(thread,n,ts,author_kind,author,text,at,letter)
      VALUES (1,1,'1','agent','s','first',1,'{}'), (1,2,'2','agent','s','next',2,'{}');
  `);
}
const lin = { email: "lin@example.com", workspace: "w", home: true };

test("corrected entries come by revision, a page at a time, across a sparse history and repeated corrections", { skip }, () => withStore("revisions", async (db, data) => {
  revisable(db);
  await built(data, "cc-index", [{ session: "s" }]);
  const correct = (n: number, inlinePreview?: string, log = "entries") =>
    db.prepare(`UPDATE OR IGNORE ${log} SET attachments = ? WHERE thread = 1 AND n = ?`).run(JSON.stringify([{ name: "a.html", path: "uploads/a.html", size: 3, inlinePreview }]), n);
  const reader = new Reader(data);
  const read = async (op: string, args: Record<string, unknown>) => JSON.parse(await reader.read(op, given(op, args)));
  const args = { viewer: lin, session: null, lang: "en" };
  const thread = () => read("thread", { viewer: lin, id: "1", lang: "en" });
  const page = (log: string, after: number, limit = 8) => read(log, { viewer: lin, thread: 1, params: [["revisedAfter", String(after)], ["limit", String(limit)]] });
  try {
    const before = await read("threads", args);
    assert.equal(before.length, 35);
    const original = await thread();
    assert.equal("entryRevision" in original || "letterRevision" in original, false);
    for (const n of [900, 2, 710, 202, 1, 320, 80, 980, 30, 21]) correct(n, "one");
    correct(2, "two");
    correct(1002, "two");
    correct(1, "two", "letters");
    const first = await page("entries", 0, 500);
    const current = await thread();
    const list = await read("threads", args);
    const delta = await read("changed", { op: "threads", args, id: "id", held: Object.fromEntries(before.map((r: { id: number }) => [r.id, digest(r)])) });
    assert.deepEqual([first.revisedThrough, current.entryRevision, current.letterRevision, delta.rows.length], [9, 12, 13, 1]);
    assert.deepEqual(delta.rows, [current]);
    assert.deepEqual(list.find((r: { id: number }) => r.id === 1), current);
    assert.equal(current.unread, original.unread);
    assert.equal(first.last, 1002);
    assert.deepEqual(first.entries.map((r: { n: number }) => r.n), [900, 710, 202, 1, 320, 80, 980, 30]);
    assert.equal(first.entries[0].attachments[0].path, "uploads/a.html");
    assert.equal(first.entries[0].attachments[0].inlinePreview, "one");
    correct(900);
    const next = await page("entries", first.revisedThrough);
    assert.deepEqual(next.entries.map((r: { n: number }) => r.n), [21, 2, 1002, 900]);
    assert.deepEqual(next.entries.map((r: { attachments: { inlinePreview?: string }[] }) => r.attachments[0]!.inlinePreview), ["one", "two", undefined, undefined]);
    assert.equal(next.revisedThrough, 14);
    assert.deepEqual(await page("entries", 14), { entries: [], last: 1002, revisedThrough: 14 });
    const letters = await page("letters", 0);
    assert.deepEqual([letters.revisedThrough, letters.last, letters.letters.length, letters.letters[0].text], [13, 2, 1, "first"]);
    assert.equal(letters.letters[0].attachments[0].inlinePreview, undefined);
    assert.deepEqual(await read("entries", { viewer: lin, thread: 1, params: { from: "900", to: "900" } }), { last: 1002, entries: [next.entries[3]] });
    assert.deepEqual((await page("entries", 0, 1)).entries, [first.entries[1]]);
    // (a chat put away in the cloud, and brought back: refused meanwhile, then the same revisions)
    db.exec(`
      CREATE TEMP TABLE saved_entries AS SELECT * FROM entries WHERE thread=1 AND n<1002;
      CREATE TEMP TABLE saved_letters AS SELECT * FROM letters WHERE thread=1 AND n<2;
      DELETE FROM entries WHERE thread=1 AND n<1002;
      DELETE FROM letters WHERE thread=1 AND n<2;
      UPDATE threads SET cloud_evicted_at=1 WHERE id=1;
    `);
    for (const log of ["entries", "letters"]) await assert.rejects(page(log, 0), /cloud archived chat pending/);
    db.exec(`
      INSERT INTO entries SELECT * FROM saved_entries;
      INSERT INTO letters SELECT * FROM saved_letters;
      UPDATE threads SET cloud_evicted_at=NULL WHERE id=1;
    `);
    assert.deepEqual(await page("entries", first.revisedThrough), next);
    assert.deepEqual(await page("letters", 0), letters);
    await assert.rejects(page("entries", -1), /must be an integer/);
  } finally {
    await reader.close();
  }
}));

for (const log of ["entries", "letters"] as const) {
  test(`a page of corrected ${log} looks at no more missing rows than it may answer, and goes on past them`, { skip }, () => withStore(`missing-${log}`, async (db, data) => {
    revisable(db);
    const reader = new Reader(data);
    const page = async (after: number, limit = 8) =>
      JSON.parse(await reader.read(log, given(log, { viewer: lin, thread: 2, params: [["revisedAfter", String(after)], ["limit", String(limit)]] })));
    try {
      for (let n = 1; n <= 19; n++) {
        insert(db, log, { thread: 2, n, author_kind: "agent", author: "s", text: "body", at: 1, ...(log === "entries" ? { kind: "message" } : { ts: String(n), letter: "{}" }) });
        db.prepare(`UPDATE ${log} SET attachments='[]' WHERE thread=2 AND n=?`).run(n);
      }
      // (a failed import takes its own rows away, and leaves the chat that was there and its revisions)
      db.exec(`DELETE FROM ${log} WHERE thread=2 AND n BETWEEN 2 AND 17;
        DELETE FROM ${log} WHERE thread=2 AND n=19;
        UPDATE threads SET cloud_evicted_at=1 WHERE id=2;`);
      await assert.rejects(page(1), /cloud archived chat pending/);
      db.exec("UPDATE threads SET cloud_evicted_at=NULL WHERE id=2");
      const first = await page(0, 100);
      assert.deepEqual([first.last, first.revisedThrough, first.revisedMissing, first[log].map((r: { n: number }) => r.n)], [18, 8, 7, [1]]);
      assert.deepEqual(await page(8), { last: 18, [log]: [], revisedThrough: 16, revisedMissing: 8 });
      assert.deepEqual(await page(16, 1), { last: 18, [log]: [], revisedThrough: 17, revisedMissing: 1 });
      const next = await page(17, 1);
      assert.deepEqual([next.revisedThrough, next[log].length, next[log][0].n], [18, 1, 18]);
      assert.equal("revisedMissing" in next, false);
      assert.deepEqual(await page(16), { last: 18, [log]: next[log], revisedThrough: 19, revisedMissing: 2 });
      assert.deepEqual(await page(18), { last: 18, [log]: [], revisedThrough: 19, revisedMissing: 1 });
      assert.deepEqual(await page(19), { last: 18, [log]: [], revisedThrough: 19 });
      db.exec(`DELETE FROM ${log} WHERE thread=2`);
      assert.deepEqual(await page(18), { last: 0, [log]: [], revisedThrough: 19, revisedMissing: 1 });
    } finally {
      await reader.close();
    }
  }));
}

const SHARED_SQL = "station/packages/readops_core/src/shared_sql.pion";
const SIDEBAR_SQL = "station/packages/builders_requested/src/sidebar_said.pion";
const WORKLOAD_SQL = "station/packages/readops_local/src/usageworkload.pion";
const WRITERS_SQL = "station-main/packages/station_store/src/agent_writers.pion";

test("the sidebar seeks backward from the latest message with or without entries_said", () => withStore("sidebar", (db) => {
  const check = (name: string) => {
    for (const bound of ["<=", "<"]) {
      const plan = planOf(db, `${sqlOf(SIDEBAR_SQL, name)}${bound}?2 ORDER BY n DESC LIMIT ?3`, 1, 100, 32).join("\n");
      assert.match(plan, /SEARCH entries USING INDEX (entries_said|sqlite_autoindex_entries_1) \(thread=\? AND n<\?\)/);
      assert.doesNotMatch(plan, /SCAN entries|TEMP B-TREE/);
    }
  };
  check("SIDEBAR_PAGE");
  db.exec("DROP INDEX entries_said");
  check("LEGACY_SIDEBAR_PAGE");
}));

test("what the lists read of their chats' messages scans neither the messages nor a whole chat's", () => withStore("listed", (db) => {
  for (const [name, params] of [
    ["LISTED_LAST_SAID_AT_SQL", [1, 2]], ["LISTED_LAST_SAID_ALL_SQL", []], ["LISTED_LAST_SAID_OF_SQL", ["[1,2]"]],
    ["LISTED_FIRST_TEXT_ALL_SQL", []], ["LISTED_FIRST_TEXT_OF_SQL", ["[1,2]"]], ["SAID_BATCH_SQL", ["[1,2]"]],
  ] as [string, (string | number)[]][]) {
    const plan = planOf(db, sqlOf(SHARED_SQL, name), ...params).join("\n");
    assert.doesNotMatch(plan, /\bSCAN\s+entries\b/i, `${name}:\n${plan}`);
    assert.doesNotMatch(plan, /\bSEARCH\s+\S+\s+USING\s+(?:COVERING\s+)?INDEX\s+sqlite_autoindex_entries_1\s*\(thread=\?\)/i, `${name}:\n${plan}`);
    if (name === "SAID_BATCH_SQL") assert.match(plan, /SEARCH o USING INDEX sqlite_autoindex_entries_1 \(thread=\? AND n=\?\)/);
  }
}));

// The five statements as they were before each looked once for a row of its table (g): the rows and order they give.
const UNGUARDED: Record<string, string> = {
  WATCHING_OF_SQL: "SELECT j.* FROM json_each(?) k CROSS JOIN active_watch_jobs w INDEXED BY active_watch_jobs_session\n  ON w.session = k.value CROSS JOIN jobs j ON j.id = w.job ORDER BY j.started_at DESC, j.rowid",
  SHARES_OF_SQL: "SELECT s.* FROM json_each(?) j CROSS JOIN chat_shares s ON s.session = j.value",
  OPENERS_OF_SQL: "SELECT o.child, o.parent_station, o.parent, o.opener_title, o.led, p.title AS parent_title FROM json_each(?) j CROSS JOIN opened_chats o ON o.child_station = '' AND o.child = j.value LEFT JOIN sessions p ON o.parent_station = '' AND p.key = o.parent",
  OPENED_OF_SQL: "SELECT o.parent, o.child_station, o.child, o.title, c.title AS child_title, o.led, o.state, c.archived_at AS child_archived, o.created_at, o.rowid FROM json_each(?) j CROSS JOIN opened_chats o ON o.parent_station = '' AND o.parent = j.value LEFT JOIN sessions c ON o.child_station = '' AND c.key = o.child WHERE o.child_station <> '' OR c.key IS NOT NULL",
  WAITING_LED_OF_SQL: "SELECT j.value AS parent FROM json_each(?1) j\n  WHERE EXISTS (SELECT 1 FROM opened_chats o LEFT JOIN sessions c ON o.child_station = '' AND c.key = o.child\n    WHERE o.parent_station = '' AND o.parent = j.value AND o.led = 1 AND c.archived_at IS NULL\n    AND (o.child_station <> '' OR c.key IS NOT NULL)\n    AND (o.state IS NULL OR o.state NOT IN ('all_done', 'stopped')))",
};

// What each guard looks at (a covering index, stopping at its first row) and what the statement then seeks by.
const GUARDED_PLANS: Record<string, { guard: RegExp; seek: RegExp; scan: RegExp }> = {
  WATCHING_OF_SQL: {
    guard: /SCAN active_watch_jobs EXISTS USING COVERING INDEX active_watch_jobs_session/,
    seek: /SEARCH w USING COVERING INDEX active_watch_jobs_session \(session=\?\)/,
    scan: /\bSCAN w\b/,
  },
  SHARES_OF_SQL: {
    guard: /SCAN chat_shares EXISTS USING COVERING INDEX sqlite_autoindex_chat_shares_1/,
    seek: /SEARCH s USING INDEX sqlite_autoindex_chat_shares_1 \(session=\?\)/,
    scan: /\bSCAN s\b/,
  },
  OPENERS_OF_SQL: {
    guard: /SEARCH opened_chats EXISTS USING COVERING INDEX sqlite_autoindex_opened_chats_1 \(child_station=\?\)/,
    seek: /SEARCH o USING INDEX sqlite_autoindex_opened_chats_1 \(child_station=\? AND child=\?\)/,
    scan: /\bSCAN o\b/,
  },
  OPENED_OF_SQL: {
    guard: /SEARCH opened_chats EXISTS USING COVERING INDEX opened_chats_by_key \(parent_station=\?\)/,
    seek: /SEARCH o USING INDEX opened_chats_by_key \(parent_station=\? AND parent=\?\)/,
    scan: /\bSCAN o\b/,
  },
  WAITING_LED_OF_SQL: {
    guard: /SEARCH opened_chats EXISTS USING COVERING INDEX opened_chats_by_key \(parent_station=\?\)/,
    seek: /SEARCH o USING INDEX opened_chats_by_key \(parent_station=\? AND parent=\?\)/,
    scan: /\bSCAN o\b/,
  },
};

test("what is opened, shared, waited for and watched is looked for once, then sought by index with no list subquery", () => withStore("guards", (db) => {
  for (const analyzed of [false, true]) {
    if (analyzed) db.exec("ANALYZE");
    for (const [name, want] of Object.entries(GUARDED_PLANS)) {
      const plan = planOf(db, sqlOf(SHARED_SQL, name), '["s-1","s-2"]').join("\n");
      const at = `${name}${analyzed ? " (analyzed)" : ""}:\n${plan}`;
      assert.match(plan, want.guard, at);
      assert.match(plan, want.seek, at);
      assert.doesNotMatch(plan, want.scan, at);
      assert.doesNotMatch(plan, /LIST SUBQUERY/, at);
      // (the few watches are sorted by when they began, as before the guard)
      assert.doesNotMatch(plan, name === "WATCHING_OF_SQL" ? /USE TEMP B-TREE(?! FOR ORDER BY)/ : /USE TEMP B-TREE/, at);
    }
  }
}));

test("the guarded statements give the unguarded ones' rows in their order, with empty, remote-only and filled tables", () => withStore("guarded", (db) => {
  const keys = JSON.stringify(["p-1", "p-2", "c-a", "c-b", "c-c", "c-d", "c-x", "p-gone", "missing"]);
  const same = (stage: string, nonEmpty: string[]) => {
    for (const analyzed of [false, true]) {
      if (analyzed) db.exec("ANALYZE");
      for (const name of Object.keys(UNGUARDED)) {
        const want = db.prepare(UNGUARDED[name]!).all(keys);
        const got = db.prepare(sqlOf(SHARED_SQL, name)).all(keys);
        assert.deepEqual(got, want, `${name} ${stage}${analyzed ? " (analyzed)" : ""}`);
        assert.equal(got.length > 0, nonEmpty.includes(name), `${name} ${stage}: ${got.length} rows`);
      }
    }
  };
  const insertSession = db.prepare(
    "INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, created_at, last_active_at, ws, title, archived_at) VALUES (?, 'chat', ?, 'claude', 'p', '/w', ?, 1000, 10000, 'w', ?, ?)",
  );
  const insertOpened = db.prepare(
    "INSERT INTO opened_chats (child_station, child, parent_station, parent, key, title, state, created_at, opener_title, led) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  for (const k of ["p-1", "p-2", "c-a", "c-b", "c-c", "c-d"]) insertSession.run(k, k, k, `Title ${k}`, k === "c-c" ? 2000 : null);
  same("with every table empty", []);

  // Rows another station keeps on both ends: none local, so every guard stops at once.
  insertOpened.run("st-r", "c-a", "st-r", "p-1", "k1", "Remote", "running", 1001, "From p-1", 1);
  same("with only remote opened chats", []);

  // A local child of a remote parent: OPENERS_OF_SQL has a local child, the parent side still none.
  insertOpened.run("", "c-b", "st-r", "p-2", "k2", "Child b", "running", 1002, "From p-2", 1);
  same("with only a remote parent", ["OPENERS_OF_SQL"]);

  insertOpened.run("", "c-d", "", "p-1", "k3", "Child d", "running", 1003, "From p-1", 1);
  insertOpened.run("", "c-c", "", "p-1", "k4", "Child c", null, 1004, "From p-1", 1);
  insertOpened.run("st-r", "c-x", "", "p-1", "k5", "Remote x", "waiting", 1005, "From p-1", 0);
  insertOpened.run("", "c-gone", "", "p-gone", "k6", "Gone", "running", 1006, "From gone", 1);
  insertOpened.run("", "c-e", "", "p-2", "k7", "Done e", "all_done", 1007, "From p-2", 1);
  insertSession.run("c-e", "c-e", "c-e", "Title c-e", null);
  for (const s of ["c-d", "c-a", "p-1"]) {
    db.prepare("INSERT INTO chat_shares (session, shared, write, by, at, thread) VALUES (?, '[]', 0, 'lin@example.com', 1000, 1)").run(s);
  }
  for (const [id, session, at] of [["w-1", "c-d", 1003], ["w-2", "c-b", 1001], ["w-3", "c-d", 1001], ["w-4", "other", 1002]] as const) {
    db.prepare("INSERT INTO jobs (id, session_key, state, watch, token, port, started_at, name, command, cwd, log) VALUES (?, ?, 'running', 1, ?, NULL, ?, '', '', '', '')")
      .run(id, session, id, at);
    db.prepare("INSERT OR IGNORE INTO active_watch_jobs (job, session, token) VALUES (?, ?, ?)").run(id, session, id);
  }
  same("with filled tables", ["WATCHING_OF_SQL", "SHARES_OF_SQL", "OPENERS_OF_SQL", "OPENED_OF_SQL", "WAITING_LED_OF_SQL"]);
}));

const Q0 = 1_795_860_000_000;
const Q_MS = 900_000;
const session = (db: DatabaseSync, key: string, ws: string | null, running = 0) =>
  insert(db, "sessions", { key, connect: "chat", scope: "thread", title: "T", created_by: "u", runtime: "claude", profile: "cc", workspace: "/w", token: `st-${key}`, created_at: 1, last_active_at: 1, ws, running });

test("a window's workload reads its ended turns and jobs from their lookups alone, then each session and run by key", () => withStore("workload-plan", (db) => {
  db.exec(`
    WITH RECURSIVE seq(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM seq WHERE i<299)
      INSERT INTO sessions(key,connect,scope,title,created_by,runtime,profile,workspace,token,created_at,last_active_at,ws)
      SELECT 's'||i,'chat','thread','T','u','claude','cc','/w','st-'||i,1,1,CASE WHEN i%3=0 THEN NULL ELSE 'ws-'||(i%4) END FROM seq;
    WITH RECURSIVE seq(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM seq WHERE i<2999)
      INSERT INTO turns(id,session_key,kind,started_at,ended_at) SELECT 't'||i,'s'||(i%300),'turn',1000+i*10,1500+i*10 FROM seq;
    WITH RECURSIVE seq(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM seq WHERE i<1999)
      INSERT INTO jobs(id,session_key,name,command,cwd,token,state,started_at,ended_at,restarts,log)
      SELECT 'j'||i,CASE WHEN i%4=0 THEN 'remote:ws-a:p1:c'||i ELSE 's'||(i%200) END,'n','c','/','jt'||i,'exited',1000+i,2000+i,0,'' FROM seq;
    INSERT OR REPLACE INTO remote_runs(job,at,session) SELECT id,started_at+500,session_key FROM jobs WHERE session_key LIKE 'remote:%';
  `);
  const keyed = (name: string, keys: string[], seek: string, at: string) => {
    const plan = planOf(db, sqlOf(WORKLOAD_SQL, name), JSON.stringify(keys));
    assert.equal(plan.length, 2, `${at}: ${plan.join(" | ")}`);
    assert.match(plan[0]!, /^SCAN k VIRTUAL TABLE INDEX /, at);
    assert.equal(plan[1], seek, at);
  };
  for (const analyzed of [false, true]) {
    if (analyzed) db.exec("ANALYZE");
    const at = `analyzed=${analyzed}`;
    assert.deepEqual(planOf(db, sqlOf(WORKLOAD_SQL, "TURN_WORKLOAD_ENDED_SQL"), 2000, 20000), ["SEARCH w USING PRIMARY KEY (ended_at>?)"], at);
    assert.deepEqual(planOf(db, sqlOf(WORKLOAD_SQL, "JOB_WORKLOAD_ENDED_SQL"), 2500, 3000), ["SEARCH w USING PRIMARY KEY (ended_at>?)"], at);
    keyed("SESSIONS_WS_OF_SQL", ["s1", "s2", "missing"], "SEARCH s USING COVERING INDEX sessions_ws (key=?)", at);
    keyed("REMOTE_RUNS_OF_SQL", ["j0", "j4"], "SEARCH rr USING INDEX sqlite_autoindex_remote_runs_1 (job=?)", at);
  }
}));

test("a window's workload is the same from its lookups, from the turns and jobs while those are built, and in an older store", { skip }, () => withStore("workload", async (db, data) => {
  // (more sessions than one lookup takes, 1,000 keys: most at work once, some many times, some of them running)
  const wss = ["ws-a", "ws-b", null, "ws-c"];
  const job = (id: string, key: string, over: Record<string, string | number | null>) =>
    insert(db, "jobs", { id, session_key: key, name: "n", command: "c", cwd: "/", token: `jt-${id}`, state: "exited", restarts: 0, log: "", started_at: Q0, ...over });
  db.exec("BEGIN IMMEDIATE");
  let n = 0;
  // (when each began and ended, spread by its number alone over so many quarters from the one before the window)
  const span = (quarters: number) => {
    const started = Q0 - Q_MS + (n * 7919) % (quarters * Q_MS);
    return { started_at: started, ended_at: started + 1 + (n * 104729) % Q_MS };
  };
  const running: string[] = [];
  for (let i = 0; i < 1300; i++) {
    const key = `s${String(i).padStart(4, "0")}`;
    session(db, key, wss[i % 4]!, i % 97 === 0 ? 1 : 0);
    for (let k = 0; k < (i % 10 === 0 ? 12 : 1); k++, n++) insert(db, "turns", { id: `t${n}`, session_key: key, kind: "turn", ...span(3) });
    // (a job ended by its exit or by a code, one that says when it ran, one started again)
    if (i % 2 === 0) job(`j${i}`, key, { ...span(4), state: i % 4 === 0 ? "exited" : "stopped", exit_code: i % 4 === 0 ? null : 137, ran_at: i % 6 === 0 ? Q0 + (i % 50) * 10_000 : null, restarts: i % 22 === 0 ? 1 : 0 });
    // (a running session's open turn, the only ones in the last quarter)
    if (i % 97 === 0) running.push(key), insert(db, "turns", { id: `open-${key}`, session_key: key, kind: "turn", started_at: Q0 + 2 * Q_MS + 1000, ended_at: null });
  }
  // (none of these is work: a turn that named a chat, one of no length, one with no id, a watch, a service, a task of a
  // station whose name is none)
  insert(db, "turns", { id: "title", session_key: "s0004", kind: "title", started_at: Q0, ended_at: Q0 + 4 * Q_MS - 1 });
  insert(db, "turns", { id: "zero", session_key: "s0004", kind: "turn", started_at: Q0 + 3 * Q_MS + 1, ended_at: Q0 + 3 * Q_MS + 1 });
  insert(db, "turns", { id: null, session_key: "s0004", kind: "turn", started_at: Q0 + 3 * Q_MS + 1, ended_at: Q0 + 4 * Q_MS - 1 });
  job("watch", "s0004", { ended_at: Q0 + 4 * Q_MS - 1, ran_at: Q0, watch: 1 });
  job("port", "s0004", { ended_at: Q0 + 4 * Q_MS - 1, ran_at: Q0, port: 8080 });
  job("slash", "remote:ws-a:p/1:c", { ended_at: Q0 + 4 * Q_MS - 1, ran_at: Q0 });
  // (turns of sessions gone: never counted, whoever looks; alone in the last quarter, so counting them would show)
  for (let i = 0; i < 40; i++) insert(db, "turns", { id: `orphan-${i}`, session_key: `gone-${i % 7}`, kind: "turn", started_at: Q0 + 3 * Q_MS + 1000 * i, ended_at: Q0 + 4 * Q_MS - 1 });
  // (other stations' tasks: with their own run, another's, or none)
  for (let i = 0; i < 400; i++, n++) {
    const key = `remote:${["ws-a", "ws-b", "ws-c"][i % 3]}:p1:c${i}`;
    const at = span(4);
    job(`r${i}`, key, { ...at, state: "stopped", ran_at: i % 7 === 0 ? at.started_at + 1000 : null, restarts: i % 11 === 0 ? 2 : 0 });
    if (i % 5 !== 0) insert(db, "remote_runs", { job: `r${i}`, at: at.started_at + (i % 9) * 60_000, session: i % 5 === 1 ? `${key}:other` : key });
  }
  db.exec("COMMIT");
  const reader = new Reader(data);
  type Bucket = { agentAvgMilli: number; agentPeak: number; jobAvgMilli: number; taskAvgMilli: number };
  const viewers = [
    { workspace: "ws-a", home: true }, { workspace: "ws-a", home: false }, { workspace: "ws-b", home: false }, { workspace: "ws-c", home: true },
    { workspace: "bad/ws", home: true }, { workspace: null, home: false }, { workspace: 7, home: false }, null,
  ];
  const workloads = async (): Promise<{ buckets: Bucket[] }[]> => {
    const out = [];
    for (const viewer of viewers) out.push(JSON.parse(await reader.read("usageWorkload", { from: String(Q0), to: String(Q0 + 4 * Q_MS), stepMs: String(Q_MS), asOf: String(Q0 + 4 * Q_MS), viewer })));
    return out;
  };
  try {
    await reader.meter({ take: true });
    const covered = await workloads();
    const texts = (await reader.meter({ take: true })).entries.map((e) => e.text);
    for (const [lookup, table] of [["turn_workload_ended", "INDEXED BY turns_ended"], ["job_workload_ended", "FROM job_ended_by_time"]] as const) {
      assert.ok(texts.some((t) => t.includes(`FROM ${lookup}`)), lookup);
      assert.deepEqual(texts.filter((t) => t.includes(table)), [], `${lookup} stands in for the table's own`);
    }
    const [home, away] = covered;
    assert.ok(home!.buckets.every((b) => b.jobAvgMilli > 0 && b.taskAvgMilli > 0), JSON.stringify(home));
    assert.ok(home!.buckets.slice(0, 3).every((b) => b.agentAvgMilli > 0), JSON.stringify(home));
    // (the last quarter: the running sessions of the workspace, and of none where it is the home one)
    const mine = running.filter((key) => ["ws-a", null].includes(wss[Number(key.slice(1)) % 4]!)).length;
    assert.ok(mine > 0);
    assert.deepEqual([home!.buckets[3]!.agentAvgMilli, home!.buckets[3]!.agentPeak], [mine * 1000, mine]);
    assert.notDeepEqual(home, away);
    for (const none of covered.slice(6, 7)) assert.ok(none.buckets.every((b) => b.agentAvgMilli === 0 && b.agentPeak === 0));

    db.exec("UPDATE turn_workload_meta SET complete = 0 WHERE id = 1");
    assert.deepEqual(await workloads(), covered, "the turns' lookup still being built");
    db.exec("UPDATE turn_workload_meta SET complete = 1 WHERE id = 1; UPDATE job_workload_meta SET complete = 0 WHERE id = 1");
    await assert.rejects(workloads(), /job ended time lookup pending/, "more ended jobs than a read looks through itself");
    db.exec("UPDATE job_workload_meta SET complete = 1 WHERE id = 1; DROP INDEX sessions_ws");
    assert.deepEqual(await workloads(), covered, "a store from before sessions_ws");
    // (as few ended jobs as a read looks through itself, of stations' tasks too)
    db.exec("DELETE FROM jobs WHERE id NOT IN (SELECT id FROM jobs WHERE id LIKE 'j%' ORDER BY id LIMIT 30) AND id NOT IN (SELECT id FROM jobs WHERE id LIKE 'r%' ORDER BY id LIMIT 30)");
    const few = await workloads();
    assert.ok(few[0]!.buckets.some((b) => b.jobAvgMilli > 0) && few[0]!.buckets.some((b) => b.taskAvgMilli > 0));
    db.exec("UPDATE job_workload_meta SET complete = 0 WHERE id = 1");
    assert.deepEqual(await workloads(), few, "the jobs' lookup still being built");
    db.exec("UPDATE job_workload_meta SET complete = 1 WHERE id = 1; DELETE FROM remote_runs");
    const runless = await workloads();
    assert.notDeepEqual(runless, few);
    db.exec("DROP TABLE remote_runs");
    assert.deepEqual(await workloads(), runless, "a store from before remote_runs");
    // (a job of a session gone counts for the home workspace alone)
    db.exec("DELETE FROM jobs");
    job("gone", "gone-1", { ended_at: Q0 + Q_MS });
    const [goneHome, goneAway] = await workloads();
    assert.equal(goneHome!.buckets[0]!.jobAvgMilli, 1000);
    assert.ok(goneAway!.buckets.every((b) => b.jobAvgMilli === 0));
  } finally {
    await reader.close();
  }
}));

test("the sessions whose agents wrote in a chat are sought a name at a time, however long the chat", () => withStore("writers", (db) => {
  const next = planOf(db, sqlOf(WRITERS_SQL, "AGENT_WRITER_NEXT_SQL"), 1, "").join("\n");
  assert.match(next, /SEARCH agent_writers USING PRIMARY KEY \(thread=\? AND author>\?\)/, next);
  assert.doesNotMatch(next, /TEMP B-TREE|SCAN/, next);
  const threads = planOf(db, sqlOf(WRITERS_SQL, "AGENT_THREADS_SQL"), "s", 9).join("\n");
  assert.match(threads, /USING (COVERING )?INDEX thread_sessions_session/, threads);
}));

test("a search given time enough answers with a budget what it answers without", { skip }, () => withStore("search", async (db, data) => {
  // (each chat its own time: the order of a tie is the order read)
  for (const [i, key] of ["a", "b", "c"].entries()) {
    session(db, key, "W");
    insert(db, "threads", { id: i + 1, surface: "chat", channel: "CHAT", thread_ts: key, title: `needle ${key}`, created_by: "lin@example.com", created_at: (i + 1) * 1_000, home: key });
    insert(db, "thread_sessions", { thread: i + 1, session: key, connect: "chat", joined_at: 1 });
  }
  const search = new Search(data);
  try {
    const asker = { workspace: "W", home: false, scopes: ["write"] };
    for (const options of [{ kinds: ["chat"] }, { kinds: ["chat", "message", "job"], limit: 1 }]) {
      const plain = await search.query("needle", asker, options);
      assert.deepEqual(await search.query("needle", asker, { ...options, budgetMs: 60_000 }), plain);
      assert.ok(plain.length > 0);
    }
  } finally {
    await search.close();
  }
}));
