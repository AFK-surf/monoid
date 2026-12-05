// Measure complete UTF-8 wire frames from the Pion core on real SQLite.
import assert from "node:assert/strict";
import fs from "node:fs";
import { gunzipSync } from "node:zlib";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { assertCorpusShape, buildPion, coldRuntime, nodeSql } from "./parity-b6d2-budgets-support.mjs";

const workspace = "ws";
const station = "ws/maple";
const thread = 2002;
const agent = "chat:c-0123456789abcdef0123456789abcdef";
const email = "lin@example.com";
const now = 1795460000000;
const bytes = (v) => Buffer.byteLength(JSON.stringify(v));
const people = [];
let dir, db, pion;

function bar(label, value, max) {
  const size = bytes(value);
  if (process.env.CORE_PERF_PRINT) console.log(JSON.stringify({ label, bytes: size, limit: max }));
  assert.ok(size <= max, `${label}: ${size} > ${max} bytes`);
}
async function rpc(op, args) {
  return (await pion.call(db, op, args, false)).ok;
}
async function wire(msg) {
  const result = await rpc("core.wire", { msg });
  assert.ok(result && !result.error, JSON.stringify(result));
  return result;
}
async function outline(call, params) {
  return wire({ id: 21, call, params: { station, thread, ...params } });
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-wire-budget-"));
  pion = buildPion(dir);
  db = nodeSql(path.join(dir, "account.sqlite"));
  await rpc("l5real.initPionDb", {});
  const total = 1600;
  const summary = { id: thread, last: total, title: "迁移演练", sessions: [{ session: agent }], surface: "ember" };
  db.run("INSERT INTO thread(station,id,listed,last,json) VALUES (?,?,1,?,?)", [station, thread, total, JSON.stringify(summary)]);
  db.run("INSERT INTO workspace(id,json) VALUES (?,?)", [workspace, JSON.stringify({ id: workspace, name: "Example", stations: [{ id: "maple", name: "Maple" }], members: [] })]);
  db.run("INSERT INTO account_doc(name,json) VALUES ('me',?)", [JSON.stringify({ user: { sub: "s1", email }, workspaces: [{ id: workspace, name: "Example", role: "owner" }] })]);
  db.exec("BEGIN");
  for (let n = 1; n <= total; n++) {
    const person = n % 3 === 0;
    const author = person ? email : agent;
    const text = person ? `本次的计划，example iteration 1。第 ${n} 次验证。`.repeat(4)
      : "迁移演练的完整记录导出新实例".repeat(2) + "逻辑复制" + "追平增量延迟稳定切换停写校验".repeat(10);
    if (person) people.push(n);
    const message = { thread, n, kind: "message", ts: `${thread}.${n}`, authorKind: person ? "person" : "agent", author, text, at: now - (total - n) * 25 * 60000 };
    db.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,?,?)", [station, thread, n, JSON.stringify(message)]);
  }
  db.exec("COMMIT");
  await rpc("budget.open", { workspace, station, email, sub: "s1" });
});
after(() => {
  pion?.close();
  db?.close();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

test("four weeks of chat outline rows fit the first-frame bar, including the heaviest hundred", async () => {
  const all = [];
  for (let i = 0; i < people.length; i += 100) {
    const frame = await outline("chat.outline.rows", { seqs: people.slice(i, i + 100) });
    all.push(...frame.ok.rows);
  }
  assert.equal(all.length, 533);
  const newest = await outline("chat.outline.rows", { seqs: people.slice(-100) });
  assert.equal(newest.ok.rows.length, 100);
  bar("outline.newest100", newest, 32768);
  const heaviest = all.sort((a, b) => bytes(b) - bytes(a)).slice(0, 100);
  bar("outline.heaviest100", { ...newest, ok: { rows: heaviest } }, 32768);
});

test("outline search returns the newest fifty and counts every omitted hit", async () => {
  for (const query of ["的", "，", "。", "e", "a", "i", "1", "逻辑复制"]) {
    const frame = await outline("chat.outline.find", { query });
    const result = frame.ok;
    const items = result.days.flatMap(d => d.items);
    assert.ok(result.total > 50, query);
    assert.equal(items.length, 50);
    assert.equal(result.more, result.total - 50);
    if (query === "逻辑复制") assert.ok(items.every(r => r.agent && r.author === agent && r.snippet.endsWith("…")));
    bar(`outline.find ${query}`, frame, 32768);
  }
});

// Empty database made by open_account_db at 12f2dbd4ce4e, plus one synthetic account_doc.
test("a parent-revision account upgrades all six indexes and the next cold open writes nothing", async () => {
  const fixture = new URL("./parity-b6d2-budgets-parent.sqlite.gz", import.meta.url);
  const file = path.join(dir, "parent.sqlite");
  fs.writeFileSync(file, gunzipSync(fs.readFileSync(fixture)));
  const indexes = ["chat_session_order", "log_use_evicted", "said_at", "said_station_at", "session_active_list", "station_kind_address"];
  const found = sql => sql.all("SELECT name FROM sqlite_master WHERE type='index' ORDER BY name")
    .flat().filter(name => indexes.includes(name));
  const open = sql => pion.call(sql, "l5real.initPionDb", {});
  let sql = nodeSql(file);
  try {
    assert.deepEqual(found(sql), []);
    sql.exec("PRAGMA query_only=ON");
    await assert.rejects(open(sql), /readonly database/);
    assert.deepEqual(found(sql), []);
    sql.exec("PRAGMA query_only=OFF");
    const upgraded = await open(sql);
    assert.equal(upgraded.ok.readOnly, false);
    assert.ok(upgraded.count.writes > 0);
    assert.deepEqual(found(sql), indexes);
  } finally { sql.close(); }

  sql = nodeSql(file);
  try {
    const warm = await open(sql);
    assert.equal(warm.count.writes, 0);
    assert.equal(warm.count.transactions, 0);
    assert.deepEqual(sql.all("SELECT json FROM account_doc WHERE name='migration-test'"), [['{"kept":true}']]);
    sql.exec("DROP INDEX said_at; PRAGMA user_version=1000; PRAGMA query_only=ON");
    const future = await open(sql);
    assert.equal(future.ok.readOnly, true);
    assert.equal(future.count.writes, 0);
    assert.deepEqual(found(sql), indexes.filter(name => name !== "said_at"));
  } finally { sql.close(); }
});

test("a second changelog page appends thirty entries by key within 32 KiB", async () => {
  const entries = Array.from({ length: 180 }, (_, i) => ({
    version: 2000 - i, at: Math.floor(now / 1000) - 5400 * i, parts: ["web"],
    commit: (i + 1).toString(16).padStart(40, "0"), fixes: [],
    text: ["改进：工作区打开聊天时，保留已经显示的消息和阅读位置。" + i],
  }));
  const record = { device: { app: "web", build: 1990 }, seen: 1980, feed: { entries, released: { web: 2000 } } };
  await rpc("budget.changelog", { record });
  const page = (id, limit, from) => wire({ id, subscribe: { topic: "changelog", limit }, keyed: true, from });
  const first = await page(41, 30);
  const more = await page(42, 60, 41);
  assert.equal(more.from, 41, JSON.stringify(more).slice(0, 200));
  assert.ok(more.delta.every(op => !("set" in op && op.path[0] === "tabs")));
  const applied = await rpc("collections.applyKeyed", { value: first.value, ops: more.delta });
  const count = (v) => v.tabs.find(t => t.days.length).days.reduce((sum, d) => sum + d.entries.length, 0);
  assert.equal(count(first.value), 30);
  assert.equal(count(applied), 60);
  assert.deepEqual(applied, (await page(43, 60)).value);
  bar("changelog.pageMore", more, 32768);
});

test("a working agent emits one delta per changed activity line across a twenty-event turn", async () => {
  const key = "k1";
  const topic = { topic: "live", station, key };
  const push = (event) => rpc("budget.live", { station, event: { key, ...event } });
  await wire({ id: 51, subscribe: topic, keyed: true });
  const timeline = Array.from({ length: 160 }, (_, i) => ({
    at: new Date(now - (160-i) * 60000).toISOString(), kind: i % 2 ? "thinking" : "assistant",
    text: "检查目标工作区的同步状态。".repeat(10) + i,
  }));
  await push({ type: "timeline", start: 0, entries: timeline, usage: { modelCalls: 40, outputTokens: 16000 } });
  await push({ type: "steps", steps: [], phase: { phase: "working", elapsedMs: 40000 } });
  await push({ type: "work", tasks: [], plan: [] });
  await rpc("core.refreshTopic", { topic: "live" });
  const fresh = async () => {
    const frame = await wire({ id: 52, subscribe: topic, keyed: true });
    await rpc("core.wire", { msg: { id: 52, unsubscribe: true } });
    return frame;
  };
  let whole = await fresh();
  bar("live.snapshot", whole, 32768);
  let changed = 0;
  const step = (event) => ({ type: "step", event });
  const start = (id, kind, fields) => step({ kind: "start", id, step: kind, input: "", ...fields });
  const end = id => step({ kind: "end", id });
  const rate = tokensPerSecond => ({ type: "rate", tokensPerSecond });
  const entry = (i, e) => ({ type: "timeline", start: 160 + i, entries: [{ at: new Date(now + i*3000).toISOString(), ...e }] });
  const command = "pnpm exec tsgo --noEmit && node --test test/topic-bytes.test.ts";
  const tool = length => ({ tool: "Bash", input: JSON.stringify({ command: command.slice(0, length) }) });
  const turn = [
    start("s2","text"), rate(41), rate(44), end("s2"), rate(0), entry(0,{kind:"assistant",text:"先检查，再测量。"}),
    start("s3","tool",{tool:"Bash"}), start("s3","tool",tool(20)), start("s3","tool",tool(50)),
    start("s3","tool",tool(command.length)), end("s3"), entry(1,{kind:"tool_call",tool:"Bash",callId:"turn",text:tool(command.length).input}),
    {type:"work",tasks:[],plan:[]}, entry(2,{kind:"tool_result",tool:"Bash",callId:"turn",ok:true,text:"9 tests passed"}),
    start("s4","thinking"), rate(52), rate(55), end("s4"), rate(0), entry(3,{kind:"thinking",text:"已核对字节。"}),
  ];
  for (const [i, event] of turn.entries()) {
    await push(event);
    const frames = (await rpc("core.refreshTopic", { topic:"live" })).filter(f => f.id === 51);
    const current = await fresh();
    if (JSON.stringify(whole.value.activity) === JSON.stringify(current.value.activity)) {
      assert.equal(frames.length, 0, "unchanged line at event " + i);
    } else {
      changed++;
      assert.equal(frames.length, 1);
      bar("live.event." + i, frames[0], 4096);
    }
    whole = current;
  }
  assert.ok(changed >= 8, "changed lines " + changed + ": " + JSON.stringify(whole).slice(0, 220));
});

const snapshotKiB = {
  "chat six pages": 264,
  "chat compact six pages": 264,
  "vaultUses": 128,
  "jobLog 400": 96,
  "jobLog 300": 72,
  "drive": 72,
  // (its first window, 30 rows as the app asks them: real-size-asked.ts WINDOWS; the list of all of them, under the bar)
  "chats mine": 40,
  "history": 56,
  "chat": 56,
  "chat compact": 56,
  "chatLetters": 40,
};
const deltaKiB = {
  // (a list scrolled near its foot told a window a step more: the step's 20 rows, ~1 KB each, put in its days, never
  // the list whole again; a step of rows a screen holds is what the app needs the moment it comes)
  "chats mine/grown": 24,
  "chats/grown": 24,
  "chats grouped/grown": 24,
  "vaultUses/used": 128,
  "drive/file": 72,
  "chatLetters/letter": 40,
  "devices/device": 24,
  "connects/down": 24,
  "connect/session": 24,
  "connectCandidates/session": 24,
  "longJobs/down": 24,
  "chatThings/thing": 16,
  "chatThings q/thing": 16,
  "driveBrowse phone/file": 16,
  "driveBrowse columns/file": 16,
  "archive/down": 16,
  "notices/card": 16,
  "longJobs/job": 16,
  "resources/sample": 8,
  "connects mine/down": 8,
  "stationPart automaticDecisions/decided": 8,
};

// Captured from the generated real-size workspace. Text and identity tokens have been replaced
// with synthetic words of the same UTF-8 width. Each distinct scalar or subtree is stored once.
function loadCorpus() {
  const url = new URL("./parity-b6d2-budgets-fixture.json.gz", import.meta.url);
  const corpus = JSON.parse(gunzipSync(fs.readFileSync(url)));
  const expanded = [];
  for (const [kind, ...parts] of corpus.nodes) {
    if (kind === 0) expanded.push(parts[0]);
    else if (kind === 1) expanded.push(parts.map(i => expanded[i]));
    else {
      assert.equal(kind, 2);
      const obj = Object.create(null);
      for (let i = 0; i < parts.length; i += 2) obj[parts[i]] = expanded[parts[i + 1]];
      expanded.push({ ...obj });
    }
  }
  return { ...corpus, values: corpus.values.map(i => expanded[i]) };
}

function weighed(label, frame, limitKiB, tsBytes, first = false) {
  assert.ok(frame, label);
  const wireText = first ? frame.event : frame.wire;
  assert.equal(typeof wireText, "string", label);
  const size = Buffer.byteLength(wireText);
  if (process.env.CORE_PERF_PRINT) console.log(JSON.stringify({ label, bytes: size, authenticatedBytes: Buffer.byteLength(frame.wire), tsBytes, limit: limitKiB * 1024 }));
  assert.ok(size <= limitKiB * 1024, `${label}: ${size} B exceeds ${limitKiB} KiB`);
  return JSON.parse(wireText);
}

test("real-size first frames, subscribed changes, and kept subscriptions fit their wire budgets", async () => {
  const corpus = loadCorpus();
  const { asked, causes, changed, first, initialBytes, kept, values } = corpus;
  const measured = new Set(Object.values(asked).map(a => a.topic));
  assert.deepEqual(Object.keys(corpus.unmeasured).sort(), corpus.topics.filter(t => !measured.has(t)).sort());
  const registry = fs.readFileSync(new URL("../packages/protocol/src/protocol.pion", import.meta.url), "utf8")
    .split("fn topic_spec_fields(")[1].split("\n}")[0];
  assert.deepEqual([...new Set([...registry.matchAll(/name == "([^"]+)"/g)].map(m => m[1]))].sort(), [...corpus.topics].sort());
  const changing = new Set(["live", ...changed.map(c => c.name)]);
  assert.deepEqual(Object.keys(corpus.still).sort(), Object.keys(asked).filter(n => !changing.has(n)).sort());
  assert.equal(Object.keys(asked).length, 92);
  assert.deepEqual(Object.keys(first).sort(), Object.keys(asked).sort());
  assert.equal(causes.length, 44);
  assert.equal(changed.length, 146);
  const replay = (name, base, next = [], keep = false) =>
    rpc("budget.replay", { topic: asked[name], first: values[base], next: next.map(i => values[i]), keep });
  for (const [name, base] of Object.entries(first)) {
    const [wireText] = await replay(name, base);
    const frame = weighed(name, wireText, snapshotKiB[name] ?? 32, initialBytes[name], true);
    assert.deepEqual(frame.value, values[base], name);
    assertCorpusShape(name, frame.value, corpus);
  }
  for (const { name, cause, base, next, tsBytes } of changed) {
    const label = `${name}/${cause}`;
    const [, ...frames] = await replay(name, base, next);
    assert.equal(frames.length, next.length);
    let held = values[base];
    for (const [i, wireText] of frames.entries()) {
      const m = weighed(label, wireText, deltaKiB[label] ?? 4, tsBytes[i]);
      held = "value" in m ? m.value : await rpc("collections.applyKeyed", { value: held, ops: m.delta });
      assert.deepEqual(held, values[next[i]], label);
    }
  }
  const keptNames = ["workspace", "stations", "stationNet", "profiles", "connects", "usage", "archive", "chat"];
  const names = Object.keys(asked).filter(name => keptNames.includes(asked[name].topic));
  const pairs = names.flatMap(name => ["host", "quota", "message", "minute"].map(cause => `${name}/${cause}`));
  assert.deepEqual(kept.map(k => `${k.name}/${k.cause}`).sort(), pairs.sort());
  for (const { name, cause, base, next } of kept) {
    const label = `${name}/${cause}/again`;
    const [, wireText] = await replay(name, base, [next], true);
    const m = weighed(label, wireText, 4);
    const old = values[base];
    const clean = asked[name].topic === "profiles" ? cleanProfiles(old) : old;
    const held = "same" in m ? old : "kept" in m ? await rpc("collections.applyKeyed", { value: clean, ops: m.delta }) : m.value;
    assert.deepEqual(held, values[next], label);
  }
});

function cleanProfiles({ machineLogins, manages, ...profile }) {
  for (const k of ["items", "profiles"]) {
    if (Array.isArray(profile[k])) profile[k] = profile[k].map(({ login, ...row }) => row);
  }
  return profile;
}

test("SQLite chat pages, the chat list, and chat search send populated authenticated frames within budget", async () => {
  // Keep 300 chat headers on disk. Only the first 30 list rows and eight search hits should reach the page.
  const add = db.raw.prepare(`INSERT INTO chat(station,id,archived,ord,thread,session,last_active,title,json)
                              VALUES (?,?,0,?,?,?,?,?,?)`);
  db.exec("BEGIN");
  for (let i = 0; i < 300; i++) {
    const id = `budget-row-${i}`;
    const session = i === 0 ? agent : id;
    const th = i === 0 ? thread : thread + i;
    const title = "迁移演练 " + i;
    const last = now - i * 60000;
    const row = { id, session, thread: th, title, lastActiveAt: last, mine: true, agents: [{ key: session, process: "running" }] };
    add.run(station, id, i, th, session, last, title, JSON.stringify(row));
  }
  db.exec("COMMIT");
  await wire({ id: 60, call: "chats.window", params: { scope: workspace, rows: 30 } });
  const list = await wire({ id: 61, subscribe: { topic: "chats", scope: workspace }, keyed: true });
  const search = await wire({ id: 62, subscribe: { topic: "chatSearch", scope: workspace, query: "迁移", limit: 8, station }, keyed: true });
  const chat = await wire({ id: 63, subscribe: { topic: "chat", station, thread }, keyed: true });
  for (const frame of [list, search, chat]) {
    assert.ok(Number.isInteger(frame.conn) && Number.isInteger(frame.authGen), JSON.stringify(frame).slice(0, 160));
  }
  const rows = list.value.days.flatMap(d => d.items);
  assert.equal(rows.length, 30);
  assert.equal(search.value.items.length, 8);
  assert.ok(chat.value.messages.length >= 20, JSON.stringify(chat.value).slice(0, 200));
  bar("native.chats", list, 32768);
  bar("native.chatSearch", search, 32768);
  bar("native.chat", chat, 56 * 1024);
});

test("load.cold_start_multi_account opens only the active database and serves its cached chats", async () => {
  const accounts = ["s2", "s1", "s3"].map(sub => ({
    sub, email: sub + "@example.com", name: sub, picture: "", access: "test-" + sub,
    refresh: "test-refresh-" + sub, access_expires: 2000000000, session: "test-session-" + sub,
  }));
  const files = new Map([["drive-kept", nodeSql(path.join(dir, "drive.sqlite"))]]);
  try {
    for (const account of accounts) {
      const name = "account-" + account.sub;
      const sql = nodeSql(path.join(dir, name + ".sqlite"));
      files.set(name, sql);
      await pion.call(sql, "l5real.initPionDb", {});
      const ws = "ws" + account.sub.slice(1);
      sql.run("INSERT INTO account_doc(name,json) VALUES ('me',?)", [JSON.stringify({
        user: { sub: account.sub, email: account.email }, workspaces: [{ id: ws, name: ws, role: "owner" }],
      })]);
      sql.run("INSERT INTO workspace(id,json) VALUES (?,?)", [ws, JSON.stringify({
        id: ws, name: ws, members: [], stations: [{ id: "st", name: "Station" }],
      })]);
    }
    const active = files.get("account-s2");
    for (let i = 0; i < 50; ++i) {
      const id = "c" + i, title = "Cached Chat " + i;
      active.run("INSERT INTO chat(station,archived,id,ord,session,title,json) VALUES ('ws2/st',0,?,?,?,?,?)",
        [id, i, id, title, JSON.stringify({ id, title, session: id, agents: [] })]);
    }
    const request = { id: 81, call: "chats.window", params: { stations: ["ws2/st"], limit: 50 } };
    await coldRuntime(dir, accounts, files, request);
    // The TS budget ends after data.chat(c0) and data.chat(c49). Count both native
    // keyed lookups on the file the runtime actually mounted. The wire page below
    // also exercises authorization, dispatch, and the full fifty-row window.
    let lookupReads = 0;
    const run = await coldRuntime(dir, accounts, files, request, async opens => {
      const mounted = opens.filter(name => name.startsWith("account-"));
      assert.deepEqual(mounted, ["account-s2"]);
      for (const id of ["c0", "c49"]) {
        const { ok, count } = await pion.call(files.get(mounted[0]), "budget.cachedChat", { station: "ws2/st", id });
        assert.equal(ok, id);
        lookupReads += count.statements;
      }
    });
    const readsToReady = run.startupReads + lookupReads;
    if (process.env.CORE_PERF_PRINT) console.log(JSON.stringify({ coldStart: { opens: run.opens, readsToReady, startupReads: run.startupReads, lookupReads, wireReads: run.reads.length - run.startupReads, accountWrites: run.writes.filter(w => w.name.startsWith("account-")).length, writes: run.writes.length, page: run.frames.at(-1)?.id } }));
    assert.deepEqual(run.opens.filter(n => n.startsWith("account-")), ["account-s2"]);
    assert.equal(accounts.filter(a => !run.opens.includes("account-" + a.sub)).length, 2);
    assert.deepEqual(run.writes.filter(w => w.name.startsWith("account-")), []);
    assert.ok(run.writes.length <= 4 && readsToReady <= 60, JSON.stringify(run.reads));
    const frame = run.frames.find(m => m.id === 81);
    assert.ok(frame?.ok, JSON.stringify(frame));
    assert.deepEqual(new Set(frame.ok.rows.map(r => r.id)), new Set(Array.from({ length: 50 }, (_, i) => "c" + i)));
  } finally {
    for (const sql of files.values()) sql.close();
  }
});

test("a station shared delta and a renamed chat rebuild one visible row at three workspace and window sizes", async () => {
  const topic = { topic: "chats", scope: workspace };
  for (const [total, shown, twoDays] of [[300, 30, false], [900, 30, false], [300, 90, false], [300, 30, true]]) {
    const work = [];
    for (const shared of [false, true]) {
      await rpc("budget.open", { workspace, station, sub: "s1", email });
      db.exec("DELETE FROM chat");
      const insert = db.raw.prepare("INSERT INTO chat(station,archived,id,ord,thread,session,last_active,title,json) VALUES (?,0,?,?,?,?,?,?,?)");
      const targets = [];
      db.exec("BEGIN");
      for (let i = 0; i < total; i++) {
        const id = "row-" + i, last = now - i * 60000 - (twoDays && i >= shown / 2 ? 86400000 : 0);
        const row = { id, session: id, thread: i + 1, title: "Chat " + i, lastActiveAt: last, agents: [] };
        insert.run(station, id, i, i + 1, id, last, row.title, JSON.stringify(row));
        if (i === 4 || (twoDays && i === shown / 2 + 4)) targets.push(row);
      }
      db.exec("COMMIT");
      await wire({ id: 89, call: "chats.window", params: { rows: shown, scope: workspace } });
      const rows = (twoDays ? [...targets, ...targets] : targets).map((row, i) => ({ ...row, title: "Changed title " + i }));
      const samples = await rpc("budget.viewWork", { topic, rows, shared, now });
      assert.deepEqual(samples.map(s => s.indexed), twoDays ? [2 + shown / 2, shown / 2, 0, 0] : [1 + shown]);
      for (const [i, out] of samples.entries()) {
        const target = rows[i];
        if (process.env.CORE_PERF_PRINT) console.log(JSON.stringify({ viewWork: { total, shown, via: shared ? "sharedDelta" : "rename", ...out } }));
        assert.equal(out.keys, 1);
        assert.equal(out.made, 1);
        assert.equal(out.read, 1);
        assert.equal(out.reused, shown - 1);
        assert.ok(out.shared <= (twoDays ? 19 : 15) && out.diffed <= 4, JSON.stringify(out));
        assert.deepEqual(out.ops, [{ path: ["days"], key: ["daysAgo"], patch: twoDays ? i % 2 : 0, ops: [
          { path: ["items"], key: ["station", "id"], patch: [station, target.id], ops: [
            { path: ["title"], set: target.title },
          ] },
        ] }]);
        if (i === 0) work.push(out);
      }
    }
    for (const field of ["read", "made", "shared", "diffed"]) assert.ok(work[1][field] <= work[0][field], field);
  }
});
