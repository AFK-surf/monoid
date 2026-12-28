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
import { countsTable, listCounts, projectCounts, refillCounts } from "../scripts/maint-sql.mjs";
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
        const chatSearchSubId = 4102;
        const winSetup = await rp.wire({ id: 4001, call: "chats.window", params: { scope: "ws", mine: false, rows: 40 } });
        assert.ok(!winSetup?.err, `${name} ${run}: setup chats.window failed: ${JSON.stringify(winSetup)}`);
        const initChatsFrame = await rp.wire({ id: chatsSubId, subscribe: chatsAsked.subscribe, keyed: true });
        assert.equal(firstFrameFault(initChatsFrame, chatsSubId, "chats"), null, `${name} ${run}: setup chats sub`);
        assert.equal(firstFrameFault(await rp.wire({ id: chatSubId, subscribe: chatAsked.subscribe, keyed: true }), chatSubId, "chat"), null, `${name} ${run}: setup chat sub`);
        const initSearchFrame = await rp.wire({ id: chatSearchSubId, subscribe: { topic: "chatSearch", scope: "ws", query: "", limit: 8 }, keyed: true });
        assert.ok(initSearchFrame && !initSearchFrame.err, `${name} ${run}: setup chatSearch sub failed: ${JSON.stringify(initSearchFrame)}`);
        await rp.drained();
        const listedItemsOf = (f) => (f?.value?.days ?? []).flatMap((d) => d.items ?? []);
        const listedIdsOf = (f) => listedItemsOf(f).map((it) => `${it.station}/${it.id}`);
        let lastListedItems = listedItemsOf(initChatsFrame);
        let lastListedTarget = lastListedItems.some((it) => `${it.station}/${it.id}` === `${station}/${session}`);
        const searchIds = new Set((initSearchFrame?.value?.items ?? []).map((it) => it.session ?? it.id));
        const otherChat = listedItemsOf(initChatsFrame).find((it) => it.station === station && it.id !== session && it.thread != null && searchIds.has(it.session ?? it.id))
          ?? listedItemsOf(initChatsFrame).find((it) => it.station === station && it.id !== session && it.thread != null)
          ?? listedItemsOf(initChatsFrame).find((it) => `${it.station}/${it.id}` !== `${station}/${session}` && it.thread != null);
        assert.ok(otherChat, `${name} ${run}: expected a second listed chat for focus switch`);
        // Place client.focus last so its hidden chat.send probe never warms caches or leaves outbox state for other calls.
        const userCalls = [
          { name: "chats.window", id: 4202, params: { scope: "ws", mine: false, rows: 60 }, expectRefresh: chatsSubId },
          { name: "chat.older", id: 4203, params: { station, thread }, expectRefresh: chatSubId },
          { name: "chat.pin", id: 4204, params: { station, session, thread, pinned: true }, expectRefresh: chatsSubId },
          { name: "chat.send", id: 4205, params: { station, thread, text: "scale gate probe", idem: "scale-gate-send-1" }, expectRefresh: chatSubId },
          { name: "chat.archive", id: 4206, params: { station, session, thread, archived: true }, expectRefresh: chatsSubId },
          {
            name: "client.focus",
            id: 4201,
            params: { visible: true, focused: true, workspace: "ws", chat: { station, session, thread, end: true } },
            before: [
              { id: 4198, call: "client.focus", params: { visible: true, focused: true, workspace: "ws", chat: { station: otherChat.station, session: otherChat.session ?? otherChat.id, thread: otherChat.thread, end: true } } },
              { id: 4199, call: "client.focus", params: { visible: false, focused: false } },
              { id: 4200, call: "chat.send", params: { station, thread, text: "scale gate focus probe", idem: "scale-gate-focus-before-1" } },
            ],
            expectRefresh: chatSubId,
            expectAlsoRefresh: chatSearchSubId,
          },
        ];
        for (const uc of userCalls) {
          if (uc.before) {
            const befores = Array.isArray(uc.before) ? uc.before : [uc.before];
            for (const step of befores) {
              await rp.wire(step);
              await rp.drained();
            }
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
          if (uc.expectAlsoRefresh) {
            assert.ok(frames.some((f) => f.id === uc.expectAlsoRefresh), `${name} ${run} call:${uc.name}: expected refresh frame for sub ${uc.expectAlsoRefresh} (got ${frames.map((f) => f.id).join(",") || "none"})`);
          }
          if (uc.name === "chat.pin") {
            const chatFrames = refreshed.filter((f) => f.id === chatSubId);
            const chatsFrames = refreshed.filter((f) => f.id === chatsSubId);
            assert.ok(chatFrames.length >= 2, `${name} ${run} call:chat.pin: expected optimistic + rollback chat frames (got ${chatFrames.length})`);
            assert.equal(chatFrames[0].value?.pinned, true, `${name} ${run} call:chat.pin: optimistic first chat frame must set pinned=true`);
            assert.equal(chatFrames[chatFrames.length - 1].value?.pinned, false, `${name} ${run} call:chat.pin: rollback terminal chat frame must restore pinned=false`);
            assert.ok(chatsFrames.length >= 2, `${name} ${run} call:chat.pin: expected optimistic + rollback chats frames (got ${chatsFrames.length})`);
            assert.ok(Array.isArray(chatsFrames[0]?.value?.days), `${name} ${run} call:chat.pin: optimistic chats frame must carry full days array`);
            assert.ok(Array.isArray(chatsFrames[chatsFrames.length - 1]?.value?.days), `${name} ${run} call:chat.pin: rollback chats frame must carry full days array`);
            const pinnedIds = (f) => f.value.days.filter((d) => d.daysAgo === -1).flatMap((d) => (d.items ?? []).map((it) => `${it.station}/${it.id}`));
            assert.ok(pinnedIds(chatsFrames[0]).includes(`${station}/${session}`), `${name} ${run} call:chat.pin: optimistic chats frame must place target in pinned group`);
            assert.ok(!pinnedIds(chatsFrames[chatsFrames.length - 1]).includes(`${station}/${session}`), `${name} ${run} call:chat.pin: rollback chats frame must remove target from pinned group`);
          } else if (uc.name === "chat.send") {
            assert.equal(reply?.ok?.queued, true, `${name} ${run} call:chat.send: reply must report queued=true`);
            assert.equal(reply?.ok?.id, uc.params.idem, `${name} ${run} call:chat.send: reply id must match idem`);
            const chatFrame = refreshed.find((f) => f.id === chatSubId);
            const outboxPut = (chatFrame?.delta ?? []).find((op) => Array.isArray(op.path) && op.path[0] === "outbox" && op.put?.id === uc.params.idem);
            assert.equal(outboxPut?.put?.text, uc.params.text, `${name} ${run} call:chat.send: optimistic chat frame must carry local outbox message`);
          } else if (uc.name === "chats.window") {
            const wChats = refreshed.findLast((f) => f.id === chatsSubId && f.value?.days);
            if (wChats) {
              lastListedItems = listedItemsOf(wChats);
              lastListedTarget = lastListedItems.some((it) => `${it.station}/${it.id}` === `${station}/${session}`);
            }
          } else if (uc.name === "chat.archive") {
            const chatFrames = refreshed.filter((f) => f.id === chatSubId);
            const chatsFrames = refreshed.filter((f) => f.id === chatsSubId);
            assert.ok(chatFrames.length >= 2, `${name} ${run} call:chat.archive: expected optimistic + rollback chat frames (got ${chatFrames.length})`);
            assert.equal(chatFrames[0].value?.archived, true, `${name} ${run} call:chat.archive: optimistic first chat frame must set archived=true`);
            assert.equal(chatFrames[chatFrames.length - 1].value?.archived, false, `${name} ${run} call:chat.archive: rollback terminal chat frame must restore archived=false`);
            assert.ok(chatsFrames.length >= 2, `${name} ${run} call:chat.archive: expected optimistic + rollback chats frames (got ${chatsFrames.length})`);
            assert.ok(Array.isArray(chatsFrames[0]?.value?.days), `${name} ${run} call:chat.archive: optimistic chats frame must carry full days array`);
            assert.ok(Array.isArray(chatsFrames[chatsFrames.length - 1]?.value?.days), `${name} ${run} call:chat.archive: rollback chats frame must carry full days array`);
            if (!DAILY || (name !== "chats" && name !== "stations")) {
              assert.equal(lastListedTarget, true, `${name} ${run} call:chat.archive: target must be listed before archive so removal/rollback assertions are non-vacuous`);
            }
            if (lastListedTarget) {
              assert.ok(!listedIdsOf(chatsFrames[0]).includes(`${station}/${session}`), `${name} ${run} call:chat.archive: optimistic chats frame must remove archived target`);
              assert.equal(listedIdsOf(chatsFrames[chatsFrames.length - 1]).includes(`${station}/${session}`), true, `${name} ${run} call:chat.archive: rollback chats frame must restore prior target visibility`);
            } else {
              // At 10x chats/stations, >60 pinned rows push unpinned k-maple-0 out of the 60-row window,
              // and only k-maple-0 has a seeded thread for chatSubId; verify listed-window removal/rollback
              // non-vacuously with an unmetered archive probe on a listed row from the current window.
              const alt = lastListedItems.find((it) => it.station === station && it.thread != null)
                ?? lastListedItems.find((it) => it.thread != null);
              assert.ok(alt, `${name} ${run} call:chat.archive: expected a listed chat with a thread in current window`);
              const altKey = `${alt.station}/${alt.session ?? alt.id}`;
              assert.ok(lastListedItems.some((it) => `${it.station}/${it.id}` === altKey), `${name} ${run} call:chat.archive: listed probe target must be in current window`);
              await rp.wire({ id: 4299, call: "chat.archive", params: { station: alt.station, session: alt.session ?? alt.id, thread: alt.thread, archived: true } });
              const altFrames = (await rp.drained()).filter((f) => f.id === chatsSubId && Array.isArray(f.value?.days));
              assert.ok(altFrames.length >= 2, `${name} ${run} call:chat.archive: listed probe expected optimistic + rollback chats frames (got ${altFrames.length})`);
              assert.ok(!listedIdsOf(altFrames[0]).includes(altKey), `${name} ${run} call:chat.archive: listed probe optimistic chats frame must remove target`);
              assert.ok(listedIdsOf(altFrames[altFrames.length - 1]).includes(altKey), `${name} ${run} call:chat.archive: listed probe rollback chats frame must restore target`);
            }
          }
          // These six user actions operate on a fixed window, so pin out to 1 to force judge()'s strict constant branch.
          runs[`call:${uc.name}`] = { sql: sumsOf(t), buckets, out: 1 };
          buckets = undefined;
        }
        await rp.wire({ id: chatsSubId, unsubscribe: true });
        await rp.wire({ id: chatSubId, unsubscribe: true });
        await rp.wire({ id: chatSearchSubId, unsubscribe: true });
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
      const judgedBig = byChatBuckets(way, a, b, a.buckets, b.buckets);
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

for (const engine of ["wasm", "native"]) {
  test(engine + " SQLite: chatGpus reads a filled workspace without visiting any profile slot", async () => {
    const sql = engine === "wasm" ? wasmSql("") : nodeSql(path.join(dir, "chat-gpus.sqlite"));
    const pion = new Pion(bin);
    const ws = "ws-gpus", station = ws + "/maple", other = ws + "/oak";
    const call = (op, args = {}) => pion.call(sql, op, args);
    const count = () => sql.all("SELECT count(*) FROM chat_gpus_row")[0][0];
    let id = 900;
    const watch = async () => {
      pion.log = [];
      const subscribe = { topic: "chatGpus", station, session: "s1" };
      const { ok } = await call("core.wire", { msg: { id: ++id, subscribe } });
      assert.equal(ok.view, "chatGpus");
      assert.equal(pion.log.filter(q => q.op !== "sql.all").length, 0, "no writes before the first view");
      assert.equal(pion.log.filter(q => q.sql.includes("JOIN chat_gpus_row")).length, 1, "read through SQLite");
      return ok.value;
    };
    try {
      await call("budget.open", { workspace: ws, station, email: "lin@example.com", sub: "s1", openAccount: true });
      const stations = ["maple", "oak"].map(id => ({ id, name: id, online: true, joined: true }));
      sql.run("INSERT OR REPLACE INTO workspace(id,json) VALUES (?,?)", [
        ws, JSON.stringify({ id: ws, name: "W", rev: 1, role: "owner", members: [], stations }),
      ]);
      const machine = { id: "vm-last", gpu: "L4", rateHourly: 4.24, pool: { chat: { session: "s1" } } };
      const last = '{"id":"p","name":"first","name":"\\u004cast","quota":{"checkedAt":123,"machines":[' + JSON.stringify(machine) + "]}}";
      for (const address of [station, other]) {
        const slots = address === station ? ['{"id":"p"}', last] : ['{"id":"p"}'];
        const overview = JSON.stringify({ profiles: slots.length });
        sql.run("INSERT INTO station(address,kind,json,confirmed,made) VALUES (?,'overview',?,1,2)", [address, overview]);
        sql.run("INSERT INTO station_part_profiles(address,profiles,profiles_rev,profiled) VALUES (?,NULL,1,?)", [address, overview]);
        slots.forEach((text, ord) => sql.run("INSERT INTO station_profile(address,ord,pid,json) VALUES(?,?,'p',?)", [address, ord, text]));
      }
      const miss = await watch();
      assert.deepEqual(miss.items.map(m => [m.id, m.account]), [["vm-last", "Last"]]);
      assert.equal(count(), 0);
      await call("budget.flushKept");
      assert.equal(count(), 2);
      const q = pion.log.find(q => q.sql.includes("JOIN chat_gpus_row"));
      const plan = sql.all("EXPLAIN QUERY PLAN " + q.sql, q.params).map(row => row[3]).join("\n");
      assert.match(plan, /SEARCH cg USING INDEX sqlite_autoindex_chat_gpus_row_1 \(address=\?\)/);
      // The miss branch is still in the plan. This view raises an error if SQLite actually visits a slot.
      sql.exec("CREATE TEMP VIEW station_profile AS SELECT * FROM main.station_profile WHERE abs(-9223372036854775808 + ord - ord)");
      assert.throws(() => sql.all("SELECT ord FROM station_profile"), /integer overflow/);
      sql.exec("PRAGMA query_only=1");
      assert.deepEqual(await watch(), miss);
      sql.exec("PRAGMA query_only=0");
      sql.exec("DROP VIEW temp.station_profile");
      for (const change of [
        "UPDATE station_profile SET json='{' WHERE address=? AND ord=0",
        "DELETE FROM station_profile WHERE address=? AND ord=0",
        "INSERT INTO station_profile(address,ord,pid,json) VALUES(?,2,NULL,'{}')",
        "UPDATE station_part_profiles SET profiled='{\"profiles\":5}' WHERE address=?",
        "UPDATE station SET made=1 WHERE address=?",
        "UPDATE station SET made=NULL WHERE address=?",
        "UPDATE station SET json='{\"profiles\":[]}' WHERE address=?",
      ]) {
        sql.exec("BEGIN");
        sql.run(change, [station]);
        const stale = await watch();
        sql.run("DELETE FROM chat_gpus_row WHERE address=?", [station]);
        assert.deepEqual(await watch(), stale, change);
        sql.exec("ROLLBACK");
        assert.equal(count(), 2);
        assert.deepEqual(await watch(), miss);
      }
    } finally {
      await pion.finished();
      sql.close();
    }
  });
}

test("native SQLite dual-connection: chatGpus flushKept recomputes under write lock and skips pre-filled or invalidated rows", async () => {
  const dbFile = path.join(dir, "chat-gpus-dual-conn.sqlite");
  const sqlA = nodeSql(dbFile);
  const sqlB = nodeSql(dbFile);
  const pion = new Pion(bin);
  const ws = "ws-gpus-dual";
  const stUpd = ws + "/upd", stPrefill = ws + "/prefill", stDel = ws + "/del", stMade = ws + "/made1", stCorrupt = ws + "/corrupt";
  const allStations = [stUpd, stPrefill, stDel, stMade, stCorrupt];
  const call = (op, args = {}) => pion.call(sqlA, op, args);
  const rowOf = (addr) => {
    const r = sqlB.all("SELECT json FROM chat_gpus_row WHERE address=?", [addr]);
    return r.length ? r[0][0] : null;
  };
  let id = 950;
  const watch = async (station = stUpd) => {
    pion.log = [];
    const { ok } = await call("core.wire", { msg: { id: ++id, subscribe: { topic: "chatGpus", station, session: "s1" } } });
    assert.equal(ok.view, "chatGpus");
    return ok.value;
  };
  const makeSlot = (vmId, name, checkedAt) => JSON.stringify({
    id: "p",
    name,
    quota: { checkedAt, machines: [{ id: vmId, gpu: "L4", rateHourly: 4.24, pool: { chat: { session: "s1" } } }] },
  });
  const seedSlim = (sql, addr, slotJson) => {
    const overview = JSON.stringify({ profiles: 1 });
    sql.run("INSERT OR REPLACE INTO station(address,kind,json,confirmed,made) VALUES (?,'overview',?,1,2)", [addr, overview]);
    sql.run("INSERT OR REPLACE INTO station_part_profiles(address,profiles,profiles_rev,profiled) VALUES (?,NULL,1,?)", [addr, overview]);
    sql.run("DELETE FROM station_profile WHERE address=?", [addr]);
    sql.run("INSERT INTO station_profile(address,ord,pid,json) VALUES (?,0,'p',?)", [addr, slotJson]);
    sql.run("DELETE FROM chat_gpus_row WHERE address=?", [addr]);
  };
  try {
    await call("budget.open", { workspace: ws, station: stUpd, email: "lin@example.com", sub: "s1", openAccount: true });
    const stations = ["upd", "prefill", "del", "made1", "corrupt"].map(s => ({ id: s, name: s, online: true, joined: true }));
    sqlA.run("INSERT OR REPLACE INTO workspace(id,json) VALUES (?,?)", [
      ws, JSON.stringify({ id: ws, name: "W", rev: 1, role: "owner", members: [], stations }),
    ]);
    for (const addr of allStations) seedSlim(sqlA, addr, makeSlot("vm-old-" + addr.split("/")[1], "Old", 10));

    // Conn A cold read: miss on all 5 stations, 0 writes, staged in pending.
    const cold = await watch(stUpd);
    assert.equal(pion.log.filter(q => q.op !== "sql.all").length, 0, "no writes before first view");
    assert.ok(cold.items.some(m => m.id === "vm-old-upd"), "conn A read old snapshot");
    assert.equal(sqlB.all("SELECT count(*) FROM chat_gpus_row")[0][0], 0);

    // Scenario A (Conn B updates station_profile for stUpd).
    sqlB.run("UPDATE station_profile SET json=? WHERE address=? AND ord=0", [makeSlot("vm-fresh-upd", "Fresh", 20), stUpd]);
    // Scenario B (Conn B updates station_profile and pre-fills chat_gpus_row for stPrefill).
    sqlB.run("UPDATE station_profile SET json=? WHERE address=? AND ord=0", [makeSlot("vm-fresh-prefill", "Fresh", 21), stPrefill]);
    const sentinel = JSON.stringify({ p: { id: "p", email: null, name: "ConnB", quota: { checkedAt: 99, machines: [{ id: "vm-sentinel", gpu: "L4", rateHourly: 4.24, pool: { chat: { session: "s1" } } }] } } });
    sqlB.run("INSERT OR REPLACE INTO chat_gpus_row(address,json) VALUES (?,?)", [stPrefill, sentinel]);
    // Scenario C (Conn B deletes stDel, sets made=1 on stMade, corrupts slot on stCorrupt).
    sqlB.run("DELETE FROM station_part_profiles WHERE address=?", [stDel]);
    sqlB.run("DELETE FROM station WHERE address=?", [stDel]);
    sqlB.run("UPDATE station SET made=1 WHERE address=? AND kind='overview'", [stMade]);
    sqlB.run("UPDATE station_profile SET json='{' WHERE address=? AND ord=0", [stCorrupt]);

    // Conn A flushes pending fills under write lock: BEGIN IMMEDIATE must precede recompute SELECT.
    pion.log = [];
    await call("budget.flushKept");
    const beginIdx = pion.log.findIndex(q => q.sql && q.sql.includes("BEGIN IMMEDIATE"));
    const selIdx = pion.log.findIndex(q => q.sql && q.sql.includes("JOIN chat_gpus_row"));
    assert.ok(beginIdx >= 0 && selIdx > beginIdx, `BEGIN IMMEDIATE (${beginIdx}) must precede recompute SELECT (${selIdx})`);
    const updRow = rowOf(stUpd);
    assert.ok(updRow && updRow.includes("vm-fresh-upd") && !updRow.includes("vm-old-upd"), "scenario A: conn B fresh value persisted, never conn A stale snapshot");
    assert.equal(rowOf(stPrefill), sentinel, "scenario B: conn B pre-filled chat_gpus_row untouched");
    assert.equal(rowOf(stDel), null, "scenario C: deleted station has no dirty chat_gpus_row");
    assert.equal(rowOf(stMade), null, "scenario C: made=1 station has no dirty chat_gpus_row");
    assert.equal(rowOf(stCorrupt), null, "scenario C: corrupt slot station has no dirty chat_gpus_row");

    // Parity check: clear Conn A's in-memory caches so reads hit SQLite and observe Conn B's fresh value.
    sqlB.run("DELETE FROM chat_gpus_row WHERE address=?", [stPrefill]);
    await call("budget.clearRowCaches");
    const afterWithKept = await watch(stUpd);
    assert.ok(pion.log.some(q => q.op === "sql.all"), "afterWithKept must read from SQLite");
    assert.ok(afterWithKept.items.some(m => m.id === "vm-fresh-upd"), "afterWithKept must observe Conn B's vm-fresh-upd");
    sqlB.run("DELETE FROM chat_gpus_row");
    await call("budget.clearRowCaches");
    const afterWithoutKept = await watch(stUpd);
    assert.ok(pion.log.some(q => q.op === "sql.all"), "afterWithoutKept must read from SQLite");
    assert.deepEqual(afterWithKept, afterWithoutKept, "scenario A+C parity with no chat_gpus_row");

    // Scenario B2: when Conn B already populated every pending row, flushKept enters write lock, recomputes, and issues 0 INSERTs.
    sqlB.run("DELETE FROM chat_gpus_row");
    seedSlim(sqlB, stUpd, makeSlot("vm-b2-old", "Old", 30));
    await call("budget.clearRowCaches");
    await watch(stUpd);
    assert.ok(pion.log.some(q => q.op === "sql.all"), "scenario B2 cold read must read from SQLite");
    for (const addr of [stUpd, stPrefill]) {
      sqlB.run("INSERT OR REPLACE INTO chat_gpus_row(address,json) VALUES (?,?)", [addr, sentinel]);
    }
    pion.log = [];
    await call("budget.flushKept");
    const b2BeginIdx = pion.log.findIndex(q => q.sql && q.sql.includes("BEGIN IMMEDIATE"));
    const b2SelIdx = pion.log.findIndex(q => q.sql && q.sql.includes("JOIN chat_gpus_row"));
    assert.ok(b2BeginIdx >= 0 && b2SelIdx > b2BeginIdx, `scenario B2: BEGIN IMMEDIATE (${b2BeginIdx}) must precede recompute SELECT (${b2SelIdx})`);
    const cgrWrites = pion.log.filter(q => q.sql && q.sql.includes("INSERT INTO chat_gpus_row"));
    assert.equal(cgrWrites.length, 0, "scenario B2: 0 writes when all valid pending rows already exist");
    assert.equal(rowOf(stUpd), sentinel, "scenario B2: conn B row preserved");
  } finally {
    await pion.finished();
    sqlB.close();
    sqlA.close();
  }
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
