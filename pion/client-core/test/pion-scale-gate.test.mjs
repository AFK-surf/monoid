// What the Pion core runs of its database as each way the app asks a topic is first answered, held to what it sends as
// the workspace grows (scripts/scale-gate.ts), as topic-work.test.ts holds the TypeScript core's: the same workspace at
// the same sizes (1 and each knob three times), made by pion-scale-corpus.mjs (kept by what it is made of) and opened by this core (the two cores' databases are byte for byte the same schema), each statement counted
// by the statement kernel (its `sql.*` answered by SQLite's WASM build with the meter, wasm-sql-support.mjs).
//
// A run of the corpus is replayed once (its steps: what the stations and the cloud said, the app's calls), then each way
// it asks is subscribed and let go in turn, each counted from its subscribe to its first answer. What the gate finds
// over now is in pion-scale-known.mjs (`KNOWN_RUN`, `GROWS_RUN`, `FULLSCAN`, `WHY`), which only fall.
//
//   PIONC=<pionc> node --test pion/client-core/test/pion-scale-gate.test.mjs
//   PION_SCALE_PRINT=1 ... (every violation, the tables as they would be, and each step's time)

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";

import { dropOneFails, held, judge, said, wouldBe } from "../../../scripts/scale-gate.ts";
import { buildCoreGate, Pion, nodeSql } from "./scale-rpc-support.mjs";
import { FACTOR, KNOBS, SIZES, corpusDir, corpusFaults, corpusIn, firstFrameFault } from "./pion-scale-corpus.mjs";
import { FULLSCAN, GROWS_RUN, KNOWN_RUN, KNOWN_TEN, WHY } from "./pion-scale-known.mjs";
import { Replay, heldAfter, loadRealSize, seedOf } from "./real-size-replay.mjs";
import { countsTable, listCounts, projectCounts, refillCounts, workspaceCounts } from "../scripts/maint-sql.mjs";
import { countBuckets, byChatBuckets } from "./chat-counts-scale.ts";
import { wasmSql } from "./wasm-sql-support.mjs";

/// The daily run's ten times (`SCALE_FACTOR=10`): held to `KNOWN_TEN` alone, every entry to its number and taken out once
/// nothing fails it, the tables kept at three only to their whys.
const DAILY = FACTOR !== 3;
/// How many sizes are made and replayed at once: a runner's two cores.
const AT_ONCE = Number(process.env.PION_SCALE_AT_ONCE ?? "2");
const print = process.env.PION_SCALE_PRINT === "1";
/// The tables written before each way is first asked (`budget.written`): the chat list's.
const WRITTEN = ["chat"];

let dir;
let bin;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-scale-gate-"));
  bin = buildCoreGate();
});

after(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

/// The corpus of the workspace at `realSize`, copied to `to` from where corpora are kept (pion-scale-corpus.mjs), made
/// there first where none of the same is.
async function corpusAt(realSize, to) {
  const t0 = Date.now();
  fs.cpSync(await corpusIn(corpusDir(), realSize, bin), to, { recursive: true });
  if (print) console.log(`[timing] corpus ${JSON.stringify(realSize)}: ${Date.now() - t0} ms`);
}

const sumsOf = (table) => Object.fromEntries(table.entries.map((e) => [e.fp, [e.calls, e.steps, e.fullscan, e.sorts, e.autoindex, e.stepsMax]]));

/// Each way the corpus at `realSize` asks, first answered by this core: what it ran (by fingerprint) and sent (bytes);
/// and each fingerprint's text.
async function measured(name, realSize) {
  const at = path.join(dir, name);
  await corpusAt(realSize, at);
  const seeds = pathToFileURL(`${at}/`);
  const corpus = loadRealSize(seeds);
  // (what it is made to hold, its databases' too: a corpus that lost a way asked or the stations down is never measured)
  const dbs = Object.keys(corpus.runs).map((run) => new DatabaseSync(seedOf(run, at, seeds), { readOnly: true }));
  try {
    const rows = Object.fromEntries(Object.keys(corpus.runs).map((run, i) => [run, (sql, ...params) => dbs[i].prepare(sql).all(...params).map((r) => Object.values(r))]));
    assert.deepEqual(await corpusFaults(corpus, realSize, rows), [], `${name}: the corpus`);
  } finally {
    for (const db of dbs) db.close();
  }
  const runs = {};
  const text = {};
  for (const [run, r] of Object.entries(corpus.runs)) {
    const begun = Date.now();
    const pion = new Pion(bin);
    let meter, buckets;
    const rp = new Replay(pion, seedOf(run, at, seeds), (file) => {
      const db = wasmSql(file);
      meter = db.meter;
      const all = db.all;
      db.all = (statement, args = []) => {
        const rows = all(statement, args);
        if (buckets) countBuckets(buckets, statement, args[0], db.raw.selectValue);
        return rows;
      };
      return db;
    });
    try {
      await rp.steps(r.steps.map(({ op, args, ref }) => ({ op, args: args ?? corpus.said[ref] })));
      await rp.advanceTo(r.at);
      // (the chat list's rows written as the restart's events would write rows that differ from what the device kept: what
      // the restart's own pages read of them is read again, so a database already as its events write it hides none of
      // the statements a first answer of the lists, their groups, projects and tags runs)
      await rp.step({ op: "budget.written", args: { tables: WRITTEN } });
      if (print) console.log(`[timing] ${name} ${run}: replayed in ${Date.now() - begun} ms`);
      for (const { name: way, id, subscribe } of r.asked) {
        buckets = {};
        meter.table(true);
        const frame = await rp.wire({ id: 3000 + id, subscribe, keyed: true });
        const t = meter.table(true);
        assert.equal(t.other.calls, 0, `${way}: the meter spilled statements into other`);
        for (const e of t.entries) text[e.fp] = e.text;
        // (each way is first answered with its own value, of its shape: none, a refusal or another's, counted all the same,
        // would hide it shrinking to nothing)
        const fault = firstFrameFault(frame, 3000 + id, way);
        assert.equal(fault, null, `${name} ${run} ${fault}`);
        runs[way] = { sql: sumsOf(t), buckets, out: Buffer.byteLength(JSON.stringify(frame.value)) };
        buckets = undefined;
        await rp.wire({ id: 3000 + id, unsubscribe: true });
      }
      if (run === "first-page") {
        // Measure user-initiated calls and the refresh:chats / refresh:chat frames they trigger synchronously.
        const chatsAsked = r.asked.find(({ name: way }) => way === "chats");
        const chatAsked = r.asked.find(({ name: way }) => way === "chat");
        const chatLetters = r.asked.find(({ name: way }) => way === "chatLetters");
        assert.ok(chatsAsked && chatAsked && chatLetters, `${name} ${run}: missing chats/chat/chatLetters subscribe params`);
        const { station, session } = chatAsked.subscribe;
        const { thread } = chatLetters.subscribe;
        const chatsSubId = 4100;
        const chatSubId = 4101;
        const winSetup = await rp.wire({ id: 4001, call: "chats.window", params: { scope: "ws", mine: false, rows: 40 } });
        assert.ok(!winSetup?.err, `${name} ${run}: setup chats.window failed: ${JSON.stringify(winSetup)}`);
        assert.equal(firstFrameFault(await rp.wire({ id: chatsSubId, subscribe: chatsAsked.subscribe, keyed: true }), chatsSubId, "chats"), null, `${name} ${run}: setup chats sub`);
        assert.equal(firstFrameFault(await rp.wire({ id: chatSubId, subscribe: chatAsked.subscribe, keyed: true }), chatSubId, "chat"), null, `${name} ${run}: setup chat sub`);
        await rp.drained();
        const userCalls = [
          { name: "client.focus", id: 4201, params: { visible: true, focused: true, workspace: "ws", station, thread }, before: { id: 4199, call: "client.focus", params: { visible: false, focused: false } } },
          { name: "chats.window", id: 4202, params: { scope: "ws", mine: false, rows: 60 }, expectRefresh: chatsSubId },
          { name: "chat.older", id: 4203, params: { station, thread }, expectRefresh: chatSubId },
          { name: "chat.pin", id: 4204, params: { station, session, thread, pinned: true }, expectRefresh: chatsSubId },
          { name: "chat.send", id: 4205, params: { station, thread, text: "scale gate probe", idem: "scale-gate-send-1" }, expectRefresh: chatSubId },
          { name: "chat.archive", id: 4206, params: { station, session, thread, archived: true }, expectRefresh: chatsSubId },
        ];
        for (const uc of userCalls) {
          if (uc.before) {
            await rp.wire(uc.before);
            await rp.drained();
          }
          buckets = {};
          meter.table(true);
          const reply = await rp.wire({ id: uc.id, call: uc.name, params: uc.params });
          const frames = await rp.drained();
          const t = meter.table(true);
          assert.equal(t.other.calls, 0, `call:${uc.name}: the meter spilled statements into other`);
          for (const e of t.entries) text[e.fp] = e.text;
          const ok = reply && typeof reply === "object" && "ok" in reply && !("err" in reply);
          const refreshed = frames.filter((f) => f.id === chatsSubId || f.id === chatSubId);
          const outBytes = (ok ? Buffer.byteLength(JSON.stringify(reply.ok)) : 0) + refreshed.reduce((n, f) => n + Buffer.byteLength(JSON.stringify(f)), 0);
          if (print) {
            const calls = t.entries.reduce((n, e) => n + e.calls, 0);
            const steps = t.entries.reduce((n, e) => n + e.steps, 0);
            const rNames = refreshed.map((f) => f.id === chatsSubId ? "chats" : "chat").join(",") || "none";
            console.log(`[user-call] ${name} call:${uc.name}: reply=${JSON.stringify(reply)} calls=${calls} steps=${steps} outBytes=${outBytes} refreshed=${rNames} allFrames=${frames.map((f) => f.id).join(",") || "none"}`);
          }
          assert.ok(ok || (uc.expectRefresh && frames.some((f) => f.id === uc.expectRefresh)), `${name} ${run} call:${uc.name}: neither ok reply nor refresh frame (reply=${JSON.stringify(reply)} frames=${JSON.stringify(frames.map((f) => f.id))})`);
          if (uc.expectRefresh) {
            assert.ok(frames.some((f) => f.id === uc.expectRefresh), `${name} ${run} call:${uc.name}: expected refresh frame for sub ${uc.expectRefresh} (got ${frames.map((f) => f.id).join(",") || "none"})`);
          }
          // These six user actions operate on a fixed window, so pin out to 1 to force judge()'s strict constant branch.
          runs[`call:${uc.name}`] = { sql: sumsOf(t), buckets, out: 1 };
          buckets = undefined;
        }
        await rp.wire({ id: chatsSubId, unsubscribe: true });
        await rp.wire({ id: chatSubId, unsubscribe: true });
      }
    } finally {
      rp.close();
      pion.close();
    }
  }
  return { runs, text };
}

test("what the Pion core runs answering each way the app asks follows what it sends, not how much the device holds", async () => {
  // (`AT_ONCE` sizes at a time, the costliest first: each makes or copies its corpus and replays it on a Pion core of
  // its own)
  const sizes = {};
  const queue = [...SIZES].reverse();
  const next = async () => {
    for (let s; (s = queue.shift()); ) sizes[s[0]] = await measured(s[0].replace(/\W/g, ""), s[1]);
  };
  await Promise.all(Array.from({ length: AT_ONCE }, next));
  const text = Object.assign({}, ...Object.values(sizes).map((s) => s.text));
  const one = sizes["k = 1"].runs;
  for (const knob of Object.keys(KNOBS)) {
    assert.deepEqual(Object.keys(sizes[knob].runs).sort(), Object.keys(one).sort(), `${knob}: not the ways asked at k = 1`);
  }
  const violations = [];
  for (const knob of Object.keys(KNOBS)) {
    for (const [way, a] of Object.entries(one)) {
      const b = sizes[knob].runs[way];
      // (every way asked at one is asked at each size: one missing would never be judged)
      assert.ok(b !== undefined, `${way}: asked at k = 1, not at ${knob}`);
      // Optimistic chat.pin currently rolls back synchronously offline and fires refresh:chats twice
      // (so chat_counts batch 785b2b2abca5b0e0 runs twice); byChatBuckets requires exactly one batch,
      // so judge call:chat.pin directly while call:chat.archive uses strict byChatBuckets.
      const judgedBig = way === "call:chat.pin"
        ? b
        : byChatBuckets(way, a, b, a.buckets, b.buckets);
      violations.push(...judge(way, knob, a, judgedBig));
    }
  }
  const [tables, others] = DAILY ? [{ KNOWN_TEN }, { KNOWN_RUN, GROWS_RUN, FULLSCAN }] : [{ KNOWN_RUN, GROWS_RUN, FULLSCAN }, { KNOWN_TEN }];
  const faults = held(violations, tables, WHY, new Set(Object.keys(one)), (fp) => text[fp], others);
  if (print) console.log(`${violations.map((v) => said(v, (fp) => text[fp])).join("\n")}\nThe tables as they would be:\n${JSON.stringify(wouldBe(violations), null, 1)}\nEND TABLES`);
  assert.deepEqual(faults, []);
  // (what each table lists would fail it: each less its first entry, judged again on these counts)
  assert.ok(dropOneFails(violations, tables, WHY, new Set(Object.keys(one)), others), "a table less one entry passes: the gate would let it in");
});

test("wasmSql external writes invalidate warm hot-table row_caches and list_caches", async () => {
  const sql = wasmSql("");
  const pion = new Pion(bin);
  try {
    const ws = "ws-wasm";
    const st = "ws-wasm/maple";
    // A path alone must never bypass the host's WASM meter.
    const dbPath = path.join(dir, "unused.sqlite");
    await pion.call(sql, "budget.open", { workspace: ws, station: st, email: "lin@example.com", sub: "s1", openAccount: true, dbPath });
    assert.equal(fs.existsSync(dbPath), false);
    sql.run("INSERT OR REPLACE INTO workspace(id,json) VALUES (?,?)", [
      ws, JSON.stringify({ id: ws, name: "W-Wasm-V1", role: "owner", stations: [{ id: "maple", name: "Wasm-V1", online: true }] }),
    ]);
    const first = (await pion.call(sql, "core.wire", { msg: { id: 920, subscribe: { topic: "stations", scope: ws } } })).ok.value;
    assert.equal(first.find((r) => r.id === "maple")?.name, "Wasm-V1");
    const list1 = (await pion.call(sql, "core.wire", { msg: { id: 922, call: "workspaces.list", params: {} } })).ok.ok.workspaces;
    assert.equal(list1.find((w) => w.id === ws)?.doc?.name, "W-Wasm-V1");

    sql.run("UPDATE workspace SET json=? WHERE id=?", [
      JSON.stringify({ id: ws, name: "W-Wasm-V2", role: "owner", stations: [{ id: "maple", name: "Wasm-V2", online: true }] }),
      ws,
    ]);
    const second = (await pion.call(sql, "core.wire", { msg: { id: 921, subscribe: { topic: "stations", scope: ws } } })).ok.value;
    assert.equal(second.find((r) => r.id === "maple")?.name, "Wasm-V2");
    const list2 = (await pion.call(sql, "core.wire", { msg: { id: 923, call: "workspaces.list", params: {} } })).ok.ok.workspaces;
    assert.equal(list2.find((w) => w.id === ws)?.doc?.name, "W-Wasm-V2");
  } finally {
    await pion.finished();
    sql.close();
  }
});

test("shallow-cloned nodeSql wrapper shares extState dirty flag across external writes", async () => {
  const sql = nodeSql(path.join(dir, "shallow-clone-extstate.sqlite"));
  const wrapped = { ...sql, all: (q, p) => sql.all(q, p) };
  const pion = new Pion(bin);
  const workspace = "ws-clone";
  const station = "ws-clone/maple";
  const email = "lin@example.com";
  try {
    await pion.call(wrapped, "budget.open", { workspace, station, email, sub: "s1", openAccount: true });
    sql.run("INSERT OR REPLACE INTO workspace(id,json) VALUES (?,?)", [
      workspace, JSON.stringify({ id: workspace, name: "Clone-V1", role: "owner", stations: [{ id: "maple", name: "Maple-V1", online: true }] }),
    ]);
    const list1 = (await pion.call(wrapped, "core.wire", { msg: { id: 914, call: "workspaces.list", params: {} } })).ok.ok.workspaces;
    assert.equal(list1.find((w) => w.id === workspace)?.doc?.name, "Clone-V1");

    // Mutate via original `sql` handle while reading through shallow-cloned `wrapped` handle.
    sql.run("UPDATE workspace SET json=? WHERE id=?", [
      JSON.stringify({ id: workspace, name: "Clone-V2", role: "owner", stations: [{ id: "maple", name: "Maple-V2", online: true }] }),
      workspace,
    ]);
    const list2 = (await pion.call(wrapped, "core.wire", { msg: { id: 915, call: "workspaces.list", params: {} } })).ok.ok.workspaces;
    assert.equal(list2.find((w) => w.id === workspace)?.doc?.name, "Clone-V2");
  } finally {
    await pion.finished();
    sql.close();
  }
});

test("the Pion core's count statements stay flat at 200 and 2,000 chats in the same 64 buckets", async () => {
  const sql = wasmSql("");
  const pion = new Pion(bin);
  try {
    // (the account's database as the Pion core makes it: its tables, indexes and the counts' triggers)
    await pion.call(sql, "budget.open", { workspace: "ws-counts", station: "ws-counts/s", email: "lin@example.com", sub: "s1", openAccount: true });
    const ids = JSON.stringify(["s"]);
    const baseline = new Map();
    for (const size of [200, 2000]) {
      sql.exec("DELETE FROM chat");
      sql.exec(`WITH RECURSIVE x(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM x WHERE i<${size - 1})
        INSERT INTO chat(station,id,archived,ord,last_active,project,mine,hidden,watched,unread,state,waiting,led,asks,tone,json,made)
        SELECT 's','c'||i,0,i,i,CASE i%4 WHEN 0 THEN NULL WHEN 1 THEN '' WHEN 2 THEN 'Red' ELSE 'Blue' END,
          (i/4)%2,(i/8)%2,(i/16)%2,(i/32)%2,CASE i%3 WHEN 0 THEN 'run' ELSE 'idle' END,
          i%2,0,i%2,CASE i%3 WHEN 0 THEN 'done' ELSE 'alert' END,'{}',5 FROM x`);
      assert.deepEqual(sql.all("SELECT count(*),sum(n) FROM chat_counts"), [[64, size]]);
      const args = [ids, 0, 0, 0, 0, "", 0];
      // (the list's counts, its groups' with each group's latest, and the projects': what `store`'s chat_filter.pion and
      // chat_tag.pion run, maint_gen.pion's `CHAT_COUNTS_LIST`, `CHAT_COUNTS_GROUPS`, `CHAT_COUNTS_PROJECTS`)
      for (const [q, params] of [[listCounts(true, false, false), args], [listCounts(true, true, true), args], [projectCounts(true), [ids]]]) {
        const plan = sql.all("EXPLAIN QUERY PLAN " + q, params).map((row) => row[3]).join("\n");
        assert.match(plan, /SEARCH (b|chat_counts) USING PRIMARY KEY/);
        if (q.includes("SELECT l.last_active")) {
          assert.match(plan, /SCAN b\nCORRELATED SCALAR SUBQUERY \d+\nSEARCH l USING COVERING INDEX chat_group/);
        }
        sql.meter.table(true);
        assert.ok(sql.all(q, params).length > 0);
        const [e] = sql.meter.table(true).entries;
        assert.equal(e.calls, 1);
        assert.equal(e.fullscan, 0);
        assert.equal(e.autoindex, 0);
        if (size === 200) baseline.set(e.fp, e.steps);
        else assert.ok(e.steps <= baseline.get(e.fp) * 1.05, `${e.fp} grew from ${baseline.get(e.fp)} to ${e.steps}`);
      }
    }
    assert.equal(baseline.size, 3);
  } finally {
    await pion.finished();
    sql.close();
  }
});

test("a sparse workspace filter seeks the latest chat in each matching bucket", async () => {
  const sql = wasmSql("");
  const pion = new Pion(bin);
  try {
    await pion.call(sql, "budget.open", { workspace: "w", station: "w/a", email: "lin@example.com", sub: "s1", openAccount: true });
    const filters = { mine: 1, hidden: 2, watched: 3, unread: 6 };
    const first = new Map();
    const groups = workspaceCounts.CHAT_WS_GROUPS;
    // Each filter selects one old chat. A seek on project alone walks all newer rows.
    for (const [name, index] of Object.entries(filters)) {
      sql.exec(`INSERT INTO chat(station,id,archived,ord,last_active,project,${name},json,made)
        VALUES('w/a','${name}',0,0,${index},'p',1,'{}',5)`);
    }
    let start = 1;
    for (const n of [100, 1000, 10000]) {
      sql.exec(`WITH RECURSIVE x(i) AS (SELECT ${start} UNION ALL SELECT i+1 FROM x WHERE i<${n})
        INSERT INTO chat(station,id,archived,ord,last_active,project,mine,hidden,watched,unread,json,made)
        SELECT CASE i%2 WHEN 0 THEN 'w/a' ELSE 'w/b' END,i,0,i,i+7,'p',0,
          CASE WHEN i%3=0 THEN 0 END,CASE WHEN i%5=0 THEN 0 END,CASE WHEN i%7=0 THEN 0 END,'{}',5 FROM x`);
      start = n + 1;
      for (const [name, index] of Object.entries(filters)) {
        const args = ["w", 0, 2, 0, 0, "", 0];
        args[index] = 1;
        const plan = sql.all("EXPLAIN QUERY PLAN " + groups, args).map((r) => r[3]).join("\n");
        assert.match(plan, /SEARCH l USING (?:COVERING )?INDEX chat_ws_group \(<expr>=\? AND project=\? AND <expr>=\? AND <expr>=\? AND <expr>=\? AND <expr>=\?\)/);
        assert.doesNotMatch(plan, /TEMP B-TREE/);
        sql.meter.table(true);
        const rows = sql.all(groups, args);
        const [entry] = sql.meter.table(true).entries;
        if (n === 100) first.set(name, entry.steps);
        assert.equal(entry.steps, first.get(name), name + " at " + n);
        const stationArgs = [JSON.stringify(["w/a", "w/b"]), ...args.slice(1)];
        const [[json]] = sql.all(listCounts(true, true, true), stationArgs);
        const station = JSON.parse(json);
        assert.equal(station.length, 1);
        assert.deepEqual(rows, [station[0].slice(1)]);
        assert.equal(rows[0][5], index);
      }
      // With no filter, both normalized buckets contribute. The latest can come from either station.
      const rows = sql.all(groups, ["w", 0, 2, 0, 0, "", 0]);
      assert.deepEqual(rows, [["p", n + 4, 0, 0, 0, n + 7, 0, 0]]);
    }
  } finally {
    await pion.finished();
    sql.close();
  }
});

test("workspace groups use the same NULL flag defaults as station counts", () => {
  const db = wasmSql("");
  try {
    // The current schema requires mine. Allow NULL here to check every expression on its own.
    db.exec(`CREATE TABLE chat(station, project, archived, led, last_active, mine, hidden, watched, unread,
      state, running, asks, tone, waiting, pinned_at);
      ${workspaceCounts.CHAT_WS_INDEX};
      ${countsTable}
      ${workspaceCounts.CHAT_WS_TABLE};
      ${workspaceCounts.CHAT_WS_COUNTS_PUT};
      ${workspaceCounts.CHAT_WS_COUNTS_SET};
      ${workspaceCounts.CHAT_WS_COUNTS_DROP};
      WITH flag(v) AS (VALUES(NULL),(0),(1))
      INSERT INTO chat(station,project,archived,last_active,mine,hidden,watched,unread)
      SELECT 'w/a','p',0,row_number() OVER (),m.v,h.v,w.v,u.v FROM flag m,flag h,flag w,flag u;
      ${refillCounts};`);
    assert.deepEqual(db.all("SELECT count(*),sum(n) FROM chat_ws_counts"), [[16, 81]]);
    for (const mine of [0, 1]) for (const hidden of [0, 1, 2]) {
      for (const watched of [0, 1]) for (const unread of [0, 1]) {
        const args = [mine, hidden, watched, 0, "", unread];
        const expected = db.all(`SELECT count(*),max(last_active) FROM chat WHERE (?1=0 OR mine=1)
          AND (?2=2 OR coalesce(hidden,0)=?2) AND (?3=0 OR watched=1) AND (?4=0 OR unread=1)`,
          [mine, hidden, watched, unread]);
        const rows = db.all(workspaceCounts.CHAT_WS_GROUPS, ["w", ...args]);
        assert.deepEqual(rows.map((r) => [r[1], r[5]]), expected);
      }
    }
  } finally {
    db.close();
  }
});

test("a fresh search reads no messages until the turns after its first frame", async () => {
  // (the workspace at its first size, the first page's run: its seed opened alone, so no earlier answer is reused)
  const at = path.join(dir, "search");
  await corpusAt({}, at);
  const seeds = pathToFileURL(`${at}/`);
  const run = loadRealSize(seeds).runs["first-page"];
  const client = new Pion(bin);
  const replay = new Replay(client, seedOf("first-page", at, seeds), nodeSql);
  try {
    await replay.step(run.steps.find(({ op }) => op === "budget.open"));
    const { id, subscribe } = run.asked.find(({ name }) => name === "search");
    client.log = [];
    const reads = () => client.log.filter(({ sql }) => /\b(?:FROM|JOIN)\s+said\b/i.test(sql));
    const first = await replay.wire({ id, subscribe, keyed: true });
    assert.deepEqual(reads(), []);
    assert.deepEqual(first.value.messages, []);
    assert.equal(first.value.wait.reading, true);
    const frames = (await replay.drained()).filter((frame) => frame.id === id);
    const settled = await heldAfter(client, first.value, frames);
    assert.ok(reads().length > 1);
    assert.ok(settled.messages.length > 0);
  } finally {
    replay.close();
    client.close();
  }
});
