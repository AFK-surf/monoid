// Measure complete UTF-8 wire frames from the Pion core on real SQLite.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

test("real-size output decoration is repeatable for every ASKED variant", async () => {
  const corpus = loadCorpus();
  const { asked, first, values, types, shapes } = corpus;
  const root = new URL("../../../", import.meta.url);
  const source = "client/core-ts/test/real-size-asked.ts";
  const file = new URL(source, root);
  // The core CI checkout leaves the TypeScript tests in Git's tree, outside its sparse worktree.
  const reference = fs.existsSync(file)
    ? fs.readFileSync(file, "utf8")
    : execFileSync("git", ["show", "HEAD:" + source], { cwd: root, encoding: "utf8" });
  const exactNames = reference.split("export const ASKED:")[1].split("\n};")[0];
  const cacheSpans = { modelCache: "d7", "modelCache/h6": "h6" };
  assert.deepEqual([...Object.keys(asked), ...Object.keys(cacheSpans)].sort(),
    [...exactNames.matchAll(/^  "([^"]+)": \{ topic:/gm)].map(m => m[1]).sort());
  assert.deepEqual(new Set(Object.keys(first)), new Set(Object.keys(asked)));
  const decorate = (op, value) => rpc(op, { value, now, lang: "zh", offsetMin: 0 });

  // The byte-budget corpus substitutes text even in enum fields. Restore only that
  // vocabulary using the production schema so the typed pass exercises populated rows.
  const names = new Set();
  const namesIn = ty => {
    if (typeof ty === "string") names.add(ty);
    else if ("tuple" in ty) ty.tuple.forEach(namesIn);
    else namesIn(ty.opt ?? ty.vec ?? ty.map);
  };
  Object.values(types).forEach(namesIn);
  for (const shape of Object.values(shapes)) {
    if (shape.kind === "struct") shape.fields.forEach(field => namesIn(field.ty));
    if (shape.kind === "tagged") Object.values(shape.variants).forEach(namesIn);
  }
  const words = await rpc("present.enumWords", { names: [...names] });
  const restoreWords = (ty, value) => {
    if (value === null || value === undefined || ty === undefined) return value;
    if (typeof ty !== "string") {
      if ("opt" in ty) return restoreWords(ty.opt, value);
      if ("vec" in ty && Array.isArray(value)) return value.map(item => restoreWords(ty.vec, item));
      if ("tuple" in ty && Array.isArray(value)) return value.map((item, index) => restoreWords(ty.tuple[index], item));
      if ("map" in ty && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, restoreWords(ty.map, item)]));
      }
      return value;
    }
    const allowed = words[ty];
    if (allowed && typeof value === "string" && !allowed.includes(value)) {
      return allowed.find(word => word.length === value.length) ?? allowed[0];
    }
    const shape = shapes[ty];
    if (typeof value !== "object" || !shape) return value;
    if (shape.kind === "tagged") {
      const variant = shape.variants[value[shape.tag]];
      return { ...value, [shape.content]: restoreWords(variant, value[shape.content]) };
    }
    if (shape.kind !== "struct") return value;
    const out = { ...value };
    for (const field of shape.fields) {
      if (Object.hasOwn(out, field.name)) out[field.name] = restoreWords(field.ty, out[field.name]);
    }
    return out;
  };

  const output = async (name, value, ty = types[name]) => {
    const timed = await decorate("present.times", value);
    if (ty === undefined) return timed;
    if (typeof ty === "string") {
      const shaped = await rpc("present.asShaped", { shape: ty, value: timed });
      assert.ok(shaped !== null, `${name} conforms to ${ty}`);
      return shaped;
    }
    const shaped = await rpc("conform", { ty, value: timed });
    assert.ok("ok" in shaped && shaped.ok !== null, `${name} conforms`);
    return shaped.ok;
  };
  for (const [name, index] of Object.entries(first)) {
    const once = await output(name, restoreWords(types[name], values[index]));
    assertCorpusShape(name, once, corpus);
    assert.deepEqual(await output(name, once), once, name);
    if (asked[name].topic === "chat" && asked[name].compact === true) {
      assert.ok(once.agents.some(agent => agent.hasJobs), name);
      assert.deepEqual(await decorate("present.compactChat", once), once, name);
    }
  }

  // Main added these queries after the byte-budget corpus was captured. Use the
  // station pace projector with the same hour and quarter windows as real-size.ts.
  const models = [
    ["claude", "claude-opus-5-5"], ["claude", "claude-fable-5-2[1m]"], ["claude", "claude-sonnet-5-5"],
    ["agy", "claude-opus-5-5"], ["agy", "gemini-4-neon"], ["agy", "gemini-4-hydrogen-high"],
    ["codex", "gpt-6.2-sol"], ["codex", "gpt-6.1-terra"], ["kiro", "claude-sonnet-5-5"],
    ["grok", "grok-5-code"], ["cursor", "composer-2"], ["devin", "swe-2"],
    ["hermes", "anthropic/claude-opus-5.5"], ["pi", "openrouter/kimi-k3"],
  ];
  const buckets = (last, length, stationIndex) => Array.from({ length }, (_, offset) => {
    const at = last - offset;
    return models.filter((_, i) => i < 3 || i % 4 !== stationIndex % 4).map(([runtime, model], i) => ({
      at, runtime, model, totalIn: 2400000 + i * 10000, cacheRead: 2000000 - (i + offset) * 1000,
      cont: 32, drop: 3, dropHot: 1, dropTtl: 1, dropSwitch: 1,
      expTok: 2880000, lostTok: 240000, ...(i % 7 === 6 ? {} : { penaltyUsd: 0.93 }),
    }));
  }).flat();
  const addresses = Array.from({ length: 6 }, (_, i) => `ws/cache-${i}`);
  const hour = Math.floor(now / 3600000);
  const quarter = Math.floor(now / 900000);
  const pace = Object.fromEntries(addresses.map((address, i) => [address, {
    cacheHours: buckets(hour, 193, i),
    cacheQuarters: buckets(quarter, quarter - (hour - 8) * 4 + 1, i),
  }]));
  for (const [name, span] of Object.entries(cacheSpans)) {
    const value = await rpc("model.caches", { stations: addresses, pace, now, span, lang: "zh" });
    const once = await output(name, value, "ModelCacheView");
    assert.equal(once.rows.length, 12, name);
    assert.equal(once.hidden, models.length - once.rows.length, name);
    assert.equal(once.rows.filter(row => row.trend.length > 0).length, 8, name);
    assert.deepEqual(await output(name, once, "ModelCacheView"), once, name);
  }

  // The wire job shape omits startedAt. Re-reading it as a station job loses elapsed time.
  // Exercise each case without relying on the synthetic corpus's redacted enum words.
  const twice = {
    "chat": [5, " · 5 小时"],
    "chat six pages": [5, " · 5 小时"],
    "job": [20, "运行中 · 20 小时 · 20 条通知"],
  };
  for (const [name, [hours, expected]] of Object.entries(twice)) {
    const value = values[first[name]];
    const job = name === "job" ? value : value.agents[0].jobs[0];
    assert.ok(job && ("port" in job) === (name !== "job"), name);
    const once = await decorate("present.job", { ...job, state: "running", startedAt: now - hours * 3600000 });
    const again = await decorate("present.job", once);
    if (name === "job") {
      assert.equal(once.detail, expected);
      assert.equal(again.detail, "运行中 · 0 秒 · 20 条通知");
    } else {
      assert.equal(once.meta[1].text, expected);
      assert.equal(again.meta[1].text, " · 0 秒");
    }
  }

  // A peek is a projection of a station entry. Its wire shape carries no source entries.
  const peek = values[first.messagePeek];
  assert.equal(typeof peek.text, "string");
  assert.equal(await decorate("present.messagePeek", peek), null);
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
    }, dir, true);
    assert.ok(run.startupMs >= 200 && run.startupMs <= 250, `Ready in ${run.startupMs}ms with all device reads delayed by 200ms`);
    assert.ok(run.requestMs[0] <= 300, `First cached chat window arrives at ${run.requestMs[0]}ms`);
    const readsToReady = run.startupReads + lookupReads;
    if (process.env.CORE_PERF_PRINT) console.log(JSON.stringify({ coldStart: { opens: run.opens, startupMs: run.startupMs, firstWindowMs: run.requestMs[0], readsToReady, startupReads: run.startupReads, lookupReads, wireReads: run.reads.length - run.startupReads, accountWrites: run.writes.filter(w => w.name.startsWith("account-")).length, writes: run.writes.length, page: run.frames.at(-1)?.id } }));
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
        assert.equal(out.read, 0);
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

test("a chat reads its requested tail and forgets the row count when its last subscriber leaves", async () => {
  const target = { station, thread: 47 };
  const log = (name) => ({ id: 71, subscribe: { topic: name, ...target, compact: true } });
  const trace = [];
  const observed = {
    ...db,
    all(q, params) {
      const rows = db.all(q, params);
      if (/^SELECT n, json FROM entry WHERE/i.test(q)) trace.push(rows.length);
      return rows;
    },
  };
  const insert = db.raw.prepare("INSERT INTO entry(station,thread,n,json) VALUES (?,?,?,?)");
  db.exec("BEGIN");
  for (let n = 1; n <= 300; n++) {
    insert.run(
      station,
      target.thread,
      n,
      JSON.stringify({ ...target, n, kind: "message", authorKind: "person", author: email, ts: n + ".0", at: now + n, text: "Entry " + n }),
    );
  }
  db.run("INSERT INTO thread(station,id,listed,last,json) VALUES (?,?,1,300,?)", [
    station,
    target.thread,
    JSON.stringify({ id: target.thread, last: 300, read: 300, unread: 0 }),
  ]);
  db.exec("COMMIT");
  const session = "window-47";
  db.run("INSERT INTO chat(station,archived,id,session,thread,json,ord) VALUES (?,0,?,?,?,?,0)", [
    station,
    session,
    session,
    target.thread,
    JSON.stringify({ id: session, session, thread: target.thread }),
  ]);
  await rpc("budget.open", { workspace, station, email, sub: "s1" });
  await wire({ id: 72, call: "chat.window", params: { station, session, rows: 30 } });
  const bySession = await wire({ id: 71, subscribe: { topic: "chat", station, session } });
  assert.equal(bySession.value.messages.length, 30);
  await rpc("core.wire", { msg: { id: 71, unsubscribe: true } });
  const messageBytes = [];
  for (const rows of [30, null]) {
    if (rows) await wire({ id: 72, call: "chat.window", params: { ...target, rows } });
    trace.length = 0;
    const reply = (await pion.call(observed, "core.wire", { msg: log("chat") })).ok;
    messageBytes.push(Buffer.byteLength(JSON.stringify(reply.value.messages)));
    const wanted = rows ?? 50;
    assert.deepEqual(
      reply.value.messages.map((m) => m.seq),
      Array.from({ length: wanted }, (_, i) => 301 - wanted + i),
    );
    assert.deepEqual(trace, [wanted]);
    const extra = rows ? 20 : 50;
    trace.length = 0;
    const older = await pion.call(observed, "core.wire", {
      msg: { id: 73, call: "chat.older", params: { ...target, ...(rows ? { rows: extra } : {}) } },
    });
    assert.equal(older.ok.ok.more, true);
    const updated = (await pion.call(observed, "core.wire", { msg: { ...log("chat"), id: 74 } })).ok.value;
    assert.deepEqual(
      updated.messages.map((m) => m.seq),
      Array.from({ length: wanted + extra }, (_, i) => 301 - wanted - extra + i),
    );
    assert.deepEqual(trace.filter(Boolean), [extra]);
    await rpc("core.wire", { msg: { id: 74, unsubscribe: true } });
    await rpc("core.wire", { msg: { id: 71, unsubscribe: true } });
  }
  assert.ok(messageBytes[0] <= messageBytes[1] * 0.62, JSON.stringify(messageBytes));
});

test("cold chat and sub-chat pages batch moved links and read archived records only for a search", async () => {
  const parent = { station, thread: 4848 };
  const other = workspace + "/elm";
  const opened = Array.from({ length: 80 }, (_, i) => ({ session: "child-" + i, led: true }));
  const put = (st, archived, row) =>
    db.run("INSERT INTO chat(station,archived,id,session,thread,title,json,ord) VALUES (?,?,?,?,?,?,?,0)", [
      st,
      archived,
      row.id,
      row.session,
      row.thread,
      row.title,
      JSON.stringify(row),
    ]);
  db.exec("BEGIN");
  put(station, 0, { id: "parent", session: "parent", thread: parent.thread, title: "Leader", opened });
  const archivedBodies = new Set();
  for (const [i, { session }] of opened.entries()) {
    const row = {
      id: session,
      session,
      thread: 5000 + i,
      title: "Task " + i,
      last: { seq: 1, authorKind: "agent", author: session, text: i === 6 ? "locate this phrase" : "progress" },
      agents: [],
    };
    put(i === 0 ? other : station, Number(i >= 4), row);
    if (i >= 4) archivedBodies.add(JSON.stringify(row));
  }
  const move = (src, session, dest) => db.run("INSERT INTO moved(station,session,there_station) VALUES (?,?,?)", [src, session, dest]);
  move(station, "child-0", workspace + "/middle");
  move(workspace + "/middle", "child-0", other);
  move(station, "child-1", other);
  move(other, "child-1", station);
  put(station, 1, { id: "child-2", session: "duplicate", thread: 8999, title: "Older archived record" });
  db.exec("COMMIT");
  const measure = async (topic, id) => {
    await rpc("budget.open", { workspace, station, email, sub: "s1" });
    let archivedRead = 0,
      moveReads = 0,
      batches = 0,
      childQueries = 0;
    const observed = {
      ...db,
      all(query, args) {
        const rs = db.all(query, args);
        for (const r of rs) for (const v of r) if (archivedBodies.has(v)) archivedRead++;
        if (/\b(?:FROM|JOIN) moved\b/i.test(query)) moveReads++;
        if (/^WITH RECURSIVE opened_path/i.test(query)) batches++;
        if (/json_each\(\?1\) AS k CROSS JOIN chat/i.test(query)) childQueries++;
        return rs;
      },
    };
    const reply = await pion.call(observed, "core.wire", { msg: { id, subscribe: { ...parent, ...topic } } });
    return { value: reply.ok.value, archivedRead, moveReads, batches, childQueries };
  };
  for (let i = 0; i < 3; i++) {
    const read = await measure({ topic: "chat", compact: true }, 75);
    const items = read.value.opened;
    assert.equal(items.length, 80);
    assert.equal(read.archivedRead, 0);
    assert.equal(read.batches, 1);
    assert.ok(read.moveReads < 10, "move reads: " + read.moveReads);
    assert.equal(items.find((r) => r.session === "child-0").station, other);
    assert.equal(items.find((r) => r.session === "child-1").station, station);
    assert.ok(items.slice(4).every((r) => r.archived));
    for (const [i, { session }] of opened.entries()) assert.equal(items.find((r) => r.session === session).title, "Task " + i);
    assert.ok(read.childQueries >= 1 && read.childQueries <= 2);
  }
  const all = await measure({ topic: "chatSubchats", q: "" }, 76);
  assert.equal(all.value.items.length, 80);
  assert.equal(all.archivedRead, 0);
  const search = await measure({ topic: "chatSubchats", q: "locate" }, 77);
  assert.deepEqual(
    search.value.items.map((i) => [i.session, i.archived]),
    [["child-6", true]],
  );
  assert.ok(search.archivedRead > 0);
});

test("the first settings subscriptions answer before cache.usage on a device holding chat logs", async () => {
  const sub = "s1";
  const accounts = [
    {
      sub,
      email,
      name: "Lin",
      picture: "",
      access: "test-access",
      refresh: "test-refresh",
      access_expires: 2000000000,
      session: "test-session",
    },
  ];
  const drive = nodeSql(path.join(dir, "settings-drive.sqlite"));
  const account = nodeSql(path.join(dir, "settings-account.sqlite"));
  try {
    await pion.call(account, "l5real.initPionDb", {});
    account.run("INSERT INTO account_doc(name,json) VALUES ('me',?)", [
      JSON.stringify({
        user: { sub, email },
        workspaces: [{ id: workspace, name: "Example", role: "owner" }],
      }),
    ]);
    account.run("INSERT INTO workspace(id,json) VALUES (?,?)", [
      workspace,
      JSON.stringify({ id: workspace, name: "Example", members: [], stations: [{ id: "maple", name: "Maple" }] }),
    ]);
    account.exec("BEGIN");
    for (let id = 100; id < 140; id++) {
      account.run("INSERT INTO thread(station,id,listed,last,json) VALUES (?,?,1,10,?)", [
        station,
        id,
        JSON.stringify({ id, title: "Chat " + id, sessions: [{ session: "s" + id }] }),
      ]);
      for (let n = 1; n <= 10; n++) {
        account.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,?,?)", [
          station,
          id,
          n,
          JSON.stringify({ kind: "message", n, text: "x".repeat(200) }),
        ]);
      }
    }
    account.exec("COMMIT");
    const topics = [
      { topic: "workspace", workspace },
      { topic: "stations", scope: workspace },
      { topic: "connects", scope: workspace, mine: false },
      { topic: "vaults", workspace },
      { topic: "profiles", scope: workspace },
    ];
    const requests = [{ id: 20, call: "cache.usage", params: {} }, ...topics.map((subscribe, i) => ({ id: 21 + i, subscribe }))];
    const files = new Map([
      ["drive-kept", drive],
      ["account-s1", account],
    ]);
    const { frames } = await coldRuntime(dir, accounts, files, requests);
    const answered = new Map();
    for (const f of frames) {
      if (f.id >= 20 && f.id <= 25 && !answered.has(f.id) && ("value" in f || "ok" in f || "error" in f)) {
        assert.ok(!f.error, JSON.stringify(f));
        answered.set(f.id, f);
      }
    }
    assert.deepEqual([...answered.keys()].sort(), [20, 21, 22, 23, 24, 25]);
    assert.equal([...answered.keys()].at(-1), 20, JSON.stringify([...answered.keys()]));
    assert.ok(answered.get(20).ok.chats.length >= 40);
    const target = { station, thread: 100 };
    const changes = [
      { id: 31, subscribe: { topic: "chat", ...target } },
      { id: 32, call: "prefs.set", params: { workspace: "w2", offlineFiles: true } },
      { id: 33, call: "client.focus", params: { visible: true, focused: true, workspace } },
      { id: 34, subscribe: { topic: "chatJobs", station, session: "s100", summary: true, compact: true } },
      { id: 35, call: "chat.place", params: target },
      { id: 36, call: "client.focus", params: { chat: { ...target, session: "s100", end: true, seen: 10 } } },
      { id: 37, call: "prefs.set", params: { chatTabs: { [station + ":100"]: { tabs: ["jobs"], active: "jobs" } } } },
      "wake",
    ];
    const switched = await coldRuntime(dir, accounts, files, changes);
    const chatFrames = switched.frames.filter((f) => f.id === 31);
    assert.equal(chatFrames[0].value.messages.length, 10);
    const recordReads = (a, b) =>
      switched.reads.slice(switched.requestsAt[a], switched.requestsAt[b]).filter((q) => /^SELECT n, json FROM entry/i.test(q));
    assert.deepEqual(recordReads(1, 6), []);
    assert.deepEqual(recordReads(6, 7), []);
    const chatLookups = (step) => switched.reads.slice(switched.requestsAt[step], switched.requestsAt[step + 1])
      .filter(q => /FROM chat WHERE station = \? AND (?:archived = [01] AND )?thread = \?/i.test(q));
    assert.deepEqual(chatLookups(1), []);
    assert.ok(chatLookups(6).length > 0, "chatTabs evaluates the subscribed chat");
    assert.ok(chatFrames.length === 2 && JSON.stringify(chatFrames[1]).includes("jobs"), JSON.stringify(chatFrames.slice(1)));
  } finally {
    drive.close();
    account.close();
  }
});

test("the first unread or saved entry opens with a full page on either side at either requested size", async () => {
  const target = { station, thread: 478 };
  for (let n = 1; n <= 120; n++) {
    db.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,?,?)", [
      station,
      target.thread,
      n,
      JSON.stringify({ ...target, n, kind: "message", authorKind: "person", author: email, text: "entry " + n }),
    ]);
  }
  for (const [read, place, at, first, last] of [
    [100, 40, 101, 51, 120],
    [120, 40, 40, 1, 89],
    [120, 121, null, null, 120],
  ]) {
    const summary = { id: target.thread, last: 120, read, unread: 120 - read };
    db.run("INSERT OR REPLACE INTO thread(station,id,listed,last,read,unread,json) VALUES (?,?,1,120,?,?,?)", [
      station,
      target.thread,
      read,
      summary.unread,
      JSON.stringify(summary),
    ]);
    for (const rows of [30, null]) {
      await rpc("budget.open", { workspace, station, email, sub: "s1" });
      await wire({ id: 70, call: "chat.place", params: { ...target, seq: place, offset: 3.5 } });
      if (rows !== null) await wire({ id: 72, call: "chat.window", params: { ...target, rows } });
      const { value } = await wire({ id: 71, subscribe: { topic: "chat", ...target } });
      assert.deepEqual([value.at ?? null, value.atOffset ?? null], [at, at === 40 ? 3.5 : null]);
      const start = first ?? 121 - (rows ?? 50);
      assert.deepEqual(
        value.messages.map((m) => m.seq),
        Array.from({ length: last - start + 1 }, (_, i) => start + i),
      );
    }
  }
});

test("unread and saved anchors at the tail follow new entries past the opening page", async () => {
  for (const [thread, unread] of [[479, true], [480, false]]) {
    const target = { station, thread };
    const read = unread ? 389 : 400;
    db.run("INSERT INTO thread(station,id,listed,last,read,unread,json) VALUES (?,?,1,400,?,?,?)", [
      station, thread, read, 400 - read, JSON.stringify({ id: thread, last: 400, read, unread: 400 - read }),
    ]);
    await rpc("budget.open", { workspace, station, email, sub: "s1" });
    const append = (first, last) => rpc("budget.entries", {
      thread, last, entries: Array.from({ length: last - first + 1 }, (_, i) => ({
        thread, n: first + i, kind: "message", authorKind: "person", author: email, text: "Line " + (first + i),
      })),
    });
    await append(1, 400);
    await wire({ id: 1, call: "chat.place", params: { ...target, seq: unread ? 42 : 390, offset: 3.5 } });
    const check = async (id, first, last) => {
      const { value } = await wire({ id, subscribe: { topic: "chat", ...target } });
      assert.equal(value.at, 390);
      assert.equal(value.atOffset ?? null, unread ? null : 3.5);
      assert.equal(value.newer, false);
      assert.deepEqual(value.messages.map(m => m.seq), Array.from({ length: last - first + 1 }, (_, i) => first + i));
    };
    await check(2, 340, 400);
    await append(401, 445);
    await check(3, 340, 445);
    await wire({ id: 4, call: "chat.older", params: { ...target, rows: 5 } });
    await check(5, 335, 445);
    await append(446, 550);
    await check(6, 335, 550);
  }
});

test("an older page made entirely of edits keeps its boundary for the next page", async () => {
  const target = { station, thread: 481 };
  await rpc("budget.open", { workspace, station, email, sub: "s1" });
  await rpc("budget.entries", { ...target, last: 150, entries: Array.from({ length: 150 }, (_, i) => ({
    ...target, n: i + 1, kind: i >= 50 && i < 100 ? "edit" : "message", text: "Line " + (i + 1),
  })) });
  const sub = async (id) => (await wire({ id, subscribe: { topic: "chat", ...target } })).value;
  assert.equal((await sub(1)).messages[0].seq, 101);
  const older = async (id) => (await wire({ id, call: "chat.older", params: target })).ok.more;
  assert.equal(await older(2), true);
  assert.equal((await sub(3)).messages[0].seq, 101);
  assert.equal(await older(4), false);
  const visible = (await sub(5)).messages.map(m => m.seq);
  assert.deepEqual(visible, Array.from({ length: 100 }, (_, i) => i < 50 ? i + 1 : i + 51));
});

test("a cold chat reads its station part, its own profiles, and only replacement ids on another station", async () => {
  const id = 474;
  const ownProfile = { id: "profile-one", name: "Own account", runtime: "claude" };
  const large = "OVERVIEW-ONLY-" + "a".repeat(12000);
  const ignored = { id: "unrelated", name: large, runtime: "codex" };
  const key = "agent-474";
  const there = workspace + "/elsewhere";
  const doc = { id: "maple", profiles: [ownProfile, ignored], connects: [], ballast: large };
  const foreign = { copies: { formerly: ["retired"] }, profiles: [ignored], ballast: large };
  const save = (address, data) =>
    db.run("INSERT OR REPLACE INTO station(address,kind,json) VALUES (?,'overview',?)", [address, JSON.stringify(data)]);
  save(station, doc);
  save(there, foreign);
  const row = { id: key, thread: id, session: key, agents: [{ key, profile: ownProfile.id, runtime: "claude" }] };
  db.run("INSERT INTO chat(station,archived,id,session,thread,json,ord) VALUES (?,0,?,?,?,?,0)", [station, key, key, id, JSON.stringify(row)]);
  const link = "https://app.still.fail/o/" + workspace + "/retired/CHAT%2F22";
  db.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,1,?)", [station, id, JSON.stringify({ n: 1, kind: "message", text: link })]);
  db.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,2,?)", [station, id,
    JSON.stringify({ n: 2, kind: "message", authorKind: "ember", author: "station", ts: "t2",
      text: "⚠️ 账号认证失败：重新登录", profile: ownProfile.id }),
  ]);
  const read = async () => {
    const leaked = [],
      queries = [];
    const observed = {
      ...db,
      all(q, params) {
        const rows = db.all(q, params);
        for (const r of rows) if (r.some((v) => typeof v === "string" && v.includes(large))) leaked.push(q);
        queries.push(q);
        return rows;
      },
    };
    const ask = async (msg) => (await pion.call(observed, "core.wire", { msg })).ok;
    const { value } = await ask({ id: 83, subscribe: { topic: "chat", station, thread: id } });
    assert.equal(value.agents[0].profile.name, ownProfile.name);
    assert.equal(value.messages[0].text, link);
    assert.ok(value.messages[1].notice.words.includes(ownProfile.name), value.messages[1].notice.words);
    const dest = await ask({ id: 84, call: "link.parse", params: { url: link } });
    assert.equal(dest.ok?.station, "elsewhere", JSON.stringify(dest));
    assert.deepEqual(leaked, []);
    await rpc("core.wire", { msg: { id: 83, unsubscribe: true } });
    return { value, queries };
  };
  await rpc("budget.open", { workspace, station, email, sub: "s1", openAccount: true });
  const kept = await read();
  assert.equal(kept.queries.filter((q) => q.includes("FROM station_part_profiles") && q.includes("profiles ->")).length, 1);
  const older = () =>
    db.exec(`
    DROP TRIGGER station_part_put;
    DROP TRIGGER station_part_set;
    CREATE TRIGGER station_part_put AFTER INSERT ON station WHEN new.kind='overview'
      BEGIN INSERT OR REPLACE INTO station_part(address,part) VALUES(new.address,'{}'); END;
    CREATE TRIGGER station_part_set AFTER UPDATE OF json ON station WHEN new.kind='overview'
      BEGIN INSERT OR REPLACE INTO station_part(address,part) VALUES(new.address,'{}'); END;
    DELETE FROM station_part;
    INSERT INTO station_part(address,part) SELECT address,'{}' FROM station WHERE kind='overview';`);
  older();
  db.exec("ALTER TABLE station_part DROP COLUMN chat");
  await rpc("budget.open", { workspace, station, email, sub: "s1", openAccount: true });
  assert.equal(db.all("SELECT count(*) FROM station_part WHERE chat IS NULL")[0][0], 0);
  assert.deepEqual((await read()).value, kept.value);
  older();
  db.run("UPDATE station_part_profiles SET profiles=NULL WHERE address=?", [station]);
  assert.deepEqual((await read()).value, kept.value);
});

test("settings pages answer without whole overviews and keep their SQL counts at five times the logs", async () => {
  const account = nodeSql(path.join(dir, "settings-pages.sqlite"));
  try {
    await pion.call(account, "l5real.initPionDb", {});
    const large = "only in whole overview";
    const overview = {
      id: "maple",
      name: "Maple",
      online: true,
      ballast: large,
      software: { updatable: true, newer: true, channel: "beta", version: "1", latest: "2" },
      profiles: [{ id: "p", name: "Profile", runtime: "claude" }],
      connects: [{ id: "c", kind: "slack" }],
      automaticDecisions: { settings: {} },
      archiving: {},
    };
    account.run("INSERT INTO workspace(id,json) VALUES (?,?)", [
      workspace,
      JSON.stringify({ id: workspace, name: "Example", role: "owner", stations: [{ id: "maple", name: "Maple" }] }),
    ]);
    account.run("INSERT INTO station(address,kind,json) VALUES (?,'overview',?)", [station, JSON.stringify(overview)]);
    const groups = [
      ["workspace", "stations", "connects", "vaults", "profiles"],
      ["stations", "connects"],
      ["mine"],
      ["connect"],
      ["stations"],
      ["profiles"],
      ["vaults"],
      ["settings", "automaticDecisions"],
      ["settings", "archiving"],
      ["archive"],
      ["stationUpdates"],
      ["usage"],
    ];
    const topic = (k) =>
      k === "mine"
        ? { topic: "connects", mine: true, scope: workspace }
        : ["archiving", "automaticDecisions"].includes(k)
          ? { topic: "stationPart", station, scope: workspace, part: k }
          : k === "workspace" || k === "vaults"
            ? { topic: k, workspace }
            : k === "connect"
              ? { topic: k, id: "c", station, scope: workspace }
              : { topic: k, scope: workspace, ...(k === "usage" ? { days: 7 } : {}) };
    const start = () => pion.call(account, "budget.open", { workspace, station, email, sub: "s1", openAccount: true });
    const reads = async (group) => {
      await start();
      const full = [];
      let statements = 0;
      const observed = {
        ...account,
        all(q, args) {
          const rows = account.all(q, args);
          if (rows.some((r) => r.some((v) => typeof v === "string" && v.includes(large)))) full.push(q);
          assert.doesNotMatch(q, /\b(?:FROM|JOIN) part\b/i);
          return rows;
        },
      };
      for (const [i, k] of group.entries()) {
        const { ok: frame, count } = await pion.call(observed, "core.wire", { msg: { id: 90 + i, subscribe: topic(k) } });
        assert.ok(frame && "value" in frame, JSON.stringify([k, frame]));
        if (k === "stationUpdates") assert.equal(frame.value.offered, 1);
        statements += count.statements;
      }
      return { full, statements };
    };
    // As on an existing device, populate the station-fit and profile-row projections before restarting.
    await reads(groups[0]);
    const one = [],
      five = [];
    for (const [from, to, results] of [
      [0, 12, one],
      [12, 60, five],
    ]) {
      account.exec("BEGIN");
      for (let id = from; id < to; id++) {
        account.run("INSERT INTO thread(station,id,listed,last,json) VALUES (?,?,1,4,?)", [station, id, JSON.stringify({ id, last: 4 })]);
        for (let n = 1; n <= 4; n++)
          account.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,?,?)", [
            station,
            id,
            n,
            JSON.stringify({ n, kind: "message", text: "line" }),
          ]);
      }
      account.exec("COMMIT");
      for (const group of groups) results.push(await reads(group));
    }
    assert.deepEqual(
      five.map((r) => r.statements),
      one.map((r) => r.statements),
    );
    assert.deepEqual(
      one.flatMap((r, i) => r.full.map((q) => [groups[i], q])),
      [],
    );
    assert.ok(five.every((r) => r.full.length === 0));
  } finally {
    account.close();
  }
});

test("station updates keep dismissed releases on current and older projection schemas", async () => {
  const account = nodeSql(path.join(dir, "dismissed.sqlite"));
  try {
    await pion.call(account, "budget.open", { workspace, station, email, sub: "s1", openAccount: true });
    account.run("INSERT OR REPLACE INTO workspace(id,json) VALUES (?,?)", [
      workspace, JSON.stringify({ id: workspace, role: "owner", stations: [{ id: "maple" }] }),
    ]);
    const software = { updatable: true, newer: true, channel: "beta", version: "1", latest: "2" };
    const put = (fields) => account.run("INSERT OR REPLACE INTO station(address,kind,json) VALUES (?,'overview',?)", [
      station, JSON.stringify({ id: "maple", online: true, ...fields }),
    ]);
    let id = 1;
    const offered = async () => {
      const { ok } = await pion.call(account, "core.wire", { msg: { id: id++, subscribe: { topic: "stationUpdates", scope: workspace } } });
      return ok.value.offered;
    };
    for (const old of [false, true]) {
      if (old) account.exec("ALTER TABLE station_part RENAME COLUMN software TO old_software");
      put({ software });
      assert.equal(await offered(), 1);
      put({ software, dismissedUpdate: "beta:2" });
      assert.equal(await offered(), 0);
      put({ overview: { software, dismissedUpdate: "beta:2" } });
      assert.equal(await offered(), 0);
    }
  } finally {
    account.close();
  }
});

test("the cold chat screen writes after its four values and costs the same at five times the chats", async () => {
  const accounts = windowAccounts();
  const requests = [
    { id: 42, call: "chat.window", params: { station, thread: 7, rows: 30 } },
    { id: 43, subscribe: { topic: "chat", station, thread: 7 } },
    { id: 44, subscribe: { topic: "draft", station, chat: "k" } },
    { id: 45, subscribe: { topic: "stations", scope: workspace } },
    { id: 46, subscribe: { topic: "chatJobs", station, session: "k", summary: true, compact: true } },
    { id: 47, call: "prefs.get", params: {} },
  ];
  const work = [];
  for (const count of [8, 40]) {
    const drive = nodeSql(path.join(dir, "cold-drive-" + count + ".sqlite"));
    const account = nodeSql(path.join(dir, "cold-account-" + count + ".sqlite"));
    try {
      await pion.call(account, "l5real.initPionDb", {});
      account.run("INSERT INTO account_doc(name,json) VALUES ('me',?)", [
        JSON.stringify({ user: { sub: "s1", email }, workspaces: [{ id: workspace, name: "Example", role: "owner" }] }),
      ]);
      account.run("INSERT INTO workspace(id,json) VALUES (?,?)", [
        workspace,
        JSON.stringify({ id: workspace, name: "Example", stations: [{ id: "maple", name: "Maple" }] }),
      ]);
      account.exec("BEGIN");
      for (let id = 0; id < count; id++) {
        const row = { id: "k" + id, session: id === 7 ? "k" : "k" + id, title: "Chat " + id, thread: id };
        account.run("INSERT INTO chat(station,archived,id,session,thread,title,json,ord) VALUES (?,0,?,?,?,?,?,?)", [
          station,
          row.id,
          row.session,
          id,
          row.title,
          JSON.stringify(row),
          id,
        ]);
        account.run("INSERT INTO thread(station,id,listed,last,json) VALUES (?,?,1,6,?)", [
          station,
          id,
          JSON.stringify({ id, last: 6, sessions: [{ session: row.session }] }),
        ]);
        for (let n = 1; n <= 6; n++)
          account.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,?,?)", [
            station,
            id,
            n,
            JSON.stringify({ n, thread: id, kind: "message", authorKind: "agent", author: row.session, text: "**Line** " + n }),
          ]);
      }
      account.exec("COMMIT");
      const files = new Map([
        ["drive-kept", drive],
        ["account-s1", account],
      ]);
      const storage = fs.mkdtempSync(path.join(dir, "cold-storage-"));
      const samples = [];
      for (const warm of [false, true]) {
        const run = await coldRuntime(dir, accounts, files, requests, undefined, storage);
        for (let id = 43; id <= 46; id++)
          assert.ok(
            run.frames.some((f) => f.id === id && "value" in f),
            "missing " + id,
          );
        assert.equal(run.frames.find((f) => f.id === 43).value.messages.length, 6);
        assert.deepEqual(
          run.writes.slice(run.writesAt[0], run.writesAt[5]).map((w) => w.sql),
          [],
        );
        const reads = run.reads.slice(run.requestsAt[0], run.requestsAt[5]);
        if (warm) assert.ok(reads.filter((q) => /\bFROM md_kept\b/i.test(q)).length <= 1);
        assert.ok(account.all("SELECT count(*) FROM md_kept")[0][0] > 0);
        samples.push(reads.length);
      }
      work.push(samples);
    } finally {
      drive.close();
      account.close();
    }
  }
  assert.deepEqual(work[1], work[0]);
});

function windowAccounts() {
  return [
    {
      sub: "s1",
      email,
      name: "Lin",
      picture: "",
      access: "test-access",
      refresh: "test-refresh",
      access_expires: 2000000000,
      session: "test-session",
    },
  ];
}

test("a native wake flushes Markdown before older grows from the shown boundary and caps the opposite end", async () => {
  const account = nodeSql(path.join(dir, "window-wake.sqlite"));
  const drive = nodeSql(path.join(dir, "window-wake-drive.sqlite"));
  try {
    await pion.call(account, "l5real.initPionDb", {});
    account.run("INSERT INTO account_doc(name,json) VALUES ('me',?)", [
      JSON.stringify({ user: { sub: "s1", email }, workspaces: [{ id: workspace, role: "owner" }] }),
    ]);
    account.run("INSERT INTO workspace(id,json) VALUES (?,?)", [
      workspace, JSON.stringify({ id: workspace, stations: [{ id: "maple", name: "Maple" }] }),
    ]);
    const target = { station, thread: 7 };
    account.run("INSERT INTO thread(station,id,listed,last,json) VALUES (?,7,1,400,?)", [
      station, JSON.stringify({ id: 7, last: 400 }),
    ]);
    const insert = account.raw.prepare("INSERT INTO entry(station,thread,n,json) VALUES (?,7,?,?)");
    account.exec("BEGIN");
    for (let n = 1; n <= 400; n++) {
      const text = (n <= 370 ? "Long line\n".repeat(12) : "**Short** ") + n;
      insert.run(station, n, JSON.stringify({ n, kind: "message", authorKind: "agent", author: "bot", text, ts: String(n) }));
    }
    account.exec("COMMIT");
    const sub = (id) => ({ id, subscribe: { topic: "chat", ...target } });
    const call = (id, name, params = {}) => ({ id, call: "chat." + name, params: { ...target, ...params } });
    const run = await coldRuntime(dir, windowAccounts(), new Map([["drive-kept", drive], ["account-s1", account]]), [
      call(1, "window", { rows: 30 }), sub(2), "wake", call(3, "older", { rows: 20 }), sub(4),
      call(5, "older"), call(6, "older"), call(7, "older"), sub(8), call(9, "newer"), sub(10),
    ], undefined, fs.mkdtempSync(path.join(dir, "wake-storage-")));
    const wake = run.writes.slice(run.writesAt[2], run.writesAt[3]);
    for (const table of ["log_use", "md_kept"]) assert.ok(wake.some(w => w.sql.includes("INTO " + table)), table);
    for (const [id, first, last, newer] of [[2,371,400,false], [4,351,400,false], [8,201,350,true], [10,251,400,false]]) {
      const value = run.frames.find(f => f.id === id && "value" in f)?.value;
      assert.ok(value, "missing chat " + id);
      assert.deepEqual(value.messages.map(m => m.seq), Array.from({length: last - first + 1}, (_, i) => first + i));
      assert.equal(value.newer, newer);
    }
    const bodyReads = run.reads.slice(run.requestsAt[3], run.requestsAt[5]).filter(q => /^SELECT n, json FROM entry WHERE/i.test(q));
    assert.equal(bodyReads.length, 1, bodyReads.join("\n"));
  } finally {
    account.close();
    drive.close();
  }
});

function sequences(first, last) {
  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}

function assertChatWindow(value, first, last, newer) {
  assert.deepEqual(value.messages.map(m => m.seq), sequences(first, last));
  assert.equal(value.newer, newer);
}

test("an offline native chat jumps to its locally complete latest page", async () => {
  const target = { station, thread: 483 };
  const drive = nodeSql(path.join(dir, "offline-latest-drive.sqlite"));
  try {
    await rpc("budget.open", { workspace, station, email, sub: "s1" });
    const ns = [...sequences(260, 319), ...sequences(351, 400)];
    const entries = ns.map(n => ({ ...target, n, kind: "message", text: "Line " + n }));
    assert.equal(await rpc("budget.entries", { ...target, last: 400, entries }), ns.length);
    const sub = id => ({ id, subscribe: { topic: "chat", ...target } });
    const files = new Map([["drive-kept", drive], ["account-s1", db]]);
    const { frames } = await coldRuntime(dir, windowAccounts(), files, [
      { id: 1, call: "chat.place", params: { ...target, seq: 310, offset: 2 } }, sub(2),
      { id: 3, call: "chat.latest", params: target }, sub(4),
    ], undefined, fs.mkdtempSync(path.join(dir, "offline-latest-")));
    const opening = frames.find(f => f.id === 2 && f.value).value;
    assert.equal(opening.at, 310);
    assertChatWindow(opening, 260, 319, true);
    const reply = frames.find(f => f.id === 3);
    assert.equal(reply?.ok, null, JSON.stringify(reply));
    assertChatWindow(frames.find(f => f.id === 4 && f.value).value, 351, 400, false);
  } finally {
    drive.close();
  }
});

test("a cold list rebuilds its rows when an older writer removed the table or its triggers", async () => {
  const sql = nodeSql(path.join(dir, "list-rows.sqlite"));
  const open = () => pion.call(sql, "l5real.initPionDb", {});
  const listed = async () => (await pion.call(sql, "l5real.kept", { topic: "chats", lang: "en" })).ok;
  const titles = list => list.days.flatMap(day => day.items.map(it => it.title));
  try {
    await open();
    sql.run("INSERT INTO chat(station,id,archived,ord,last_active,mine,made,title,json) VALUES ('ws/st','7',0,1,5,1,3,'Original',?)",
      [JSON.stringify({ id: "7", thread: 7, title: "Original" })]);
    assert.deepEqual(titles(await listed()), ["Original"]);
    for (const missingTable of [true, false]) {
      sql.exec("DROP TRIGGER chat_row_put; DROP TRIGGER chat_row_set; DROP TRIGGER chat_row_drop");
      if (missingTable) sql.exec("DROP TABLE chat_row");
      const expected = missingTable ? "After missing table" : "After missing triggers";
      sql.run("UPDATE chat SET json=json_set(json,'$.title',?),title=?,made=-made", [expected, expected]);
      if (!missingTable) assert.match(sql.all("SELECT sent FROM chat_row")[0][0], /After missing table/);
      await open();
      assert.deepEqual(sql.all("SELECT id FROM chat_row"), []);
      const rebuilt = await listed();
      assert.deepEqual(titles(rebuilt), [expected]);
      assert.deepEqual(sql.all("SELECT id FROM chat_row"), [["7"]]);
      assert.equal((await open()).count.writes, 0);
      assert.deepEqual(await listed(), rebuilt);
    }
  } finally { sql.close(); }
});

test("opening after legacy writes derives only their rows and keeps the next open read-only", async () => {
  const sql = nodeSql(path.join(dir, "old-writer.sqlite"));
  const open = () => pion.call(sql, "l5real.initPionDb", {});
  const unmade = "made IS NULL OR made NOT IN (3, -3)";
  try {
    await open();
    const put = (id, archived, made, record) => sql.run(
      "INSERT INTO chat(station,id,archived,ord,last_active,mine,made,json) VALUES('ws/st',?,?,1,5,1,?,?)",
      [id, archived, made, JSON.stringify(record)]);
    put("unaffected", 0, -3, { title: "Current" });
    sql.run("UPDATE chat SET title='Current',hidden=0,archived_mark=0,watched=0 WHERE id='unaffected'");
    put("new", 0, null, { title: "New", tags: ["current"], agents: [{ key: "agent", process: "running", watch: { names: ["CI"] } }] });
    put("hidden", 0, 1, { title: "Hidden", hidden: true });
    put("archived", 1, null, { title: "Old", archived: { at: 9, by: "manual" } });
    assert.equal(sql.all("SELECT count(*) FROM chat WHERE " + unmade)[0][0], 3);
    const repaired = [];
    const observed = { ...sql, all(q, params) {
      const rows = sql.all(q, params);
      if (/SELECT rowid, json_extract\(json, '\$\.agents'\)/.test(q)) repaired.push(...rows);
      return rows;
    } };
    await pion.call(observed, "l5real.initPionDb", {});
    assert.equal(repaired.length, 3);
    assert.deepEqual(sql.all("SELECT id,made,title,hidden,archived_mark,state,watched FROM chat ORDER BY id"), [
      ["archived",3,"Old",0,1,null,0], ["hidden",3,"Hidden",1,0,null,0],
      ["new",3,"New",0,0,"run",1], ["unaffected",-3,"Current",0,0,null,0],
    ]);
    assert.deepEqual(sql.all("SELECT session,id FROM chat_agent"), [["agent","new"]]);
    assert.deepEqual(sql.all("SELECT tag,state,watched FROM chat_tag"), [["current","run",1]]);
    assert.match(sql.all("EXPLAIN QUERY PLAN SELECT 1 FROM chat WHERE " + unmade + " LIMIT 1")[0][3], /COVERING INDEX chat_unmade/);
    const next = await open();
    assert.equal(next.count.writes, 0);
    assert.equal(next.count.transactions, 0);
  } finally { sql.close(); }
});

test("ten arriving messages read only their entries at 1000 or 2000 held and 50 or 150 shown", async () => {
  async function arriving(total, back, th) {
    const target = { station, thread: th };
    const entry = n => ({ ...target, n, kind: "message", authorKind: n % 2 ? "person" : "agent",
      author: n % 2 ? email : agent, text: n % 2 ? "Next " + n : "## Step " + n + "\n\n- one\n- two", ts: String(n), at: n });
    const account = nodeSql(path.join(dir, "arrive-"+th+".sqlite"));
    const drive = nodeSql(path.join(dir, "arrive-drive-"+th+".sqlite"));
    try {
      await pion.call(account, "l5real.initPionDb", {});
      account.run("INSERT INTO account_doc(name,json) VALUES ('me',?)", [JSON.stringify({ user: { sub: "s1", email }, workspaces: [{ id: workspace, role: "owner" }] })]);
      account.run("INSERT INTO workspace(id,json) VALUES (?,?)", [workspace, JSON.stringify({ id: workspace, stations: [{ id: "maple", name: "Maple" }] })]);
      account.run("INSERT INTO thread(station,id,listed,last,json) VALUES (?,?,1,?,?)", [station, th, total, JSON.stringify({ id: th, surface: "chat", last: total, read: total })]);
      const insert = account.raw.prepare("INSERT INTO entry(station,thread,n,json) VALUES (?,?,?,?)");
      account.exec("BEGIN");
      for (let n = 1; n <= total; n++) insert.run(station, th, n, JSON.stringify(entry(n)));
      account.exec("COMMIT");
      const requests = [
        { id: 200, call: "station.connect", params: { workspace, station } },
        { stationEvent: { station } },
        { id: 201, subscribe: { topic: "chat", ...target, compact: true }, keyed: true },
      ];
      for (let i = 0; i < back; i++) requests.push({ id: 220 + i, call: "chat.older", params: target }, "wake");
      const start = requests.length;
      for (let k = 1; k <= 10; k++) requests.push({ stationEvent: { station, id: th, entries: [entry(total + k)] } });
      requests.push("wake");
      const run = await coldRuntime(dir, windowAccounts(), new Map([["account-s1", account], ["drive-kept", drive]]), requests, undefined, fs.mkdtempSync(path.join(dir, "arrive-")));
      const reads = run.reads.slice(run.requestsAt[start], run.requestsAt[start + 10]);
      const writes = run.writes.slice(run.writesAt[start], run.writesAt[start + 10]);
      let view;
      let received = 0, bytes = 0;
      for (const { frame, index, size } of run.wire) {
        if (frame.id !== 201) continue;
        if (!view) {
          view = frame.value;
          assert.equal(view?.messages.length, 50);
          continue;
        }
        assert.ok(frame.delta, "the keyed subscription receives a delta");
        const previous = view;
        view = await rpc("collections.applyKeyed", { value: previous, ops: frame.delta });
        if (index < start) continue;
        assert.equal(index, start + received);
        assert.equal(previous.messages.length, 50 + back * 50 + received);
        assert.equal(view.messages.at(-1).seq, total + ++received);
        bytes += size;
      }
      assert.equal(received, 10);
      return { reads: reads.filter(q => /^SELECT n, json FROM entry WHERE/i.test(q)).length,
        rowsRead: run.rowsAt[start+10] - run.rowsAt[start], statements: reads.length+writes.length,
        made: run.messagesMade.reduce((sum,n) => sum+n,0), bytes };
    } finally { account.close(); drive.close(); }
  }
  const small = await arriving(1000, 0, 6501);
  const large = await arriving(2000, 0, 6502);
  const expanded = await arriving(1000, 2, 6503);
  if (process.env.CORE_PERF_PRINT) console.log({ small, large, expanded });
  assert.deepEqual(large, small);
  assert.deepEqual(expanded, small);
  assert.deepEqual([small.reads, small.rowsRead, small.made], [10, 10, 10]);
});

test("twenty live chat draws reuse file presence and linked and opened chats, including misses", async () => {
  const th = 7200, key = "draw-agent", topic = { topic: "chat", station, thread: th };
  const restart = () => rpc("budget.open", { workspace, station, email, sub: "s1", openAccount: true });
  await restart();
  const session = turns => rpc("budget.session", { key, value: { session: { key, workspace: "/w", turns, lastActiveAt: now + turns }, threads: [], turns: [] } });
  const file = i => "draw-" + i + ".png";
  const preview = (i, kind) => rpc("budget.keepFile", { session: key, name: file(i), kind });
  const listed = (id, thread, extra) => ({ id, thread, session: id, title: id, agents: [], ...extra });
  const actor = (key, process) => ({ key, process, runtime: "claude", connect: "c1", profile: "p1", model: "opus", effort: null, pending: 0, lastTurn: null });
  const children = Array.from({ length: 10 }, (_, i) => listed("opened-draw-" + i, th + 20 + i, { agents: [actor("o" + i, i % 2 ? "cold" : "running")] }));
  const links = Array.from({ length: 10 }, (_, i) => listed("linked-draw-" + i, th + 1 + i, { title: "Linked " + i, ...(i === 9 && { archived: { at: now } }) }));
  const parent = listed(key, th, { agents: [{ key }], opened: children.map(c => ({ session: c.id })) });
  const summary = { id: th, last: 31, sessions: [{ session: key }], title: "Draw" };
  db.run("INSERT INTO thread(station,id,listed,last,json) VALUES (?,?,1,31,?)", [station, th, JSON.stringify(summary)]);
  const put = db.raw.prepare("INSERT INTO chat(station,archived,archived_mark,id,session,thread,title,json,ord) VALUES (?,?,?,?,?,?,?,?,0)");
  for (const row of [parent, ...links, ...children]) {
    const arch = Number(row === links[9]);
    put.run(station, arch, arch, row.id, row.session, row.thread, row.title, JSON.stringify(row));
  }
  const entries = Array.from({ length: 31 }, (_, i) => ({
    thread: th, n: i + 1, kind: "message", ts: (i + 1) + ".0", at: now + i, authorKind: "agent", author: key,
    text: i >= 20 && i < 30 ? "See https://app.still.fail/chats/" + links[i - 20].id : "Update",
    ...(i < 20 ? { attachments: [{ name: file(i), path: (i === 0 ? "C:\\w\\" : "/w/") + file(i), size: 10 }] } : {}),
  }));
  for (const entry of entries) db.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,?,?)", [station, th, entry.n, JSON.stringify(entry)]);
  for (let i = 0; i < 19; i++) await preview(i, "thumb");
  await session(0);
  const counts = { kept: 0, linked: 0, opened: 0, formerly: 0 };
  const observed = { ...db, all(query, args) {
    if (/\bfile_kept\b/.test(query)) counts.kept++;
    if (/\bp\.formerly\b/.test(query)) counts.formerly++;
    if (/\b(?:JOIN|FROM) chat\b/i.test(query)) {
      if (args.some(a => typeof a === "string" && a.includes("linked-draw-"))) counts.linked++;
      if (args.some(a => typeof a === "string" && a.includes("opened-draw-"))) counts.opened++;
    }
    return db.all(query, args);
  } };
  const read = async id => (await pion.call(observed, "core.wire", { msg: { id, subscribe: topic } })).ok.value;
  const first = await read(701);
  const shown = value => value.messages.map(m => [m.seq, (m.attachments ?? []).map(f => [f.owner, !!f.held]), (m.chats ?? []).map(c => [c.title, c.thread, !!c.archived])]);
  const original = shown(first);
  assert.deepEqual(original.slice(0, 20).map(x => x[1]), entries.slice(0, 20).map((_, i) => [[key, i < 19]]));
  assert.deepEqual(original.slice(20, 30).map(x => x[2]), links.map((r, i) => [[r.title, r.thread, i === 9]]));
  assert.deepEqual(first.opened.map(o => o.session).sort(), children.map(c => c.id).sort());
  assert.equal(counts.linked, 1);
  assert.ok(counts.opened > 0 && counts.kept > 0 && counts.formerly > 0, JSON.stringify(counts));
  Object.assign(counts, { kept: 0, linked: 0, opened: 0, formerly: 0 });
  for (let i = 1; i <= 20; i++) {
    assert.equal(await session(i), true);
    const view = await read(701 + i);
    assert.deepEqual(shown(view), original);
    assert.deepEqual(view.opened, first.opened);
  }
  assert.deepEqual(counts, { kept: 0, linked: 0, opened: 0, formerly: 0 });
  await preview(19, "poster");
  await rpc("budget.snapshot", { chats: [{ ...links[0], title: "Renamed" }, { ...children[1], agents: [actor("o1", "running")] }] });
  const changed = await read(722);
  assert.deepEqual(shown(changed)[19][1], [[key, true]]);
  assert.deepEqual(shown(changed)[20][2], [["Renamed", links[0].thread, false]]);
  assert.equal(changed.opened.find(o => o.session === children[1].id)?.mark, "run");
  await restart();
  const cold = await read(723);
  assert.deepEqual(shown(cold), shown(changed));
  assert.deepEqual(cold.opened, changed.opened);
});

async function listFixture(label, places, per, shown) {
  const sql = nodeSql(path.join(dir, label + ".sqlite"));
  const call = (op, args) => pion.call(sql, op, args);
  await call("budget.open", { workspace, station, sub: "s1", email, openAccount: true });
  sql.run("INSERT INTO workspace(id,json) VALUES (?,?)", [workspace, JSON.stringify({ id: workspace, role: "owner", stations: places.map(id => ({ id, name: id })) })]);
  const row = (i, place = places[0]) => {
    const id = place + "-" + i;
    return { id, thread: i + 1, session: id, title: "Chat " + i, mine: false, unread: false,
      agents: [{ key: id, runtime: "claude", process: "cold", pending: 0 }], lastActiveAt: now - (i * places.length + places.indexOf(place)) * 60000 };
  };
  const put = sql.raw.prepare("INSERT INTO chat(station,archived,id,ord,thread,session,title,last_active,json) VALUES (?,0,?,?,?,?,?,?,?)");
  sql.exec("BEGIN");
  for (const place of places) for (let i = 0; i < per; i++) {
    const r = row(i, place);
    put.run(workspace + "/" + place, r.id, i, r.thread, r.session, r.title, r.lastActiveAt, JSON.stringify(r));
  }
  sql.exec("COMMIT");
  await call("core.wire", { msg: { id: 1, call: "chats.window", params: { scope: workspace, rows: shown } } });
  return { sql, row, call };
}

const listTopic = { topic: "chats", scope: workspace };
const listItems = value => value.days.flatMap(day => day.items);

test("a cold SQLite chat keeps future runtime data and shows the application update notice", async () => {
  const { sql, row, call } = await listFixture("cold-unknown-runtime", ["maple"], 1, 10);
  try {
    sql.run("UPDATE workspace SET json=json_set(json, '$.stations[0].online', json('true')) WHERE id=?", [workspace]);
    const chat = row(0);
    const agents = [...chat.agents, { key: "future-agent", runtime: "nova", process: "cold" }];
    sql.run("UPDATE chat SET json=? WHERE station=? AND id=?", [JSON.stringify({ ...chat, agents }), station, chat.id]);
    await call("budget.open", { workspace, station, sub: "s1", email, openAccount: true });
    const frame = (await call("core.wire", { msg: { id: 926, subscribe: listTopic } })).ok;
    assert.ok(frame.value, JSON.stringify(frame));
    assert.deepEqual(listItems(frame.value).map(item => item.agents.map(a => a.runtime)), [["claude"]]);
    assert.equal(frame.value.trouble.state, "incompatible");
    assert.match(frame.value.trouble.text, /nova/);
    const detail = (await call("core.wire", { msg: { id: 927, subscribe: { topic: "chat", station, thread: chat.thread } } })).ok;
    assert.ok(detail.value);
    assert.deepEqual(detail.value.agents.map(a => a.session.runtime), ["claude"]);
    assert.deepEqual(JSON.parse(sql.all("SELECT json FROM chat WHERE station=? AND id=?", [station, chat.id])[0][0]).agents, agents);
  } finally { sql.close(); }
});

test("one chat changes only its own row text, indexed window and station counts", async () => {
  const { sql, row, call } = await listFixture("changed-list", ["maple","b","c","d","e","f"], 60, 30);
  try {
    const first = (await call("budget.listTick", { topic: listTopic, now, first: true })).ok.value;
    const ids = value => listItems(value).map(item => item.id);
    assert.equal(ids(first).length, 30);
    const change = async (r) => {
      const texts = [], windows = [], counts = [];
      const observed = { ...sql, all(q, args) {
        const found = sql.all(q, args);
        if (/^SELECT c.station, c.archived, c.id, c.pinned_at/.test(q)) windows.push(q);
        if (/^SELECT count\(\*\),sum\(c.state/.test(q)) counts.push(JSON.parse(args[0]));
        if (/\bchat(?:_row)?\b/.test(q)) for (const x of found.flat()) {
          if (typeof x === "string" && x.length > 120) texts.push([q, x]);
        }
        return found;
      } };
      await pion.call(observed, "budget.snapshot", { chats: [r] });
      const result = (await pion.call(observed, "budget.listTick", { topic: listTopic, now })).ok;
      assert.equal(result.keys, 1);
      return { ...result, texts, counts, windows };
    };
    const visible = { ...row(1), title: "A new title" };
    const far = { ...row(59), title: "Changed off screen" };
    for (const [r, made] of [[visible,1],[far,0]]) {
      const out = await change(r);
      assert.deepEqual(ids(out.value), ids(first));
      if (made) assert.equal(listItems(out.value).find(item => item.id === r.id).title, r.title);
      assert.equal(out.made, made);
      assert.deepEqual(out.texts.map(([, raw]) => JSON.parse(raw).id), [r.id]);
      assert.match(out.texts[0][0], /FROM chat c LEFT JOIN chat_row r .* WHERE c\.station=\? AND c\.archived=\? AND c\.id=\?$/);
      assert.equal(out.windows.length, 0);
    }
    const running = { ...far, agents: [{ ...far.agents[0], process: "running" }] };
    const busy = await change(running);
    assert.deepEqual(busy.counts, [[station]]);
    assert.equal(busy.windows.length, 0);
    assert.deepEqual(ids(busy.value), ids(first));
    const firstRow = row(0);
    const top = await change({ ...firstRow, lastActiveAt: now + 1000 });
    assert.ok(top.windows.length > 0);
    assert.deepEqual(ids(top.value), ids(first));
    const promoted = await change({ ...running, lastActiveAt: now + 2000 });
    assert.ok(promoted.windows.length > 0);
    assert.deepEqual(ids(promoted.value), [far.id, ...ids(first).slice(0,-1)]);
  } finally { sql.close(); }
});

test("ten live entries and shared rows move the same chats to the top at 300 and 600", async () => {
  async function measure(total) {
    const { sql, row, call } = await listFixture("promoted-" + total, ["maple"], total, 50);
    try {
      const warm = (await call("budget.listTick", { topic: listTopic, now, first: true })).ok.value;
      assert.equal(listItems(warm).length, 50);
      let statements = 0, made = 0, value;
      for (let k = 1; k <= 10; k++) {
        const th = 100 + 7*k, r = row(th - 1), at = now + k*1000;
        const entry = { thread: th, n: 2, kind: "message", authorKind: "agent", author: r.id, text: "Arrived", at };
        const added = await call("budget.entries", { thread: th, last: 2, entries: [entry] });
        const shared = await call("budget.shared", { ...r, lastActiveAt: at, last: { seq: 2, authorKind: "agent", text: "Arrived", createdAt: at } });
        const tick = await call("budget.listTick", { topic: listTopic, now });
        assert.equal(tick.ok.keys, 1);
        value = tick.ok.value;
        made += tick.ok.made;
        statements += added.count.statements + shared.count.statements + tick.count.statements;
      }
      assert.deepEqual(listItems(value).slice(0,3).map(r => r.thread), [170,163,156]);
      return { statements, made };
    } finally { sql.close(); }
  }
  const small = await measure(300), large = await measure(600);
  if (process.env.CORE_PERF_PRINT) console.log({ small, large });
  assert.deepEqual(small, large);
  assert.equal(small.made, 10);
});

test("one more archived chat counts only its station while the archive shows ten", async () => {
  const places = ["maple","b","c","d","e","f"];
  const { sql, row, call } = await listFixture("archive-counts", places, 4, 30);
  try {
    const archived = (i, place) => ({ ...row(100+i,place), archived: { at: now-i*60000, by: "manual" } });
    const insert = sql.raw.prepare("INSERT INTO chat(station,archived,id,ord,thread,session,title,archived_mark,archived_at,json) VALUES (?,1,?,?,?,?,?,1,?,?)");
    for (const place of places) for (let i = 0; i < 5; i++) {
      const r = archived(i,place);
      insert.run(workspace+"/"+place,r.id,i,r.thread,r.session,r.title,r.archived.at,JSON.stringify(r));
    }
    const subscribe = { topic: "archive", scope: workspace, limit: 10 };
    const read = async (host,id) => (await pion.call(host, "core.wire", { msg: { id, subscribe } })).ok.value;
    assert.equal((await read(sql, 10)).total, 30);
    await call("budget.snapshot", { chats: [archived(5,"maple")] });
    const counted = [];
    const observed = { ...sql, all(q,args) {
      if (/^SELECT count\(\*\) FROM chat WHERE .*archived = 1/.test(q)) counted.push(args);
      return sql.all(q,args);
    } };
    assert.equal((await read(observed,11)).total, 31);
    assert.deepEqual(counted, [[station]]);
  } finally { sql.close(); }
});

test("archive reads a newer read-only account without chat_station_archive", async () => {
  const label = "archive-forward";
  const { sql } = await listFixture(label, ["maple"], 0, 10);
  try {
    sql.run("INSERT INTO chat(station, archived, id, ord, archived_mark, archived_at, json) VALUES (?, 1, 'kept', 1, 1, ?, '{}')", [station, now]);
    sql.exec("DROP INDEX chat_station_archive; PRAGMA user_version = 1000");
  } finally { sql.close(); }

  const future = nodeSql(path.join(dir, label + ".sqlite"));
  try {
    future.exec("PRAGMA query_only = ON");
    assert.deepEqual(future.all("SELECT name FROM sqlite_master WHERE name IN ('chat_archive', 'chat_archived_at', 'chat_station_archive') ORDER BY name"),
      [["chat_archive"], ["chat_archived_at"]]);
    const opened = await pion.call(future, "budget.open", { workspace, station, sub: "s1", email, openAccount: true });
    assert.equal(opened.count.writes, 0);
    const frame = await pion.call(future, "core.wire", { msg: { id: 30, subscribe: { topic: "archive", scope: workspace, limit: 10 } } });
    assert.equal(frame.count.writes, 0);
    assert.equal(frame.ok.value?.total, 1, JSON.stringify(frame.ok));
    assert.deepEqual(listItems(frame.ok.value).map(r => r.id), ["kept"]);
  } finally { future.close(); }
});

function assertArchiveSeek(sql, query, args) {
  const plan = sql.all("EXPLAIN QUERY PLAN " + query, args).map(r => r[3]).join("\n");
  assert.match(plan, /\bchat_station_archive\b.*\(station=\?/);
  assert.doesNotMatch(plan, /TEMP B-TREE/i);
}

test("an archive window walks chat_station_archive for ten of 1000 and 2000 equally dated chats", async () => {
  for (const size of [1000, 2000]) {
    const { sql } = await listFixture("archive-tie-" + size, ["maple"], 0, 10);
    try {
      const put = sql.raw.prepare("INSERT INTO chat(station,archived,id,ord,thread,session,title,archived_mark,archived_at,json) VALUES (?,1,?,?,?,?,?,1,?,'{}')");
      sql.exec("BEGIN");
      for (let i = size; i > 0; i--) put.run(station, "k"+i, i, i, "k"+i, "Chat "+i, now);
      sql.exec("COMMIT");
      const windows = [];
      const host = { ...sql, all(q, args) {
        const rows = sql.all(q, args);
        if (/^SELECT id, thread, archived_at/.test(q)) {
          assertArchiveSeek(sql, q, args);
          sql.exec("ANALYZE");
          assertArchiveSeek(sql, q, args);
          windows.push(rows.map(r => r[1]));
        }
        return rows;
      } };
      const { ok } = await pion.call(host, "core.wire", { msg: { id: 30, subscribe: { topic: "archive", scope: workspace, limit: 10 } } });
      assert.equal(ok.value?.total, size, JSON.stringify(ok).slice(0,650));
      assert.deepEqual(windows, [Array.from({ length: 10 }, (_,i) => i+1)]);
    } finally { sql.close(); }
  }
});

test("ten archived chats take the same SQLite work with 1000 or 2000 newer chats on another station", async () => {
  const steps = [];
  const expected = Array.from({ length: 10 }, (_, i) => "k" + (i + 1));
  for (const otherCount of [1000, 2000]) {
    const label = "archive-other-" + otherCount;
    const { sql } = await listFixture(label, ["maple"], 0, 10);
    try {
      const put = sql.raw.prepare("INSERT INTO chat(station, archived, id, ord, archived_mark, archived_at, json) VALUES (?, 1, ?, ?, 1, ?, '{}')");
      sql.exec("BEGIN");
      for (let i = 10; i > 0; i--) put.run(station, "k" + i, i, now);
      for (let i = 0; i < otherCount; i++) put.run("ws/other", "k" + i, i, now + i + 1);
      sql.exec("COMMIT");

      const windows = [];
      const host = { ...sql, all(q, args) {
        if (/^SELECT id, thread, archived_at/.test(q)) windows.push([q, args]);
        return sql.all(q, args);
      } };
      const { ok } = await pion.call(host, "core.wire", { msg: { id: 30, subscribe: { topic: "archive", scope: workspace, limit: 10 } } });
      assert.equal(ok.value?.total, 10);
      assert.deepEqual(listItems(ok.value).map(r => r.id), expected);
      assert.equal(windows.length, 1);
      // node:sqlite does not expose VM steps. Replay the exact window on the same file.
      const count = execFileSync("python3", ["-c", `
import json, sqlite3, sys
db = sqlite3.connect(sys.argv[1])
query, args = json.load(sys.stdin)
db.execute("SELECT count(*) FROM sqlite_master").fetchone()
steps = 0
def tick():
    global steps
    steps += 1
    return 0
db.set_progress_handler(tick, 1)
db.execute(query, args).fetchall()
print(steps)
`, path.join(dir, label + ".sqlite")], { input: JSON.stringify(windows[0]), encoding: "utf8" });
      steps.push(Number(count));
      assertArchiveSeek(sql, ...windows[0]);
      sql.exec("ANALYZE");
      assertArchiveSeek(sql, ...windows[0]);
    } finally { sql.close(); }
  }
  if (process.env.CORE_PERF_PRINT) console.log({ archiveWindowSteps: steps });
  assert.ok(steps[0] > 0);
  assert.equal(steps[1], steps[0]);
});

test("a resumed stream catching up forty threads leaves six stations' list rows alone", async () => {
  const { sql, call } = await listFixture("catching-list", ["maple","b","c","d","e","f"], 60, 30);
  try {
    const put = sql.raw.prepare("INSERT INTO thread(station,id,listed,last,unread,json) VALUES (?,?,1,1,1,?)");
    for (let i = 1; i <= 40; i++) put.run(station,i,JSON.stringify({ id:i, last:1, unread:1 }));
    const first = (await call("core.wire", { msg: { id: 41, subscribe: listTopic, keyed: true } })).ok.value;
    assert.equal(listItems(first).length, 30);
    assert.ok(first.more > 0);
    const mine = (await call("core.wire", { msg: { id: 42, subscribe: { ...listTopic, mine: true }, keyed: true } })).ok.value;
    assert.equal(listItems(mine).length, 0);
    const reads = [];
    const observed = { ...sql, all(q,args) {
      if (/\b(?:FROM|JOIN) chat(?:_row|_tag)?\b/i.test(q)) reads.push(q);
      return sql.all(q,args);
    } };
    const take = (frames, id = 41) => frames.filter(f => f.id === id).flatMap(f => {
      assert.ok(f.delta, JSON.stringify(f).slice(0,200));
      assert.ok(f.delta.every(op => op.path[0] === "syncing"));
      return f.delta.filter(op => op.path[0] === "syncing").map(op => op.set ?? null);
    });
    const started = await call("budget.catch", { start:true });
    assert.match(take(started.ok.frames).at(-1) ?? "", /40/);
    for (let i = 1; i < 40; i+=2) {
      const { ok } = await pion.call(observed,"budget.catch",{ from:i });
      const said = take(ok.frames);
      assert.equal(said.length,2);
      assert.deepEqual(take(ok.frames, 42), said);
      if (i < 39) assert.match(said.at(-1),new RegExp(String(39-i)));
      else assert.equal(said.at(-1),null);
      assert.equal(ok.made,0);
    }
    assert.equal(reads.length, 0, reads[0]);
  } finally { sql.close(); }
});

test("opening the chat persists only acknowledgments from the viewer across a restart", async () => {
  const sql = nodeSql(path.join(dir, "settle-outbox.sqlite"));
  const th = 41;
  const open = () => pion.call(sql, "budget.open", { workspace, station, sub: "s1", email, openAccount: true });
  const show = async id => (await pion.call(sql, "core.wire", { msg: { id, subscribe: { topic: "chat", station, thread: th } } })).ok.value;
  try {
    await open();
    sql.run("INSERT INTO thread(station,id,listed,last,json) VALUES (?,?,1,3,?)", [station, th, JSON.stringify({ id: th, last: 3 })]);
    for (const [n, author, text] of [[1, "other@example.com", "identical"], [2, "other@example.com", "theirs"], [3, email, "identical"]]) {
      const entry = { thread: th, n, kind: "message", authorKind: "person", author, text, ts: String(n), at: n, ...(n === 3 && { clientKey: "mine" }) };
      sql.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,?,?)", [station, th, n, JSON.stringify(entry)]);
    }
    const outgoing = (id, text) => ({ id, text, after: 0, attachments: [], quotes: [], state: "sending" });
    sql.run("INSERT INTO outbox(station,thread,json) VALUES (?,?,?)", [station, th, JSON.stringify([outgoing("mine", "identical"), outgoing("still-here", "theirs")])]);
    const fifo = async load => (await pion.call(sql, "budget.outboxCount", { load })).ok;
    assert.equal(await fifo(true), 2);
    sql.exec("CREATE TABLE pressure (payload BLOB)");
    sql.exec("CREATE TRIGGER full_outbox BEFORE INSERT ON outbox BEGIN INSERT INTO pressure VALUES (zeroblob(1048576)); END");
    const originalMax = sql.all("PRAGMA max_page_count")[0][0];
    sql.exec("PRAGMA max_page_count=" + sql.all("PRAGMA page_count")[0][0]);
    const errors = [];
    const full = { ...sql, run(q, args) {
      try { return sql.run(q, args); }
      catch (e) { errors.push([e.errcode, q]); throw e; }
    } };
    const during = (await pion.call(full, "core.wire", { msg: { id: 700, subscribe: { topic: "chat", station, thread: th } } })).ok;
    assert.deepEqual(errors.map(([code]) => code), [13]);
    assert.match(errors[0][1], /INTO outbox/i);
    sql.exec("PRAGMA max_page_count=" + originalMax);
    sql.exec("DROP TRIGGER full_outbox");
    assert.equal(await fifo(false), 2);
    assert.deepEqual(during.value?.messages.map(m => m.text), ["identical", "theirs", "identical"], JSON.stringify(during));
    assert.equal(JSON.parse(sql.all("SELECT json FROM outbox WHERE station=? AND thread=?", [station, th])[0][0]).length, 2);
    const first = await show(701);
    assert.equal(await fifo(false), 1);
    assert.equal(first.messages[2].outgoing, "mine");
    assert.equal((await show(703)).messages[2].outgoing, "mine");
    assert.deepEqual(first.messages.map(m => !!m.mine), [false, false, true]);
    assert.deepEqual(first.outbox.map(m => m.id), ["still-here"]);
    const saved = sql.raw.prepare("SELECT json FROM outbox WHERE station=? AND thread=?").get(station, th);
    assert.deepEqual(JSON.parse(saved.json).map(m => [m.id, m.after]), [["still-here", 3]]);
    await open();
    assert.deepEqual((await show(702)).outbox.map(m => m.id), ["still-here"]);
  } finally { sql.close(); }
});

test("station writes keep the rowid, derive state and watch, and alternate the current marker", async () => {
  const { sql, call, row } = await listFixture("row-markers", ["maple"], 0, 10);
  try {
    for (const archived of [false, true]) {
      const r = { ...row(archived ? 1 : 0), ...(archived ? { archived: { at: now } } : {}) };
      const write = async agents => {
        const result = await call("budget.snapshot", { chats: [{ ...r, agents }] });
        assert.ok(Object.hasOwn(result, "ok"));
        return sql.all("SELECT rowid, made, state, watched FROM chat WHERE station=? AND archived=? AND id=?", [station, +archived, r.id])[0];
      };
      const [id, ...first] = await write([{ key: r.id, process: "running", watch: { names: ["CI"] } }]);
      assert.deepEqual(first, [3, "run", 1]);
      assert.deepEqual(await write([]), [id, -3, null, 0]);
      assert.deepEqual(await write([{ key: r.id, process: "running" }]), [id, 3, "run", 0]);
    }
  } finally { sql.close(); }
});

test("project and tag search find an item beyond the first page through the wire", async () => {
  const { sql, call, row } = await listFixture("project-search", ["maple"], 0, 30);
  try {
    const chats = Array.from({ length: 1000 }, (_, i) => {
      const name = i === 995 ? "needle-page2" : "item-" + String(i).padStart(4, "0");
      return { ...row(i), project: name + "-project", tags: [name + "-tag-abcdefghijklmnopqrstuvwxyz"] };
    });
    assert.equal((await call("budget.snapshot", { chats })).ok, chats.length);
    let id = 900;
    for (const [topic, name] of [
      ["projects", "needle-page2-project"],
      ["tags", "needle-page2-tag-abcdefghijklmnopqrstuvwxyz"],
    ]) {
      const read = async (query = {}) => (await call("core.wire", { msg: { id: id++, subscribe: { topic, scope: workspace, ...query } } })).ok.value;
      const first = await read();
      assert.equal(first.total, chats.length);
      assert.ok(first.nextCursor);
      assert.ok(!first.items.some(item => item.name === name));
      const match = await read({ q: "NEEDLE-PAGE2" });
      assert.equal(match.total, 1);
      assert.deepEqual(match.items.map(item => item.name), [name]);
    }
  } finally {
    sql.close();
  }
});

test("a failed chat by a colleague counts in projects, tag groups and through a pending pin", async () => {
  const { sql, call, row } = await listFixture("project-failed", ["maple"], 0, 30);
  try {
    const project = "monoid";
    const tags = ["ops"];
    const failed = { ...row(0), project, tags, agents: [{ key: "failed", runtime: "claude", process: "cold", lastTurn: { endedAt: now, outcome: "failed" } }] };
    const running = { ...row(1), project, tags, mine: true, agents: [{ key: "running", runtime: "claude", process: "running" }] };
    const unread = { ...row(2), project, tags, mine: true, unread: true, agents: [] };
    assert.equal((await call("budget.snapshot", { chats: [failed, running, unread] })).ok, 3);
    let id = 910;
    const subscribe = async sub => (await call("core.wire", { msg: { id: id++, subscribe: { scope: workspace, ...sub } } })).ok.value;
    const group = async (extra = {}) => {
      const view = await subscribe({ topic: "chats", filter: "all", groupBy: "project", ...extra });
      return view.groups.find(item => item.key === "project:monoid");
    };
    const counts = ({ runningCount, alertCount, unreadCount }) => [runningCount, alertCount, unreadCount];
    assert.deepEqual(counts(await group()), [1, 1, 1]);
    assert.deepEqual(counts(await group({ tag: "ops" })), [1, 1, 1]);
    const projects = await subscribe({ topic: "projects" });
    assert.deepEqual(counts(projects.items.find(item => item.name === project)), [1, 1, 1]);
    await call("core.wire", { msg: { id: id++, call: "chat.pin", params: { station, session: failed.session, pinned: true } } });
    const overlaid = await group();
    assert.equal(overlaid.items.find(item => item.id === failed.id).pinned, true);
    assert.deepEqual(counts(overlaid), [1, 1, 1]);
  } finally {
    sql.close();
  }
});

test("a project note shrinks and expands under 4 KiB with all 24 refs reachable", async () => {
  const { sql, call } = await listFixture("project-note-frames", ["maple"], 0, 30);
  try {
    const name = "deployment-notes";
    const refs = Array.from({ length: 24 }, (_, i) => `https://example.com/issues/${1000 + i}?ref=project-detail-budget-test-${i}`);
    const long = "测".repeat(2000);
    const storeNote = (note, updatedAt) => sql.run(
      "INSERT OR REPLACE INTO workspace_pref(workspace, key, json) VALUES (?, 'choice:projectsInfo', ?)",
      [workspace, JSON.stringify({ [name]: { note, refs, updatedAt } })],
    );
    const detail = { topic: "project", scope: workspace, name };
    const subscribe = async (id, cursor) => (await call("core.wire", { msg: { id, subscribe: { ...detail, ...(cursor ? { cursor } : {}) } } })).ok;
    const reconstruct = async (first, id) => {
      let note = "";
      const links = [];
      let frame = first;
      while (frame) {
        bar("project detail page", frame, 4096);
        note += frame.value.note ?? "";
        links.push(...frame.value.refs);
        const cursor = frame.value.nextCursor;
        if (!cursor) break;
        assert.ok(id < 960, "note pagination terminates");
        frame = await subscribe(id++, cursor);
      }
      return [note, links];
    };
    const changed = async () => {
      const frames = (await call("core.refreshTopic", { topic: "project" })).ok;
      const frame = frames.find(item => item.id === 930);
      assert.ok(frame);
      bar("project detail update", frame, 4096);
    };
    storeNote(long, 100);
    const initial = await subscribe(930);
    assert.ok(initial.value.nextCursor.startsWith("n:"));
    storeNote("短", 200);
    await changed();
    assert.deepEqual(await reconstruct(await subscribe(931), 932), ["短", refs]);
    storeNote(long, 300);
    await changed();
    assert.deepEqual(await reconstruct(await subscribe(941), 942), [long, refs]);
    storeNote("😀", 400);
    const stale = await subscribe(960, "n:1");
    assert.equal(Object.hasOwn(stale.value, "note"), false);
    assert.deepEqual(stale.value.refs, refs);
  } finally {
    sql.close();
  }
});

test("legacy long project and tag names paginate and an off-window ask updates its group", async () => {
  const { sql, call, row } = await listFixture("legacy-project-names", ["maple"], 0, 30);
  try {
    const chats = Array.from({ length: 60 }, (_, i) => ({ ...row(i), project: "docs", mine: true }));
    for (const [index, letter] of ["A", "B"].entries()) {
      const name = letter.repeat(20000);
      chats[index] = { ...chats[index], project: name, tags: [name] };
    }
    assert.equal((await call("budget.snapshot", { chats })).ok, chats.length);
    let id = 990;
    const subscribe = async sub => (await call("core.wire", { msg: { id: id++, subscribe: { scope: workspace, ...sub } } })).ok;
    for (const topic of ["projects", "tags"]) {
      const first = await subscribe({ topic });
      bar(topic + " with legacy names", first, 32768);
      assert.ok(first.value.nextCursor);
    }
    const grouped = { topic: "chats", filter: "all", groupBy: "project" };
    const docs = frame => frame.value.groups.find(group => group.key === "project:docs");
    const before = docs(await subscribe(grouped));
    assert.equal(before.askingCount, 0);
    assert.ok(!before.items.some(item => item.id === chats[55].id));
    const changed = { ...chats[55], need: { seq: 1, message: { text: "Please confirm" } } };
    await call("budget.snapshot", { chats: [changed] });
    assert.equal(docs(await subscribe(grouped)).askingCount, 1);
  } finally {
    sql.close();
  }
});
