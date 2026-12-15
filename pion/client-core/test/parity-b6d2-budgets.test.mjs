// Measure complete UTF-8 wire frames from the Pion core on real SQLite.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { buildPion, nodeSql } from "./parity-b6d2-budgets-support.mjs";
// The index the TypeScript core made of `pending` (git show fc6fef1bae:client/core-ts/src/db/schema.ts): a database
// it wrote keeps it, so this core makes it with the same statement.
const PENDING_UNLISTED = "CREATE INDEX IF NOT EXISTS pending_unlisted ON pending (station, key) WHERE NOT (json_valid(json) AND json_type(json, '$.listed') IS 'true')";

const workspace = "ws";
const station = "ws/maple";
const email = "lin@example.com";
const now = 1795460000000;
const bytes = (v) => Buffer.byteLength(JSON.stringify(v));
let dir, pion;

function bar(label, value, max) {
  const size = bytes(value);
  if (process.env.CORE_PERF_PRINT) console.log(JSON.stringify({ label, bytes: size, limit: max }));
  assert.ok(size <= max, `${label}: ${size} > ${max} bytes`);
}
async function rpc(op, args) {
  return (await pion.call(null, op, args, false)).ok;
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-wire-budget-"));
  pion = buildPion(dir);
});
after(() => {
  pion?.close();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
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
  // (each station's archive read whole once, as the core keeps it read: `list` `archived`, what archive.ts
  // `listKnown` asks before it shows a station's archived chats)
  for (const place of places) sql.run("INSERT INTO list(station,list,confirmed) VALUES (?, 'archived', ?)", [workspace + "/" + place, now]);
  sql.exec("COMMIT");
  await call("core.wire", { msg: { id: 1, call: "chats.window", params: { scope: workspace, rows: shown } } });
  return { sql, row, call };
}

const listTopic = { topic: "chats", scope: workspace };
const listItems = value => value.days.flatMap(day => day.items);

const listWindow = q => /^SELECT station, *archived, *id, *pinned_at, *last_active, *ord\b/.test(q.replaceAll("c.", ""));

test("projects and project detail derive waitingCount matching TS core on real SQLite", async () => {
  const { sql, call, row } = await listFixture("project-waiting", ["maple"], 0, 30);
  try {
    const waitAgent = key => ({ key, runtime: "claude", process: "cold", lastTurn: { endedAt: now, outcome: "ok", ending: "waiting", waitFor: "CI" } });
    const watchAgent = key => ({ key, runtime: "claude", process: "cold", watch: { names: ["ci"] }, lastTurn: { endedAt: now, outcome: "ok", ending: "waiting", waitFor: "watch" } });
    const runAgent = key => ({ key, runtime: "claude", process: "running" });
    const queuedAgent = key => ({ key, runtime: "claude", process: "cold", pending: 1 });
    const chats = [
      { ...row(0), project: "wait-only", mine: true, agents: [waitAgent("w1")] },
      { ...row(1), project: "mixed", mine: true, agents: [waitAgent("w2")] },
      { ...row(2), project: "mixed", mine: true, agents: [runAgent("r1")] },
      { ...row(3), project: "active", mine: true, agents: [queuedAgent("q1")] },
      { ...row(4), project: "watching", mine: true, agents: [watchAgent("wa1")] },
    ];
    assert.equal((await call("budget.snapshot", { chats })).ok, 5);
    let id = 940;
    const subscribe = async sub => (await call("core.wire", { msg: { id: id++, subscribe: { scope: workspace, ...sub } } })).ok.value;
    const projects = await subscribe({ topic: "projects" });
    const byName = new Map(projects.items.map(item => [item.name, item]));
    assert.equal(byName.get("wait-only").runningCount, 1);
    assert.equal(byName.get("wait-only").waitingCount, 1);
    assert.equal(byName.get("mixed").runningCount, 2);
    assert.equal(byName.get("mixed").waitingCount, 1);
    assert.equal(byName.get("active").runningCount, 1);
    assert.equal(byName.get("active").waitingCount, undefined);
    assert.equal(byName.get("watching").runningCount, 0);
    assert.equal(byName.get("watching").waitingCount, undefined);
    const detail = await subscribe({ topic: "project", name: "wait-only" });
    assert.equal(detail.runningCount, 1);
    assert.equal(detail.waitingCount, 1);
    const activeDetail = await subscribe({ topic: "project", name: "active" });
    assert.equal(activeDetail.runningCount, 1);
    assert.equal(activeDetail.waitingCount, undefined);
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

test("the chat list distinguishes Comma Tasks and sorts pinned chats by pin time", async () => {
  const { sql, row, call } = await listFixture("chat-surface-and-pins", ["maple"], 4, 50);
  try {
    await call("budget.open", { workspace, station, email, sub: "s1", startMs: now, openAccount: true });
    const update = (i, at, pinned, extra = {}) => {
      const chat = { ...row(i), lastActiveAt: at, ...(pinned === undefined ? {} : { pinned }), ...extra };
      sql.run("UPDATE chat SET json=?, last_active=?, pinned_at=?, ord=? WHERE station=? AND id=?", [
        JSON.stringify(chat), at, pinned ?? null, -at, station, chat.id,
      ]);
    };
    update(0, now - 1500, null, {
      connect: "comma-task",
      origin: { surface: "comma:comma-task", channel: "TASK", channelName: null, threadTs: "1.000001", teamName: null },
    });
    update(1, now - 3 * 86400000, 5);
    update(2, now - 1000, 9);
    update(3, now - 2000, undefined);
    const { ok } = await call("core.wire", { msg: { id: 91, subscribe: listTopic } });
    assert.deepEqual(ok.value.days.map(day => day.daysAgo), [-1, 0]);
    assert.equal(ok.value.days[0].label, "已固定");
    const rows = listItems(ok.value);
    assert.deepEqual(rows.map(r => [r.id, r.pinned]), [
      ["maple-2", true], ["maple-1", true], ["maple-0", false], ["maple-3", undefined],
    ]);
    assert.deepEqual([rows[2].originKind, rows[2].originText], ["comma", "Comma"]);
    assert.deepEqual([rows[3].originKind, rows[3].originText], [undefined, undefined]);
  } finally { sql.close(); }
});

// The chats asked for here stay in `pending` once listed, one for each: the list reads those not listed yet alone
// (`pending_unlisted`), and those it shows no row of (listed, an empty `chat.create` not sent) keep no change of one
// chat from being taken in alone, however many there are.
test("chats asked for here and listed long since are not read, and keep a change of one chat taken in alone", async () => {
  const { sql, row } = await listFixture("pending-listed", ["maple", "b"], 40, 20);
  try {
    assert.equal(String(sql.all("SELECT sql FROM sqlite_master WHERE name = 'pending_unlisted'")[0]?.[0]), PENDING_UNLISTED.replace(" IF NOT EXISTS", ""), "made as the TypeScript core makes it");
    const ids = value => listItems(value).map(item => item.id);
    const put = sql.raw.prepare("INSERT INTO pending(key, station, json) VALUES (?, ?, ?)");
    sql.exec("BEGIN");
    for (let i = 0; i < 200; i++) put.run("listed-" + i, i % 2 ? station : workspace + "/b", JSON.stringify({ title: "Asked " + i, at: now - i, listed: true }));
    put.run("draft", station, JSON.stringify({ ask: { project: null }, queue: [], at: now }));
    sql.exec("COMMIT");
    const tick = async (r) => {
      const windows = [], pendings = [];
      const observed = { ...sql, all(q, args) {
        const found = sql.all(q, args);
        if (/^SELECT station, *archived, *id, *pinned_at/.test(q.replaceAll("c.", ""))) windows.push(q);
        if (/FROM pending\b/.test(q)) pendings.push([q, args ?? [], found.map(f => f[0])]);
        return found;
      } };
      if (r) await pion.call(observed, "budget.snapshot", { chats: [r] });
      const result = (await pion.call(observed, "budget.listTick", { topic: listTopic, now, first: !r })).ok;
      return { ...result, windows, pendings };
    };
    const first = await tick();
    assert.equal(ids(first.value).length, 20);
    const [[q, args, keys]] = first.pendings;
    assert.deepEqual(keys, ["draft"], "the 200 listed are not read");
    const plan = sql.all("EXPLAIN QUERY PLAN " + q, args).map(r => String(r[3]));
    assert.deepEqual(plan, ["SEARCH pending USING INDEX pending_unlisted (station>?)"], plan.join(" | "));
    // A chat changed off the window: taken in alone, no window read again.
    const far = await tick({ ...row(39), title: "Changed off screen" });
    assert.equal(far.windows.length, 0, "the window not read again");
    assert.deepEqual(ids(far.value), ids(first.value));
    // What is not listed is read: one that is not JSON, one listed `1` (not JSON's true), one asked for.
    sql.exec("BEGIN");
    put.run("broken", station, "{");
    put.run("one", station, JSON.stringify({ title: "Listed as one", at: now, listed: 1 }));
    put.run("asked", workspace + "/b", JSON.stringify({ title: "Asked now", at: now, listed: false }));
    sql.exec("COMMIT");
    assert.deepEqual(sql.all(q, args).map(r => r[0]).sort(), ["asked", "broken", "draft", "one"]);
    const shown = await tick({ ...row(38), title: "Changed again" });
    assert.ok(shown.pendings[0][2].includes("asked"));
    const next = await tick({ ...row(37), title: "And again" });
    assert.deepEqual(listItems(next.value).filter(i => i.pending).map(i => i.id).sort(), ["asked", "broken", "one"], "those not listed shown, the empty draft and the listed not");
    assert.ok(listItems(next.value).some(i => i.id === row(0).id));
  } finally { sql.close(); }
});

test("first views answer in order without loading the full lists of five stations", async () => {
  const places = ["maple", "b", "c", "d", "e"];
  const { sql } = await listFixture("five-station-first-views", places, 84, 50);
  try {
    const stations = places.map(id => workspace + "/" + id);
    // Order the fixture independently. The last key proves that the page ends outside a tie.
    const keys = sql.all(`SELECT c.station, c.archived, c.id, c.pinned_at, c.last_active, c.ord
      FROM json_each(?) s JOIN chat c ON c.station=s.value WHERE c.archived=0
      ORDER BY c.pinned_at DESC, c.last_active DESC, s.key, c.ord, c.id LIMIT 51`, [JSON.stringify(stations)]);
    assert.equal(keys.length, 51);
    assert.ok(keys[49][4] > keys[50][4]);
    const page = keys.slice(0, 50).map(([st, , id]) => [st, id]);
    const fullChatReads = [], prefixes = [], payloads = [], lateReads = [];
    let step;
    const observed = { ...sql, all(query, params) {
      const rows = sql.all(query, params);
      // No second fetch at the drain, including point reads of chat JSON or cached rows.
      if (step === "advance" && /\b(?:FROM|JOIN)\s+chat(?:_row)?\b/i.test(query) &&
          /\b(?:json|whole|sent)\b|(?:SELECT |\.)\*/i.test(query)) lateReads.push(query);
      if (listWindow(query)) prefixes.push({ step, query, params, rows });
      else if (/\b(?:FROM|JOIN)\s+(?:chat|thread)\b/i.test(query)) {
        if (rows.length > 50) fullChatReads.push([query, rows.length]);
        if (/\bJOIN chat c LEFT JOIN chat_row\b/.test(query)) payloads.push({ step, params, rows });
      }
      return rows;
    } };
    const topics = [
      { ...listTopic, limit: 50 },
      { topic: "workspace", workspace },
      { topic: "stations", scope: workspace },
      { topic: "profiles", scope: workspace },
      { topic: "workspaceMarks", scope: workspace },
    ];
    const frames = [];
    for (const [i, subscribe] of topics.entries()) {
      step = subscribe.topic;
      const { ok } = await pion.call(observed, "core.wire", { msg: { id: i + 10, subscribe } });
      assert.ok(ok && Object.hasOwn(ok, "value"), JSON.stringify(ok));
      frames.push(ok);
    }
    assert.deepEqual(frames.map(f => f.id), [10, 11, 12, 13, 14]);
    assert.equal(listItems(frames[0].value).length, 50);
    assert.equal(frames[0].value.more, 370);
    assert.deepEqual(listItems(frames[0].value).map(r => [r.station, r.id]), page);
    step = "advance";
    const { ok: later } = await pion.call(observed, "budget.advance", {});
    assert.equal(later.filter(f => f.id === 10).length, 0);
    assert.deepEqual(fullChatReads, []);
    const [prefix] = prefixes;
    assert.match(prefix.query, /FROM \(SELECT .* FROM chat INDEXED BY chat_recent .* LIMIT \?2\)/);
    assert.deepEqual(prefix.params, ["\x01" + stations.join("\x01") + "\x01", 51]);
    // The outer SELECT has no ORDER BY. Compare every key without sorting the core's rows.
    assert.equal(prefix.rows.length, keys.length);
    assert.deepEqual(new Set(prefix.rows), new Set(keys));
    const [payload] = payloads;
    assert.deepEqual(JSON.parse(payload.params[0]), keys.slice(0, 50).map(r => r.slice(0, 3)));
    assert.equal(payload.rows.length, 50);
    assert.deepEqual(lateReads, []);
    assert.deepEqual([prefixes.map(r => r.step), payloads.map(r => r.step)], [["chats"], ["chats"]]);
  } finally { sql.close(); }
});

test("a growing chat list is a prefix of the complete list and wider search still returns titles", async () => {
  const { sql, call } = await listFixture("window-list-prefix", ["maple", "b", "c", "d", "e"], 84, 50);
  try {
    const read = async (id, subscribe) => (await call("core.wire", { msg: { id, subscribe } })).ok.value;
    const size = async rows => assert.equal((await call("core.wire", { msg: {
      id: 450, call: "chats.window", params: { scope: workspace, rows },
    } })).ok.ok, null);
    const first = await read(451, listTopic);
    assert.deepEqual([listItems(first).length, first.more], [50, 370]);
    await size(100);
    const page = await read(452, listTopic);
    assert.deepEqual([listItems(page).length, page.more], [100, 320]);
    assert.deepEqual(listItems(first), listItems(page).slice(0, 50));
    const menu = await read(453, { topic: "chatSearch", scope: workspace, query: "Chat", limit: 500 });
    assert.ok(menu.items.length > 100 && menu.items.every(r => typeof r.title === "string"));
    await size(420);
    const whole = await read(454, listTopic);
    assert.deepEqual([listItems(whole).length, whole.more ?? 0], [420, 0]);
    assert.deepEqual(listItems(page), listItems(whole).slice(0, 100));
    assert.deepEqual(page.days.map(d => d.daysAgo), whole.days.slice(0, page.days.length).map(d => d.daysAgo));
  } finally { sql.close(); }
});

test("compact chat rows link back to the listed or archived opener across stations", async () => {
  const places = ["maple", "cedar"];
  const { sql, row, call } = await listFixture("compact-opener", places, 0, 10);
  try {
    const parent = { ...row(3), title: "Renamed parent" };
    const archive = { ...row(4), title: "Archived parent", archived: { at: now, by: "auto" } };
    const here = { ...row(0), opener: { session: parent.session, title: "Earlier title" } };
    const there = { ...row(0, places[1]), lastActiveAt: now - 2000,
      opener: { station: places[0], session: parent.session, title: "Earlier title" } };
    const orphan = { ...row(1), lastActiveAt: now - 1000, opener: { session: archive.session, title: "Earlier title" } };
    const put = sql.raw.prepare("INSERT INTO chat(station,archived,archived_mark,id,ord,thread,session,title,last_active,json) VALUES (?,?,?,?,?,?,?,?,?,?)");
    for (const [address, item, archived] of [[station, here, 0], [station, orphan, 0],
      [workspace + "/cedar", there, 0], [station, parent, 0], [station, archive, 1]]) {
      put.run(address, archived, archived, item.id, item.lastActiveAt, item.thread, item.session, item.title, item.lastActiveAt, JSON.stringify(item));
    }
    const { ok } = await call("core.wire", { msg: { id: 455, subscribe: listTopic } });
    const items = listItems(ok.value);
    assert.deepEqual(items.map(r => r.id), [here.id, orphan.id, there.id, parent.id]);
    const op = { station, session: parent.session, title: "Renamed parent", text: "由「Renamed parent」创建" };
    assert.deepEqual(items[0].opener, op, "the compact list uses the current opener title");
    assert.deepEqual(items[2].opener, op);
    assert.deepEqual(items[1].opener, { station, session: archive.session, title: "Archived parent",
      text: "由「Archived parent」创建", archived: true, note: "已归档" });
    assert.equal(items[3].opener, undefined);
  } finally { sql.close(); }
});

test("openers follow led ancestors across stations and stop at cycles and eight parents", async () => {
  const { sql, call } = await listFixture("led-openers", ["maple", "cedar"], 0, 50);
  try {
    const cedar = workspace + "/cedar";
    const root = { id: "root", session: "root", title: "Root", thread: 91, agents: [] };
    const parent = { id: "mid", session: "mid", title: "Parent", thread: 92, agents: [] };
    const child = { id: "child", session: "child", title: "Child", thread: 93, agents: [] };
    const put = (st, row, archived = false) => sql.run(
      "INSERT OR REPLACE INTO chat(station,archived,archived_mark,id,session,thread,title,json,ord) VALUES (?,?,?,?,?,?,?,?,0)",
      [st, Number(archived), Number(archived), row.id, row.session, row.thread, row.title, JSON.stringify(row)],
    );
    sql.run("INSERT INTO thread(station,id,listed,last,json) VALUES (?,?,1,0,?)", [
      station, child.thread, JSON.stringify({ id: child.thread, title: child.title, sessions: [{ session: child.session }] }),
    ]);
    const open = async (id) => {
      await call("budget.open", { workspace, station, email, sub: "s1", openAccount: true });
      return (await call("core.wire", { msg: { id, subscribe: { topic: "chat", station, thread: child.thread } } })).ok.value;
    };
    const led = (session, other, title) => ({ session, led: true, ...(other && { station: other }), ...(title && { title }) });
    put(station, child);
    assert.equal((await open(201)).opener, undefined);
    assert.deepEqual((await open(202)).openers ?? [], []);

    put(station, root, true);
    put(cedar, { ...parent, opener: led("root", "maple") });
    put(station, { ...child, opener: led("mid", "cedar") });
    const cross = await open(203);
    assert.deepEqual(cross.openers.map(o => [o.station, o.session, o.title, o.archived, o.led]), [
      [station, "root", "Root", true, true], [cedar, "mid", "Parent", undefined, true],
    ]);
    assert.deepEqual(cross.opener, cross.openers[1]);

    put(cedar, { ...parent, opener: led("child", "maple") });
    assert.deepEqual((await open(204)).openers.map(o => o.session), ["mid"]);
    put(station, { ...child, opener: led("n1") });
    for (let n = 1; n <= 10; n++) put(station, {
      id: "n" + n, session: "n" + n, title: "Parent " + n, thread: 200 + n, agents: [], opener: led("n" + (n + 1)),
    });
    assert.deepEqual((await open(205)).openers.map(o => o.session), ["n8", "n7", "n6", "n5", "n4", "n3", "n2", "n1"]);
    put(station, { ...root, title: "Current title" });
    put(station, { ...child, opener: { session: "root", title: "At creation" } });
    const current = await open(206);
    assert.deepEqual(current.opener, { station, session: "root", title: "Current title", text: "由「Current title」创建" });
    assert.deepEqual(current.openers, []);
    put(station, { ...child, opener: { session: "gone", title: "At creation" } });
    const ordinary = await open(207);
    assert.deepEqual([ordinary.opener.station, ordinary.opener.session, ordinary.opener.title, ordinary.opener.led], [station, "gone", "At creation", undefined]);
    assert.deepEqual(ordinary.openers ?? [], []);
  } finally { sql.close(); }
});

test("stations reuse fit verdicts and recover when an older writer leaves the projections behind", async () => {
  const places = ["maple", "cedar", "tamarack"];
  const { sql, call } = await listFixture("station-verdicts", places, 0, 50);
  try {
    sql.run("UPDATE workspace SET json=json_set(json, '$.stations[2].online', json('true')) WHERE id=?", [workspace]);
    const secret = "whole-overview-" + "x".repeat(9000);
    const raw = (running, viewer = { via: "mesh" }) => ({
      viewer, online: true, connects: [], profiles: [], processes: [],
      counts: { sessions: 9, running, warm: 0 }, slackUsers: [], slackTeams: [], logins: [],
      archiving: { days: 7, slackDays: 0, reviewed: false, canEdit: true }, payload: secret,
    });
    const address = places.map(p => workspace + "/" + p);
    for (let i = 0; i < address.length; i++) {
      sql.run("INSERT INTO station(address,kind,json) VALUES (?,'overview',?)", [
        address[i], JSON.stringify(raw(i + 1, i === 2 ? "invalid viewer" : undefined)),
      ]);
    }
    const topic = { topic: "stations", scope: workspace };
    const reads = [];
    const observed = { ...sql, all(query, params) {
      const rows = sql.all(query, params);
      if (rows.some(r => r.some(x => typeof x === "string" && x.includes(secret)))) reads.push(query);
      return rows;
    } };
    const restart = () => call("budget.open", { workspace, station, email, sub: "s1", openAccount: true });
    const list = async id => {
      const { ok } = await pion.call(observed, "core.wire", { msg: { id, subscribe: topic } });
      assert.equal(ok.value?.length, 3, JSON.stringify(ok));
      return ok.value.map(st => ({
        station: st.station, counts: st.overview?.counts, problems: st.problems?.map(p => p.key),
      }));
    };
    const readVerdicts = () => sql.all("SELECT address, readable FROM station_fit WHERE shapes GLOB 'pion/*' ORDER BY address");
    const first = await list(210);
    const expected = [[address[1], 1], [address[0], 1], [address[2], 0]];
    assert.deepEqual(readVerdicts(), expected, "the first read keeps a verdict for each station");
    assert.deepEqual(first.find(row => row.station === address[2])?.problems, ["incompatible"]);
    assert.equal(first.find(row => row.station === address[1])?.counts?.running, 2);
    reads.length = 0;
    await restart();
    assert.deepEqual(await list(211), first);
    assert.deepEqual(reads, [], "the list does not return a whole overview on a cold reopen with verdicts");

    sql.run("DELETE FROM station_fit WHERE address=?", [address[0]]);
    sql.run("INSERT INTO station_fit(address,shapes,readable) VALUES (?,'other/fixture',0)", [address[0]]);
    // An older writer mutates the database only while this core is closed under `.core.lock` (matching restart above and L3700).
    await restart();
    assert.deepEqual(await list(212), first);
    assert.deepEqual(readVerdicts(), expected);
    assert.equal(sql.all("SELECT readable FROM station_fit WHERE shapes='other/fixture'")[0][0], 0);

    sql.exec("DROP TRIGGER station_part_put; DROP TRIGGER station_part_set; DROP TRIGGER station_part_drop; DROP TABLE station_part;");
    sql.exec("DROP TABLE station_fit");
    await restart();
    assert.deepEqual(await list(213), first);
    assert.deepEqual(readVerdicts(), expected);
    assert.deepEqual(sql.all("SELECT address FROM station_part ORDER BY address").flat(), expected.map(r => r[0]));
    assert.equal(sql.all("PRAGMA user_version")[0][0], 1);

    sql.run("UPDATE station SET json=? WHERE address=? AND kind='overview'", [JSON.stringify(raw(6)), address[1]]);
    assert.equal(readVerdicts().some(r => r[0] === address[1]), false, "an older writer invalidates the changed verdict");
    await restart();
    assert.equal((await list(214)).find(row => row.station === address[1])?.counts?.running, 6);
    assert.deepEqual(readVerdicts(), expected);

    // The malformed field belongs to the full overview outside the row's small projection.
    sql.run("UPDATE station SET json=? WHERE address=? AND kind='overview'", [JSON.stringify({ ...raw(3), processes: "invalid" }), address[2]]);
    await restart();
    const read = async (id, subscribe) => (await call("core.wire", { msg: { id, subscribe } })).ok.value;
    const page = { topic: "station", scope: workspace, station: address[2] };
    const row = (await read(215, topic)).find(s => s.station === address[2]);
    const detail = await read(216, page);
    assert.deepEqual(row.problems.map(p => p.key), ["incompatible"]);
    assert.deepEqual([row.summary, row.line, row.problems], [detail.summary, detail.summary, detail.problems]);
    assert.equal(row.overview, undefined, "an unreadable overview is withheld from the station list");
    assert.equal(detail.line, undefined);
    sql.run("UPDATE station SET json=? WHERE address=? AND kind='overview'", [JSON.stringify(raw(3)), address[2]]);
    await restart();
    const fixed = (await read(217, topic)).find(s => s.station === address[2]);
    assert.deepEqual(fixed.problems, []);
    assert.equal(fixed.overview.counts.running, 3);
  } finally { sql.close(); }
});

test("an archived chat keeps its openers from the thread or its archived chat record", async () => {
  const { sql, call } = await listFixture("archived-openers", ["maple"], 0, 50);
  try {
    const root = { id: "root", session: "root", title: "Root", thread: 91, agents: [] };
    const parent = { id: "mid", session: "mid", title: "Parent", thread: 92, agents: [], opener: { session: "root", led: true } };
    const child = { id: "child", session: "child", title: "Child", thread: 93, agents: [], opener: { session: "mid", led: true } };
    const put = (row, archived) => sql.run(
      "INSERT OR REPLACE INTO chat(station,archived,archived_mark,id,session,thread,title,json,ord) VALUES (?,?,?,?,?,?,?,?,0)",
      [station, Number(archived), Number(archived), row.id, row.session, row.thread, row.title, JSON.stringify(row)],
    );
    put(root, false);
    put(parent, false);
    const summary = { id: child.thread, title: child.title, hiddenAt: now, home: child.session, sessions: [{ session: child.session }] };
    sql.run("INSERT INTO thread(station,id,listed,last,json) VALUES (?,?,1,0,?)", [
      station, child.thread, JSON.stringify({ ...summary, opener: child.opener }),
    ]);
    const open = async (id, target) =>
      (await call("core.wire", { msg: { id, subscribe: { topic: "chat", station, ...target } } })).ok.value;
    const chain = value => value.openers.map(o => o.session);
    const first = await open(220, { thread: child.thread });
    assert.equal(first.archived, true);
    assert.deepEqual(chain(first), ["root", "mid"]);
    assert.deepEqual(first.opener, first.openers[1]);
    assert.deepEqual([first.stateText, first.archivable, first.asks], [undefined, undefined, []]);

    put({ ...child, opened: [{ session: "kid", title: "Subchat" }] }, true);
    sql.run("UPDATE thread SET json=? WHERE station=? AND id=?", [JSON.stringify(summary), station, child.thread]);
    const second = await open(221, { thread: child.thread });
    assert.equal(second.archived, true);
    assert.deepEqual(chain(second), ["root", "mid"]);
    assert.deepEqual(second.opened.map(o => o.session), ["kid"]);
    assert.deepEqual([second.stateText, second.archivable, second.asks], [undefined, undefined, []]);

    const unchatted = { id: "unchatted", session: "unchatted", title: "Only an agent", thread: null, agents: [], opener: child.opener };
    put(unchatted, true);
    const third = await open(222, { session: unchatted.session });
    assert.equal(third.thread ?? null, null);
    assert.equal(third.archived, true);
    assert.deepEqual(chain(third), ["root", "mid"]);
  } finally { sql.close(); }
});

test("archive hints only reproject the chat list when the hint itself changes", async () => {
  const { sql, row, call } = await listFixture("chat-archive-hints", ["maple"], 2, 50);
  try {
    const done = {
      ...row(0), agents: [{
        key: row(0).session, runtime: "claude", process: "cold", pending: 0,
        lastTurn: { kind: "message", declared: "final", ending: "all_done", outcome: "completed", startedAt: 1, endedAt: 2 },
      }],
    };
    const put = chat => sql.run("UPDATE chat SET json=? WHERE station=? AND id=?", [JSON.stringify(chat), station, chat.id]);
    put(done);
    await call("budget.open", { workspace, station, email, sub: "s1", startMs: now, openAccount: true });
    const reads = [];
    const observed = { ...sql, all(query, params) {
      if (listWindow(query)) reads.push(query);
      return sql.all(query, params);
    } };
    const send = async msg => (await pion.call(observed, "core.wire", { msg })).ok;
    let id = 300;
    const fresh = async () => (await send({ id: id++, subscribe: listTopic })).value;
    const first = await fresh();
    assert.deepEqual(listItems(first).map(r => [r.id, r.settled]), [[done.id, true], [row(1).id, undefined]], "a completed recent chat is offered by default");
    assert.equal(reads.length, 1, "the observer counted the indexed list read");
    assert.match(reads[0], /INDEXED BY chat_visible/);

    reads.length = 0;
    assert.equal((await send({ id: id++, call: "prefs.set", params: { workspace } })).ok, null);
    const { ok: unrelated } = await pion.call(observed, "budget.advance", { ms: 0 });
    assert.equal(unrelated.length, 0, "a workspace preference does not change the existing list");
    assert.deepEqual(reads, [], "the unrelated pref did not read the listed rows");

    for (const [archiveHint, offered] of [["off", undefined], ["reviewed", undefined], ["done", true]]) {
      assert.equal((await send({ id: id++, call: "prefs.set", params: { archiveHint } })).ok, null);
      if (archiveHint === "off") {
        const { ok: changed } = await pion.call(observed, "budget.advance", { ms: 0 });
        assert.ok(changed.some(frame => frame.id === 300), "an open subscriber is told when its hint changes");
      }
      const value = await fresh();
      const list = listItems(value);
      assert.deepEqual(list.map(r => [r.id, r.settled, r.archivable]), [
        [done.id, offered, undefined], [row(1).id, undefined, undefined],
      ]);
      const chat = (await send({ id: id++, subscribe: { topic: "chat", station, thread: done.thread } })).value;
      assert.equal(chat.archivable, true, "the one-tap action is independent of the hint");
    }

    put({ ...done, archiveReminderDismissed: true, ownsSession: true, opened: [{ session: "child" }] });
    await call("budget.open", { workspace, station, email, sub: "s1", startMs: now, openAccount: true });
    const kept = listItems(await fresh());
    assert.deepEqual(kept.map(r => [r.id, r.settled, r.kept]), [
      [done.id, undefined, undefined], [row(1).id, undefined, undefined],
    ]);
    const wholeRow = (await send({ id: id++, subscribe: { topic: "chatRow", station, session: done.session } })).value;
    assert.equal(wholeRow.kept, true);
    assert.equal(wholeRow.deletable, true);
    assert.equal(wholeRow.hasOpened, true);
    assert.equal(kept[0].deletable, undefined);
    assert.equal(kept[0].hasOpened, undefined);
  } finally { sql.close(); }
});

test("message marks keep their historical model and runtime as a session becomes available", async () => {
  const { sql, call } = await listFixture("message-marks", ["maple"], 0, 50);
  try {
    const key = "worker";
    const thread = 18;
    const at = Date.UTC(2026, 9, 4, 8);
    sql.run("INSERT INTO thread(station,id,listed,last,json) VALUES (?,?,1,5,?)", [
      station, thread, JSON.stringify({ id: thread, last: 5, sessions: [{ session: key }], title: "History" }),
    ]);
    const marks = [
      { authorName: "Worker", authorModel: "gpt-5.5", authorRuntime: "codex" },
      { agentIdentity: { model: "gpt-6-sol", effort: "high" } },
      { agentIdentity: { model: "claude-opus-5-5", runtime: "claude" } },
      { agentIdentity: { model: null, effort: null, runtime: "claude" } },
      {},
    ];
    for (const [i, mark] of marks.entries()) {
      const n = i + 1;
      sql.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,?,?)", [
        station, thread, n, JSON.stringify({ thread, n, kind: "message", at, authorKind: "agent", author: key, text: "Entry " + n, ...mark }),
      ]);
    }
    const subscribe = { topic: "chat", station, thread };
    const first = await call("core.wire", { msg: { id: 261, subscribe } });
    const by = first.ok.value.messages.map(m => m.by);
    assert.deepEqual([by[0].name, by[0].maker?.id, by[0].runtime], ["Worker", "openai", "codex"]);
    assert.deepEqual([by[1].maker?.id, by[1].runtime], ["openai", undefined], "the historical identity supplies the model before a session is read");
    assert.deepEqual([by[2].maker?.id, by[2].runtime], ["anthropic", "claude"]);
    assert.deepEqual([by[3].maker, by[3].runtime], [undefined, "claude"]);
    assert.deepEqual([by[4].maker, by[4].runtime, by[4].name], [undefined, undefined, "agent"]);
    assert.equal(by[4].agent, undefined);

    await call("budget.session", { key, value: {
      session: { key, runtime: "claude", model: "claude-opus-5-5", lastActiveAt: at }, threads: [], turns: [],
    } });
    const then = await call("core.wire", { msg: { id: 262, subscribe } });
    const refreshed = then.ok.value.messages.map(m => m.by);
    assert.equal(refreshed[0].agent, key);
    assert.deepEqual([refreshed[0].name, refreshed[0].maker?.id, refreshed[0].runtime], ["Worker", "openai", "codex"]);
    assert.deepEqual([refreshed[1].name, refreshed[1].maker?.id, refreshed[1].runtime], [by[1].name, "openai", "claude"]);
    assert.deepEqual([refreshed[4].name, refreshed[4].maker?.id, refreshed[4].runtime], [
      then.ok.value.agents[0].session.agentText, "anthropic", "claude",
    ]);
  } finally { sql.close(); }
});

test("an old notification waits for its archived thread without an active chat row", async () => {
  const { sql, call } = await listFixture("old-notification", ["maple"], 0, 50);
  try {
    const key = "retired";
    const thread = 29;
    const subscribe = { topic: "chat", station, session: key };
    sql.run("INSERT INTO list(station,list) VALUES (?,'chats')", [station]);
    await call("budget.session", { key, value: {
      session: { key, runtime: "claude", connect: "ember", archivedAt: 42 }, threads: [], turns: [],
    } });
    const first = await call("core.wire", { msg: { id: 271, subscribe } });
    assert.equal(first.ok?.waiting, true, "do not show an empty agent while resolving its archived thread");

    const archived = { id: thread, title: "Retired", hiddenAt: 42, sessions: [{ session: key }], surface: "chat" };
    const put = sql.raw.prepare("INSERT INTO thread(station,id,listed,last,sort_at,surface,first_member,json) VALUES (?,?,?,?,?,?,?,?)");
    put.run(station, thread, 1, 1, 100, "chat", key, JSON.stringify(archived));
    put.run(station, thread + 1, 1, 0, 200, "slack", key, JSON.stringify({ ...archived, id: thread + 1, surface: "slack" }));
    put.run(station, thread + 2, 0, 0, 300, "chat", key, JSON.stringify({ ...archived, id: thread + 2 }));
    sql.run("INSERT INTO list(station,list) VALUES (?,'threads')", [station]);
    sql.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,1,?)", [station, thread, JSON.stringify({
      n: 1, kind: "message", authorKind: "agent", author: key, text: "Kept message",
    })]);
    const after = await call("core.wire", { msg: { id: 272, subscribe } });
    assert.equal(after.ok?.value?.thread?.id, thread, "resolve the newest listed own thread");
    assert.equal(after.ok.value.archived, true);
    assert.deepEqual(after.ok.value.messages.map(x => x.text), ["Kept message"]);
  } finally { sql.close(); }
});

test("whole rows ask before a swipe archives a colleague's chat", async () => {
  const { sql, row, call } = await listFixture("swipe-archive-confirmation", ["maple"], 7, 10);
  try {
    const colleague = { id: "kai@example.com", email: "kai@example.com", name: "Kai", via: "web" };
    const viewer = { id: email, email: email.toUpperCase(), name: "Lin", via: "web" };
    const states = [
      { creator: colleague },
      { creator: colleague, hidden: false },
      { creator: viewer },
      { creator: colleague, process: "running" },
      {},
      { creator: colleague, watch: { names: ["CI"], since: 1, at: 2 } },
      { creator: viewer, process: "running" },
    ];
    sql.run("UPDATE workspace SET json=json_set(json, '$.stations[0].online', json('true')) WHERE id=?", [workspace]);
    for (const [i, { process, watch, ...fields }] of states.entries()) {
      const chat = row(i);
      Object.assign(chat, fields);
      if (process) chat.agents[0].process = process;
      if (watch) chat.agents[0].watch = watch;
      sql.run("UPDATE chat SET json=? WHERE station=? AND id=?", [JSON.stringify(chat), station, chat.id]);
    }
    const list = (await call("core.wire", { msg: { id: 281, subscribe: listTopic } })).ok.value;
    assert.equal(listItems(list).length, 7);
    assert.ok(listItems(list).every(x => x.swipeAsk === undefined), "confirmation text is never kept on the list");
    const ask = [];
    for (const i of states.keys()) {
      const subscribe = { topic: "chatRow", station, session: row(i).session };
      const result = (await call("core.wire", { msg: { id: 282 + i, subscribe } })).ok.value;
      assert.equal(result.swipeArchive, true);
      ask.push(result.swipeAsk);
    }
    const others = "这是Kai发起的对话。归档后，workspace 里所有人的列表都不再显示它，agent 也不再接收新消息。";
    const running = "此对话正在进行中。归档后，agent 完成当前回复即停止，等待中的任务也会停止。";
    assert.deepEqual(ask, [
      others,
      others + "只想从自己的列表移走，可以长按选「隐藏」。",
      undefined,
      others + running,
      undefined,
      others + "「CI」仍在监控。归档会停止监控。",
      running,
    ], "a colleague's archive confirmation precedes any running or watch warning");
  } finally { sql.close(); }
});

test("a chat joins close viewer messages and a sending outbox row until another message interrupts", async () => {
  const { sql, call } = await listFixture("joins-viewer-messages", ["maple"], 0, 10);
  try {
    const thread = 33;
    const minute = 60_000;
    const times = [0, 1, 5, 11, 12, 13, 14, 15].map(m => now - (15 - m) * minute);
    sql.run("INSERT INTO thread(station,id,listed,last,json) VALUES (?,?,1,7,?)", [station, thread, JSON.stringify({ id: thread, last: 7 })]);
    const put = (i, author) => sql.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,?,?)", [
      station, thread, i + 1, JSON.stringify({ thread, n: i + 1, kind: "message", authorKind: "person", author, at: times[i], text: "Message " + (i + 1) }),
    ]);
    for (let i = 0; i < 7; i++) put(i, i === 4 ? "kai@example.com" : email.toUpperCase());
    const read = async (i) => {
      await call("budget.open", { workspace, station, email, sub: "s1", openAccount: true });
      return (await call("core.wire", { msg: { id: 300 + i, subscribe: { topic: "chat", station, thread } } })).ok.value;
    };
    const followed = v => v.messages.map(x => x.followed ?? false);
    const first = await read(1);
    assert.deepEqual(first.messages.map(x => x.mine), [true, true, true, true, false, true, true]);
    assert.deepEqual(followed(first), [true, true, false, false, false, true, false]);
    assert.deepEqual(first.messages.map(x => x.joined ?? false), [false, true, true, false, false, false, true]);
    assert.equal(first.joinsUntil, times[6] + 5 * minute);
    const outbox = { id: "queued", text: "Next", after: 7, createdAt: times[7], attachments: [], quotes: [] };
    const setOutbox = value => sql.run("INSERT OR REPLACE INTO outbox(station,thread,json) VALUES (?,?,?)", [station, thread, JSON.stringify([{ ...outbox, ...value }])]);
    setOutbox({ state: "sending" });
    const sending = await read(2);
    assert.deepEqual(followed(sending), [true, true, false, false, false, true, true]);
    assert.deepEqual([sending.outbox[0].joined, sending.outbox[0].followed, sending.joinsUntil], [true, undefined, times[7] + 5 * minute]);
    setOutbox({ state: "failed", error: "Offline" });
    const failed = await read(3);
    assert.deepEqual(followed(failed), followed(first));
    assert.equal(failed.outbox[0].joined, undefined);
    assert.equal(failed.joinsUntil, undefined);
    sql.run("DELETE FROM outbox WHERE station=? AND thread=?", [station, thread]);
    assert.equal((await read(4)).joinsUntil, first.joinsUntil);
    put(7, "kai@example.com");
    sql.run("UPDATE thread SET last=8 WHERE station=? AND id=?", [station, thread]);
    assert.equal((await read(5)).joinsUntil, undefined);
  } finally { sql.close(); }
});

test("restarting the core does not reuse a generated chat.send key from the same request id", async () => {
  const { sql, call } = await listFixture("outbox-key-restart", ["maple"], 1, 10);
  try {
    const args = { workspace, station, email, sub: "s1", openAccount: true };
    const msg = { id: 311, call: "chat.send", params: { station, thread: 1, text: "Same text" } };
    const send = async () => {
      const result = (await call("core.wire", { msg })).ok;
      assert.ok(result?.ok?.clientKey, JSON.stringify(result));
      return result.ok.clientKey;
    };
    const before = await send();
    await call("budget.open", args);
    const after = await send();
    assert.notEqual(after, before, "the next core must allocate a different station idempotency key");
    const saved = sql.raw.prepare("SELECT json FROM outbox WHERE station=? AND thread=1").get(station);
    assert.deepEqual(JSON.parse(saved.json).map(entry => entry.clientKey ?? entry.id), [before, after]);
  } finally { sql.close(); }
});

test("a chat settles a trimmed old-writer echo and a coalesced numbered acknowledgement", async () => {
  const { sql, call } = await listFixture("trimmed-echo-and-numbered-ack", ["maple"], 1, 10);
  try {
    const thread = 1;
    sql.run("INSERT INTO thread(station,id,listed,last,json) VALUES (?,?,1,5,?)", [station, thread, JSON.stringify({ id: thread, last: 5 })]);
    const put = (n, text, author = email) => sql.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,?,?)", [
      station, thread, n, JSON.stringify({ thread, n, kind: "message", authorKind: "person", author, at: now, text }),
    ]);
    put(5, "Earlier");
    const subscribe = { topic: "chat", station, thread };
    const first = (await call("core.wire", { msg: { id: 312, subscribe } })).ok.value;
    assert.equal(first.messages.length, 1);
    const write = (rows, last) => {
      sql.run("INSERT OR REPLACE INTO outbox(station,thread,json) VALUES (?,?,?)", [station, thread, JSON.stringify(rows)]);
      sql.run("UPDATE thread SET last=? WHERE station=? AND id=?", [last, station, thread]);
    };
    const open = async id => {
      await call("budget.open", { workspace, station, email, sub: "s1", openAccount: true });
      return (await call("core.wire", { msg: { id, subscribe } })).ok.value;
    };
    const old = { id: "old-writer", text: "  Keep going \n", after: 5, state: "sending" };
    const repeated = { ...old, id: "next-old-writer" };
    write([old, repeated], 5);
    assert.deepEqual((await open(313)).outbox.map(x => x.id), [old.id, repeated.id]);
    put(6, "Keep going", "kai@example.com");
    put(7, "Keep going");
    write([old, repeated], 7);
    let view = await open(314);
    assert.deepEqual(view.outbox.map(x => x.id), [repeated.id], "the viewer's first old echo consumes only one queued message");
    assert.deepEqual(view.messages.map(x => [x.seq, x.outgoing]), [[5, undefined], [6, undefined], [7, old.id]]);

    const numbered = { id: "numbered", clientKey: "numbered", text: "Final", seq: 8, after: 7, state: "sent" };
    write([numbered], 7);
    assert.deepEqual((await open(316)).outbox.map(m => [m.id, m.text, m.state, m.seq]), [[numbered.id, numbered.text, "sent", 8]], "a numbered acknowledgement stays visible until its entry arrives");
    put(8, "Final");
    write([numbered], 8);
    view = await open(315);
    assert.deepEqual(view.outbox, []);
    assert.deepEqual(view.messages.map(x => [x.seq, x.outgoing]), [[5, undefined], [6, undefined], [7, undefined], [8, numbered.id]]);
  } finally { sql.close(); }
});

test("an outbox keeps its media shape before upload and matches the kept upload irrespective of message text", async () => {
  const { sql, call } = await listFixture("outbox-media-and-echo", ["maple"], 1, 10);
  try {
    const thread = 1;
    // (its thread names its agent as a station does, `{ session }`: views.ts `members`, whose files its files are)
    sql.run("INSERT INTO thread(station,id,listed,last,json) VALUES (?,?,1,5,?)", [station, thread, JSON.stringify({ id: thread, last: 5, sessions: [{ thread, session: "maple-0" }] })]);
    const put = (n, text, attachments = []) => sql.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,?,?)", [
      station, thread, n, JSON.stringify({ thread, n, kind: "message", authorKind: "person", author: email, at: now + n, text, attachments }),
    ]);
    put(5, "Earlier");
    const queued = { id: "outgoing", text: "看看", after: 5, createdAt: now, state: "sending", quotes: [] };
    const save = (rows, last = 5) => {
      sql.run("INSERT OR REPLACE INTO outbox(station,thread,json) VALUES (?,?,?)", [station, thread, JSON.stringify(rows)]);
      sql.run("UPDATE thread SET last=? WHERE station=? AND id=?", [last, station, thread]);
    };
    const read = async (id, reopen = true) => {
      if (reopen) await call("budget.open", { workspace, station, email, sub: "s1", openAccount: true });
      return (await call("core.wire", { msg: { id, subscribe: { topic: "chat", station, thread } } })).ok.value;
    };
    const doc = { name: "a.txt", path: "/w/uploads/a.txt", size: 2 };
    const image = { id: "u1", name: "shot.PNG", size: 300, width: 1200, height: 800, sent: 100 };
    const pdf = { id: "u2", name: "notes.pdf", size: 50, sent: 10 };
    save([{ ...queued, attachments: [doc], uploads: [image, pdf] }]);
    const shown = (await read(458, false)).outbox[0];
    assert.deepEqual(shown.attachments, [{ ...doc, owner: "maple-0" }, { name: image.name, path: "upload:u1", size: 300, width: 1200, height: 800, upload: "u1" }], "the queued image includes its size and upload token");
    assert.deepEqual(shown.uploads?.map(f => [f.id, f.sent]), [["u2", 10]], JSON.stringify(shown));
    assert.deepEqual([shown.waits, shown.progress], ["正在上传 31%", 110 / 350]);
    const video = { id: "v1", name: "clip.MP4", size: 900, width: 1080, height: 1920, sent: 0 };
    save([{ ...queued, text: "", attachments: [], uploads: [video] }]);
    const clip = (await read(459, false)).outbox[0];
    assert.deepEqual([clip.attachments, clip.uploads], [[{ name: video.name, path: "upload:v1", size: 900, width: 1080, height: 1920, upload: "v1" }], undefined], "the queued video is a preview with its dimensions");
    const progress = async (id, a, b) => {
      save([{ ...queued, attachments: [], uploads: [
        { ...image, sent: a }, { ...pdf, size: 100, sent: b },
      ] }]);
      const next = (await read(id, false)).outbox[0];
      return [next.waits, next.progress];
    };
    assert.deepEqual(await progress(467, 0, 50), ["正在上传 12%", 50 / 400]);
    assert.deepEqual(await progress(468, 300, 50), ["正在上传 87%", 350 / 400]);
    assert.deepEqual(await progress(469, 300, 100), ["等待 station 确认收到", 1]);
    assert.deepEqual(await progress(470, 0, undefined), ["正在上传", undefined]);
    const finished = [{ name: image.name, path: "/w/uploads/shot.png", size: 300, width: 1200, height: 800, upload: "u1" }, { name: pdf.name, path: "/w/uploads/notes.pdf", size: 50, upload: "u2" }];
    save([{ ...queued, attachments: [doc, ...finished] }]);
    const uploaded = (await read(465)).outbox[0];
    assert.deepEqual(uploaded.attachments.map(f => [f.path, f.upload]), [[doc.path, undefined], ...finished.map(f => [f.path, f.upload])]);
    assert.deepEqual([uploaded.uploads, uploaded.waits, uploaded.progress], [undefined, undefined, undefined]);
    save([{ ...queued, attachments: [], uploads: [{ id: "u3", name: "b.jpg", size: 9 }], state: "failed", error: "连不上" }]);
    const failedImage = (await read(466)).outbox[0];
    assert.deepEqual([failedImage.attachments.map(f => f.path), failedImage.uploads, failedImage.waits], [["upload:u3"], undefined, undefined]);

    const staged = { name: "shot.png", path: "/d/.stillfail/uploads/2026-11-26T03-54-40-a1b2c3-shot.png", size: 6_400_000 };
    const other = { ...staged, path: "/w/workspace/uploads/2026-11-26T03-50-00-ffeedd-shot.png" };
    const received = { ...staged, path: `/w/workspace/uploads/${staged.path.split("/").at(-1)}` };
    const failed = { ...queued, state: "failed", error: "stream reset", attachments: [staged] };
    save([failed]);
    assert.deepEqual((await read(460)).outbox.map(m => [m.state, m.error]), [["failed", "stream reset"]]);
    put(6, queued.text, [other]);
    save([failed], 6);
    assert.deepEqual((await read(461)).outbox.map(m => m.id), [queued.id]);
    put(7, "", [received]);
    save([failed], 7);
    const reconciled = await read(462);
    assert.deepEqual(reconciled.outbox, [], "a matching staged file reconciles even when the station kept different words");
    assert.deepEqual(reconciled.messages.slice(-2).map(m => [m.seq, m.outgoing]), [[6, undefined], [7, queued.id]]);
    const onlyWords = { ...queued, id: "only-words", text: "Finished", after: 7, attachments: [] };
    put(8, onlyWords.text, [other]);
    save([onlyWords], 8);
    assert.deepEqual((await read(463)).outbox.map(m => m.id), [onlyWords.id]);
    put(9, onlyWords.text);
    save([onlyWords], 9);
    const plain = await read(464);
    assert.deepEqual(plain.outbox, []);
    assert.equal(plain.messages.at(-1).outgoing, onlyWords.id);
  } finally { sql.close(); }
});

test("a working agent's text card stays on the chat row without its whole decision", async () => {
  const { sql, row, call } = await listFixture("text-card-row", ["maple"], 2, 10);
  try {
    const working = row(0);
    const card = { type: "text", placeholder: "Project name", assignee: email };
    working.agents[0].process = "running";
    const text = "\r\n## Name the [**project**](https://example.com/o/a/b/c) today\r\nDetails";
    working.card = { seq: 5, card, message: { seq: 5, authorKind: "agent", author: working.session, text, card }, before: [] };
    const needs = row(1);
    needs.agents[0].lastTurn = {
      kind: "message", declared: "block", ending: "need_help", need: "Choose a folder",
      about: { thread: needs.thread, seq: 9, ts: "9.000009" }, outcome: "completed", startedAt: 1, endedAt: 2,
    };
    for (const chat of [working, needs]) {
      sql.run("UPDATE chat SET json=? WHERE station=? AND id=?", [JSON.stringify(chat), station, chat.id]);
    }
    const list = (await call("core.wire", { msg: { id: 321, subscribe: listTopic } })).ok.value;
    const [open, plain] = [working, needs].map(chat => listItems(list).find(x => x.id === chat.id));
    assert.deepEqual([open.stateText, open.stateAbout, open.tone], ["待处理 · Name the project today", undefined, "wait"], "the working agent's text card wins the row summary");
    assert.equal(open.stateRest, " · Name the project today");
    assert.deepEqual([open.decision, open.card], [undefined, undefined]);
    // (its agent asks, but its row names nothing to answer (no `need`, as a station gives it): not running and nothing
    // the viewer could find to clear, so neither wait nor busy: decisions.ts attention, views.test.ts likewise)
    assert.deepEqual([plain.stateText, plain.stateAbout, plain.tone], ["需要你处理：Choose a folder", undefined, undefined]);
    const whole = (await call("core.wire", { msg: { id: 322, subscribe: { topic: "chatRow", station, session: working.session } } })).ok.value;
    assert.equal(whole.decision?.card?.type, "text");
    assert.equal(whole.decision.text, open.stateText);
  } finally { sql.close(); }
});

test("a chat's whole row names the post waiting on the viewer, card or need, and its list's row does not", async () => {
  // (`askSeq`, ChatItem alone, `views.ts` `#chatRow` whole: what its menu's 忽略待处理 lets go)
  const { sql, row, call } = await listFixture("ask-seq-row", ["maple"], 5, 10);
  try {
    const card = (seq, assignee, dismissed = false) => ({
      seq, card: { type: "text", assignee }, message: { seq, authorKind: "agent", text: "key?" }, ...(dismissed ? { dismissed: true } : {}),
    });
    const asking = (r) => ({ ...r, mine: true, creator: { id: email, email },
      agents: [{ ...r.agents[0], lastTurn: { kind: "message", ending: "need_help", outcome: "completed", startedAt: 1, endedAt: 2 } }] });
    const chats = [
      { ...asking(row(0)), card: card(5, email) },
      { ...asking(row(1)), need: { seq: 7, message: { seq: 7, authorKind: "agent", text: "Need a key" } } },
      { ...asking(row(2)), card: card(9, email, true) },
      { ...asking(row(3)), card: card(11, "ana@example.com") },
      asking(row(4)),
    ];
    for (const chat of chats) sql.run("UPDATE chat SET json=? WHERE station=? AND id=?", [JSON.stringify(chat), station, chat.id]);
    const list = (await call("core.wire", { msg: { id: 331, subscribe: listTopic } })).ok.value;
    assert.ok(listItems(list).every(item => item.askSeq === undefined), "a list's row says no askSeq");
    const seqs = [];
    for (const [i, chat] of chats.entries()) {
      const whole = (await call("core.wire", { msg: { id: 340 + i, subscribe: { topic: "chatRow", station, session: chat.session } } })).ok.value;
      seqs.push(whole.askSeq ?? null);
    }
    assert.deepEqual(seqs, [5, 7, null, null, null]);
  } finally { sql.close(); }
});

test("station and profile lists reuse kept overview parts after reopening", async () => {
  const places = ["maple", "cedar", "tamarack"];
  const { sql, call } = await listFixture("station-profile-kept-views", places, 0, 50);
  try {
    const privateValue = "whole station only " + "x".repeat(32_000);
    const owners = ["lin@example.com", "kai@example.com", "mei@example.com"];
    for (const [i, id] of places.entries()) {
      const overview = {
        viewer: { via: "mesh" }, counts: { sessions: i + 1, running: i, warm: 0 }, archiving: { days: 7, slackDays: 0 },
        online: true, connects: [], processes: [], logins: [], slackUsers: [], slackTeams: [],
        profiles: [{
          id: "p" + i, runtime: "claude", name: "Profile " + i, email: owners[i], access: { kind: "subscription" },
          usedBy: ["k" + i], enabled: true, check: { state: "ok", detail: "Ready" },
          quota: { state: "ok", windows: [
            { label: "Weekly", kind: "weekly", minutes: 10080, usedPercent: 15 + i, resetsAt: now + 3_600_000 },
          ] },
        }],
        machineLogins: i === 0 ? [
          { runtime: "codex", installed: true, loggedIn: true, email: "new@example.com", plan: "pro", text: "ready", extra: privateValue.slice(0, 16) },
          { runtime: "claude", installed: true, loggedIn: true, email: owners[i], plan: "max", text: "claimed by the profile" },
        ] : [],
        privateValue,
      };
      sql.run("INSERT INTO station(address,kind,json) VALUES (?,'overview',?)", [workspace + "/" + id, JSON.stringify(overview)]);
    }
    const reads = [];
    const observed = { ...sql, all(query, params) {
      const rows = sql.all(query, params);
      for (const row of rows) {
        if (row.some(x => typeof x === "string" && x.includes(privateValue))) reads.push(query);
      }
      return rows;
    }};
    const take = async (id, topic) => (await pion.call(observed, "core.wire", {
      msg: { id, subscribe: { topic, scope: workspace } },
    })).ok.value;
    const list = await take(331, "stations");
    assert.equal(list.length, 3);
    assert.equal(reads.length, 3, "the initial three seen overviews each need their first verdict");
    const profiles = await take(332, "profiles");
    assert.equal(profiles.items.length, 3);
    assert.equal(reads.length, 3, "the profile list reuses the three prepared overview records");
    assert.deepEqual(profiles.machineLogins?.map(m => [m.station, m.stationName, m.logins.map(l => [l.runtime, l.planText, l.offered, l.extra])]),
      [[station, "maple", [["codex", "Pro 200", true, undefined]]]]);
    for (const item of profiles.items) {
      assert.equal(item.members, undefined);
      assert.equal(item.profile.check, undefined);
      assert.equal(item.profile.quota.windows[0].minutes, undefined);
    }
    await call("core.wire", { msg: { id: 331, unsubscribe: true } });
    await call("core.wire", { msg: { id: 332, unsubscribe: true } });
    await call("budget.open", { workspace, station, email, sub: "s1", openAccount: true });
    reads.length = 0;
    assert.deepEqual(await take(333, "stations"), list);
    assert.deepEqual(await take(334, "profiles"), profiles);
    assert.deepEqual(reads, [], "neither view opens a whole overview after restart");
  } finally { sql.close(); }
});

test("a chat keeps a dismissed need at the end and drops the previous turn while a reply takes effect", async () => {
  const { sql, row, call } = await listFixture("chat-end-state", ["maple"], 1, 10);
  try {
    const local = row(0);
    const thread = local.thread;
    const key = local.session;
    const threadJson = { id: thread, sessions: [{ session: key }], surface: "chat", last: 2 };
    sql.run("INSERT INTO thread(station,id,listed,last,surface,first_member,json) VALUES (?,?,1,2,'chat',?,?)", [station, thread, key, JSON.stringify(threadJson)]);
    const turn = (patch = {}) => ({
      kind: "message", outcome: "completed", startedAt: now - 60_000, endedAt: now - 50_000, ...patch,
    });
    const update = (lastTurn, fields = {}, process = "warm") => {
      const chat = { ...local, ...fields, agents: [{ ...local.agents[0], process, lastTurn }] };
      sql.run("UPDATE chat SET json=?, thread=? WHERE station=? AND id=?", [JSON.stringify(chat), chat.thread, station, local.id]);
    };
    const put = (n, authorKind, author, text, at, fields = {}) => sql.run("INSERT OR REPLACE INTO entry(station,thread,n,json) VALUES (?,?,?,?)", [
      station, thread, n, JSON.stringify({ thread, n, kind: "message", authorKind, author, text, at, ...fields }),
    ]);
    put(1, "person", email, "Review the build", now - 70_000);
    put(2, "agent", key, "I need the target", now - 50_000);
    const read = async id => {
      await call("budget.open", { workspace, station, email, sub: "s1", openAccount: true });
      return (await call("core.wire", { msg: { id, subscribe: { topic: "chat", station, thread } } })).ok.value;
    };
    const mark = v => [v.stateText, v.stateLead, v.stateRest, v.stateAsk];
    const need = { seq: 2, message: { seq: 2, text: "I need the target" }, before: [] };
    const blocked = turn({ declared: "block", ending: "need_help", need: "Choose a target" });
    update(blocked, { need });
    let view = await read(341);
    assert.deepEqual(mark(view), ["需要你处理：Choose a target", "need", "Choose a target", 2]);
    assert.deepEqual(view.asks, [{ seq: 2, card: false, mine: false, text: "Choose a target" }], "the footer uses the agent's need wording");
    assert.deepEqual(view.messages.map(m => m.asked ?? false), [false, false]);
    assert.equal(view.askClear, undefined);
    update(blocked, { need: { ...need, dismissed: true } });
    view = await read(342);
    assert.deepEqual(mark(view), ["已忽略：Choose a target", "dismissed", "Choose a target", undefined], "a dismissed need stays at the end");
    assert.deepEqual(view.asks, []);

    const waits = turn({ declared: "waiting", ending: "waiting", waitFor: "CI 跑完", waitSeconds: 600 });
    update(waits);
    view = await read(355);
    assert.deepEqual(view.agents.map(a => [a.status, a.wait?.text]), [["running", "等待：CI 跑完"]]);
    assert.deepEqual(mark(view), Array(4).fill(undefined), "the activity is the only waiting reminder");

    put(2, "ember", "ember", "⚠️ 模型服务出错，回复即可重试", now - 50_000);
    const failed = turn({ outcome: "failed", detail: "model: failed", about: { thread, seq: 2, ts: "2" } });
    update(failed);
    view = await read(356);
    assert.equal(view.messages[1]?.notice?.failed, true);
    assert.equal(view.stateText, undefined, "a failure with its matching notice has no footer");
    update({ ...failed, outcome: "completed" });
    assert.equal((await read(357)).stateText, undefined, "an unexpected end with the notice has no footer");
    update({ ...failed, about: null });
    assert.equal((await read(358)).stateText, "出错：模型服务出错", "an unmatched failure keeps the explanation");
    put(2, "agent", key, "Resolved", now - 50_000, { declared: "final", ending: "all_done" });

    const done = turn({ declared: "final", ending: "all_done" });
    update(done, { unread: true });
    view = await read(343);
    assert.deepEqual([view.stateText, view.stateLead, view.archivable], ["已完成", "done", true]);
    assert.equal(JSON.parse(sql.all("SELECT json FROM chat WHERE station=? AND id=?", [station, local.id])[0][0]).unread, true);
    const pending = { id: "reply", clientKey: "reply", text: "Try again", after: 2, state: "sending", createdAt: now };
    sql.run("INSERT INTO outbox(station,thread,json) VALUES (?,?,?)", [station, thread, JSON.stringify([pending])]);
    view = await read(344);
    assert.deepEqual([view.outbox.length, view.stateText], [1, undefined]);
    put(3, "person", email, "Try again", now, { clientKey: "reply" });
    sql.run("UPDATE thread SET last=3 WHERE station=? AND id=?", [station, thread]);
    view = await read(345);
    assert.deepEqual([view.outbox.length, view.messages.length, view.stateText], [0, 3, undefined], "an old turn stays absent after the echo");
    update(turn({ outcome: null, startedAt: now + 1000, endedAt: null }), {}, "running");
    assert.equal((await read(346)).stateText, undefined);
    const again = turn({ declared: "final", ending: "all_done", need: "Rebuilt", startedAt: now + 1000, endedAt: now + 9000 });
    update(again);
    assert.equal((await read(347)).stateText, "已完成：Rebuilt");
    put(4, "ember", "ember", "已停止当前任务", now + 15_000);
    sql.run("UPDATE thread SET last=4 WHERE station=? AND id=?", [station, thread]);
    update(turn({ outcome: "aborted", startedAt: now + 10000, endedAt: now + 15000 }));
    assert.equal((await read(348)).stateText, undefined);
    // A Slack thread belongs to an unchatted row located by the first agent.
    sql.run("UPDATE thread SET surface='slack', json=? WHERE station=? AND id=?", [JSON.stringify({ ...threadJson, surface: "slack" }), station, thread]);
    update(again, { thread: null, connect: "slack" });
    assert.deepEqual(mark(await read(349)), ["已完成：Rebuilt", "done", "Rebuilt", undefined], "Slack's thread uses its session row");
  } finally { sql.close(); }
});

test("chat run changes describe their before and after settings as the viewer reads them", async () => {
  const { sql, call } = await listFixture("run-change-notices", ["maple"], 0, 10);
  try {
    const thread = 38;
    const old = { runtime: "claude", model: "claude-opus-5-5", effort: "high", fast: null, profile: "cc", account: "lin@example.com", pinned: false, context: null };
    const codex = { ...old, runtime: "codex", model: "gpt-6-astra", fast: true };
    const changes = [
      [old, { ...old, model: "claude-sonnet-5-5", effort: "medium" }],
      [old, { ...old, runtime: "codex", model: "gpt-6", fast: true, profile: "cx", account: "kai@example.com", pinned: true, context: 200000 }],
      [old, { ...old, runtime: "agy", model: null }],
      [old, { ...old, effort: "low" }],
      [{ ...old, fast: false }, { ...old, fast: true }],
      [codex, { ...codex, speed: "ultrafast" }],
      [{ ...codex, speed: "ultrafast" }, { ...codex, speed: "standard" }],
      [old, { ...old, profile: "cc2", account: "kai@example.com" }],
      [old, old],
      null,
    ];
    sql.run("INSERT INTO thread(station,id,listed,last,json) VALUES (?,?,1,?,?)", [
      station, thread, changes.length, JSON.stringify({ id: thread, last: changes.length }),
    ]);
    for (const [i, change] of changes.entries()) {
      const n = i + 1;
      sql.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,?,?)", [station, thread, n, JSON.stringify({
        thread, n, kind: "message", authorKind: i % 2 ? "stillfail" : "ember", author: "station",
        at: now - (changes.length - i) * 60000, text: "Station wording " + n,
        ...(change && { change: { was: change[0], now: change[1] } }),
      })]);
    }
    const { ok } = await call("core.wire", { msg: { id: 361, subscribe: { topic: "chat", station, thread } } });
    const ms = ok.value.messages;
    const [model, runtime, fallback, effort, speed, ultra, standard, account, same, legacy] = ms.map(m => m.notice);
    assert.deepEqual([model.words, model.short], ["Opus 5.5 · High → Sonnet 5.5 · Medium", "换成 Sonnet 5.5 · Medium"], "the valid run change replaces the station's generic words");
    assert.deepEqual(model.lines, ["之前：Claude Code · Opus 5.5 · High · 自动 · lin@example.com", "现在：Claude Code · Sonnet 5.5 · Medium · 自动 · lin@example.com"]);
    assert.equal(model.failed, false);
    assert.deepEqual(model.sides, { was: "Opus 5.5 · High", now: "Sonnet 5.5 · Medium", to: "换成", wasMaker: "anthropic", wasRuntime: "claude", nowMaker: "anthropic", nowRuntime: "claude" });
    assert.deepEqual(runtime.sides, { was: "Claude Code · Opus 5.5", now: "Codex · GPT-6", to: "换成", wasMaker: "anthropic", wasRuntime: "claude", nowMaker: "openai", nowRuntime: "codex" });
    assert.equal(runtime.lines[1], "现在：Codex · GPT-6 · High · Fast · kai@example.com · 上下文 200K");
    assert.equal(fallback.sides.nowMaker, "");
    assert.deepEqual([effort.words, effort.sides, speed.short], ["思考深度：High → Low", undefined, "速度：Fast"]);
    assert.deepEqual([ultra.words, ultra.short, standard.words], ["速度：Fast → Ultrafast", "速度：Ultrafast", "速度：Ultrafast → 标准"]);
    assert.ok(ultra.lines[1].includes("Ultrafast"));
    assert.deepEqual([account.words, account.short, account.lines[1]], ["账号：lin@example.com → kai@example.com", "账号：kai@example.com", "现在：Claude Code · Opus 5.5 · High · 自动 · kai@example.com"]);
    assert.equal(same.words, same.lines[1]);
    assert.equal(legacy.short, undefined);
    assert.ok(ms.every(m => m.system && !m.mine && m.change === undefined));
  } finally { sql.close(); }
});

test("a compact chat and its separate jobs view use the session detail without a second message read", async () => {
  const { sql, row, call } = await listFixture("compact-chat-jobs", ["maple"], 1, 10);
  try {
    const chat = row(0);
    const key = chat.session;
    const th = chat.thread;
    const held = {
      id: th, last: 1, read: 0, unread: 0, surface: "chat", channel: "", threadTs: "",
      createdAt: now, people: [], sessions: [{ session: key, thread: th, connect: "", joinedAt: now }],
    };
    sql.run("INSERT INTO thread(station,id,listed,last,surface,first_member,json) VALUES (?,?,1,1,'chat',?,?)", [
      station, th, key, JSON.stringify(held),
    ]);
    sql.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,1,?)", [
      station, th, JSON.stringify({ thread: th, n: 1, kind: "message", at: now, authorKind: "person", author: email, text: "hello" }),
    ]);
    const job = { id: "j1", session: key, name: "Index", state: "running", port: null, command: "index", startedAt: now, notices: [] };
    const save = (turn, jobs) => call("budget.session", { key, value: {
      session: { key, runtime: "claude", process: "running", lastActiveAt: now },
      threads: [held], turns: [{ id: turn, kind: "message", startedAt: now }], jobs,
    } });
    const read = async (id, subscribe, observed = sql) => {
      const { ok } = await pion.call(observed, "core.wire", { msg: { id, subscribe } });
      assert.ok(ok.value, JSON.stringify(ok));
      return ok.value;
    };
    const page = { topic: "chat", station, thread: th };
    const detail = { topic: "session", station, key };
    await save("t1", [job]);
    const before = await read(371, detail);
    assert.deepEqual([before.turns[0]?.id, before.threads[0]?.id], ["t1", th]);
    const whole = await read(372, page);
    const compact = await read(373, { ...page, compact: true });
    const reads = [];
    const observed = { ...sql, all(query, params) {
      if (/\b(?:entry|transcript)\b/.test(query)) reads.push(query);
      return sql.all(query, params);
    } };
    const jobs = { ...page, topic: "chatJobs", compact: true };
    const listed = await read(374, jobs, observed);
    const summary = await read(375, { ...jobs, summary: true }, observed);
    assert.deepEqual(reads, [], "opening jobs does not read a second message page");
    assert.equal(whole.agents[0].jobs[0]?.id, "j1", "the chat's whole agent uses jobs from the held detail");
    assert.deepEqual([whole.agents[0].turns, whole.agents[0].threads], [undefined, undefined]);
    assert.deepEqual(compact.messages, whole.messages);
    assert.deepEqual([compact.agents[0].jobs, compact.agents[0].hasJobs, compact.agents[0].turns, compact.agents[0].threads], [[], true, undefined, undefined]);
    assert.deepEqual([listed.jobs[0]?.id, summary.hasJobs, summary.jobs], ["j1", true, []]);
    assert.equal(listed.jobs[0].tone, "live");
    assert.ok(listed.jobs[0].word && listed.jobs[0].meta.length > 0 && listed.jobs[0].detail);
    assert.equal(listed.hasJobs, undefined);
    assert.deepEqual([summary.servicesNote, summary.jobsNote, summary.allText], ["", "", ""]);
    await save("t2", []);
    const next = await read(376, detail);
    assert.deepEqual([next.turns[0]?.id, before.turns[0]?.id, listed.jobs[0]?.id], ["t2", "t1", "j1"]);
    assert.equal((await read(377, { ...page, compact: true })).agents[0].hasJobs, false);
    assert.deepEqual((await read(378, jobs)).jobs, []);
    assert.equal((await read(379, { ...jobs, summary: true })).hasJobs, false);
  } finally { sql.close(); }
});

test("a Slack chat menu follows its connector without adding links to the list", async () => {
  const { sql, row, call } = await listFixture("slack-row-menu", ["maple"], 2, 10);
  try {
    const slack = { ...row(0), connect: "c1", origin: { teamName: "Example", channel: "C1", channelName: "ops", threadTs: "1.2" } };
    assert.ok((await call("budget.snapshot", { chats: [slack, row(1)] })).ok >= 0);
    const detail = session => ({ topic: "chatRow", station, session });
    const read = async (id, subscribe) => (await call("core.wire", { msg: { id, subscribe } })).ok.value;
    const overview = state => ({ online: true, counts: { running: 0 }, connects: [{
      id: "c1", kind: "slack",
      connection: { state, workspace: { teamId: "T1", url: "https://example.slack.com/" } },
    }] });
    await call("budget.stationEvent", { event: "overview", body: overview("disabled") });
    assert.equal((await read(381, detail(slack.session))).slackUrl, undefined);
    const initial = await read(384, listTopic);
    const connecting = (await call("budget.stationEvent", { event: "overview", body: overview("connected") })).ok;
    assert.equal(connecting.some(frame => frame.id === 384), false);
    assert.ok(connecting.some(frame => frame.id === 381 && JSON.stringify(frame).includes("/archives/C1/p12")));
    const linked = await read(382, detail(slack.session));
    assert.deepEqual([linked.slackUrl, linked.slackApp], [
      "https://example.slack.com/archives/C1/p12", "slack://channel?team=T1&id=C1&message=1.2",
    ]);
    assert.equal((await read(383, detail(row(1).session))).slackUrl, undefined);
    assert.ok(listItems(initial).every(item => item.slackUrl === undefined));
    const disconnecting = (await call("budget.stationEvent", { event: "overview", body: overview("disabled") })).ok;
    assert.equal(disconnecting.some(frame => frame.id === 384), false);
    const unlinked = disconnecting.find(frame => frame.id === 382);
    assert.equal(unlinked?.value?.session, slack.session);
    assert.equal(unlinked.value.slackUrl, undefined);
    assert.equal((await read(385, detail(slack.session))).slackUrl, undefined);
  } finally { sql.close(); }
});

test("Slack viewer ids reword only their station's compact chat rows", async () => {
  const { sql, row, call } = await listFixture("slack-row-viewer", ["maple", "cedar"], 1, 10);
  try {
    sql.run("INSERT INTO list(station,list) VALUES (?,'chats')", [station]);
    await call("budget.link", { station, state: "online" });
    const firstOverview = { online: true, counts: { running: 0 }, slackUsers: [] };
    await call("budget.stationEvent", { event: "overview", body: firstOverview });
    const last = { authorKind: "person", author: "U123", seq: 2, text: "Mine on Maple", createdAt: now };
    for (const place of ["maple", "cedar"]) {
      const raw = { ...row(0, place), last };
      sql.run("UPDATE chat SET json=? WHERE station=? AND id=?", [JSON.stringify(raw), workspace + "/" + place, raw.id]);
    }
    const read = async first => (await call("budget.listTick", { topic: listTopic, now, first })).ok;
    const mines = value => listItems(value).map(item => [item.id, item.last.by.mine]);
    assert.deepEqual(mines((await read(true)).value), [["maple-0", false], ["cedar-0", false]]);
    const subscribed = await call("core.wire", { msg: { id: 386, subscribe: listTopic, keyed: true } });
    assert.equal(subscribed.ok.value.glyph.running, 0);
    const listReads = [];
    const observed = { ...sql, all(query, args) {
      if (/^SELECT part IS NOT NULL, part FROM station_part/.test(query)) listReads.push(args);
      return sql.all(query, args);
    } };
    const publish = async body => (await pion.call(observed, "budget.stationEvent", { event: "overview", body })).ok;
    const irrelevant = { ...firstOverview, profiles: [{ id: "p", quota: { state: "ok", windows: [] } }], processes: [{ pid: 123 }], disk: { free: 1 } };
    assert.equal((await publish(irrelevant)).some(frame => frame.id === 386), false);
    assert.deepEqual(listReads, [], "a profile, process or disk update does not read a chat list overview part");
    const update = (await publish({ ...irrelevant, slackUsers: ["U123"] })).find(frame => frame.id === 386);
    assert.ok(update?.delta, JSON.stringify(update));
    assert.ok(JSON.stringify(update.delta).includes("maple-0"));
    assert.equal(JSON.stringify(update.delta).includes("cedar-0"), false);
    const updated = await rpc("collections.applyKeyed", { value: subscribed.ok.value, ops: update.delta });
    assert.deepEqual(mines(updated), [["maple-0", true], ["cedar-0", false]]);
    assert.equal(updated.glyph.running, 0);
    const countChange = (await publish({ ...irrelevant, slackUsers: ["U123"], counts: { running: 3 } })).find(frame => frame.id === 386);
    assert.ok(countChange?.delta);
    const counted = await rpc("collections.applyKeyed", { value: updated, ops: countChange.delta });
    assert.equal(counted.glyph.running, 3);
    assert.deepEqual(listItems(counted), listItems(updated));
  } finally { sql.close(); }
});

// hot-paths.test.ts: untracked_list_row_key_reuses_same_overviewPart_without_rescanning_slackUsers
test("a hundred untracked chat rows share one station key prefix", async () => {
  const { sql, call } = await listFixture("list-key-prefix", ["maple"], 100, 100);
  try {
    sql.run("INSERT INTO list(station,list) VALUES (?,'chats')", [station]);
    await call("budget.link", { station, state: "online" });
    await call("budget.stationEvent", { event: "overview", body: { online: true, slackUsers: ["U1", "U2"] } });
    const { ok } = await call("budget.listTick", { topic: listTopic, now, first: true });
    assert.equal(listItems(ok.value).length, 100);
    assert.equal(ok.listedPrefixes, 1, "one station prefix supplies the keys of all 100 rows");
  } finally { sql.close(); }
});

test("an older writer's overview becomes the same compact list after rebuilding its parts", async () => {
  const places = ["maple", "cedar", "alder"];
  const { sql, row, call } = await listFixture("legacy-overview-writer", places, 1, 10);
  try {
    const origin = { channel: "C1", channelName: "ops", threadTs: "1.2" };
    const up = (running, state) => ({
      online: true, counts: { running }, slackUsers: ["U1"],
      connects: [{ id: "c1", kind: "slack", connection: { state, workspace: { url: "https://example.slack.com/" } } }],
      disk: { note: "WHOLE-OVERVIEW-" + "x".repeat(16000) },
    });
    const feishu = { id: "fx", kind: "feishu", feishu: { domain: "lark" } };
    const written = [up(7, "disabled"), up(2, "connected"), { ...up(3, "disabled"), connects: [feishu] }];
    for (let i = 0; i < places.length; i++) {
      const place = places[i];
      const address = workspace + "/" + place;
      const raw = i < 2
        ? { ...row(0, place), origin, connect: "c1" }
        : { ...row(0, place), origin: { channel: "oc_ops", channelName: "ops", threadTs: "1.2", surface: "feishu:fx" }, connect: "fx" };
      sql.run("UPDATE chat SET json=? WHERE station=? AND id=?", [JSON.stringify(raw), address, raw.id]);
      sql.run("INSERT INTO station(address,kind,json,confirmed) VALUES (?,'overview',?,?)", [address, JSON.stringify(written[i]), 1]);
      sql.run("INSERT INTO list(station,list) VALUES (?,'chats')", [address]);
      await call("budget.link", { station: address, state: "online" });
    }
    const read = async (id, subscribe, host = sql) => (await pion.call(host, "core.wire", { msg: { id, subscribe } })).ok.value;
    const first = await read(391, listTopic);
    const { user_version: version } = sql.raw.prepare("PRAGMA user_version").get();
    sql.exec("DROP TRIGGER station_part_put; DROP TRIGGER station_part_set; DROP TRIGGER station_part_drop; DROP TABLE station_part");
    const reopen = async () => {
      await call("budget.open", { workspace, station, sub: "s1", email, openAccount: true });
      for (const place of places) await call("budget.link", { station: workspace + "/" + place, state: "online" });
    };
    await reopen();
    assert.equal(sql.raw.prepare("PRAGMA user_version").get().user_version, version);
    assert.deepEqual(await read(392, listTopic), first);
    sql.exec("DROP TRIGGER station_part_set");
    sql.run("UPDATE station SET json=?,confirmed=? WHERE address=? AND kind='overview'", [JSON.stringify(up(9, "connected")), 2, station]);
    await reopen();

    const returnedWholeOverview = [];
    const observed = { ...sql, all(query, args) {
      const result = sql.all(query, args);
      if (result.some(record => record.some(value => typeof value === "string" && value.includes("WHOLE-OVERVIEW-")))) returnedWholeOverview.push(query);
      return result;
    } };
    const reopened = await read(393, listTopic, observed);
    assert.deepEqual(returnedWholeOverview, [], "no whole overview goes from SQLite to the list");
    assert.deepEqual(reopened.days, first.days);
    assert.deepEqual([first.glyph.running, reopened.glyph.running], [12, 14]);
    for (let i = 0; i < places.length; i++) {
      const address = workspace + "/" + places[i];
      const menu = await read(394 + i, { topic: "chatRow", station: address, session: row(0, places[i]).session }, observed);
      if (i < 2) assert.equal(menu.slackUrl, "https://example.slack.com/archives/C1/p12");
      else assert.equal(menu.feishuUrl, "https://applink.larksuite.com/client/chat/open?openChatId=oc_ops");
    }
    assert.deepEqual(returnedWholeOverview, [], "the whole row also uses a lightweight overview part");
  } finally { sql.close(); }
});

test("chat messages name a foreign agent's chat and prefer a Slack sender picture", async () => {
  const { sql, row, call } = await listFixture("chat-message-senders", ["maple"], 1, 10);
  try {
    const chat = row(0);
    const th = chat.thread;
    sql.run("UPDATE workspace SET json=? WHERE id=?", [JSON.stringify({
      id: workspace, role: "owner", stations: [{ id: "maple", name: "Maple" }],
      members: [{ email: "lin@example.com", name: "Lin", picture: "https://example.com/avatar.png" }],
    }), workspace]);
    const url = "https://example.com/o/ws/maple/other";
    const headings = [
      [`来自 [发布](${url})：\n\nFinished?`, "发布"],
      [`From <${url}|Release>:\n\nFinished?`, "Release"],
      [`由 [发布](${url}) 开的 chat：\n\nFinished?`, "发布"],
      [`Opened by [Release](${url}):\n\nFinished?`, "Release"],
    ];
    const own = `From <${url}|Release>:\n\nI wrote these words`;
    const messages = [
      ...headings.map(([text]) => ({ authorKind: "agent", author: "remote/agent", text, agentIdentity: { model: "claude-opus-5-5" } })),
      { authorKind: "agent", author: chat.session, text: own },
      { authorKind: "person", author: "U1", authorName: "Lin L", authorPicture: "https://avatars.slack-edge.com/lin.png", text: "Hello" },
      { authorKind: "person", author: "lin@example.com", text: "Hello again" },
      { authorKind: "person", author: "U2", authorName: "Kai", text: "Hello Lin" },
    ];
    sql.run("INSERT INTO thread(station,id,listed,last,surface,first_member,json) VALUES (?,?,1,?,'chat',?,?)", [
      station, th, messages.length, chat.session, JSON.stringify({ id: th, title: chat.title, last: messages.length, sessions: [{ session: chat.session }] }),
    ]);
    for (const [i, msg] of messages.entries()) {
      sql.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,?,?)", [
        station, th, i + 1, JSON.stringify({ kind: "message", thread: th, n: i + 1, at: now + i, ...msg }),
      ]);
    }
    const { ok } = await call("core.wire", { msg: { id: 401, subscribe: { topic: "chat", station, thread: th } } });
    const shown = ok.value.messages;
    assert.deepEqual(shown.slice(0, 2).map(m => [m.text, m.by.name, m.by.from]), headings.slice(2).map(([, title]) => ["Finished?", title, url]), "foreign opener text and title");
    assert.deepEqual([shown[2].text, shown[2].by.agent, shown[2].by.from], [own, chat.session, undefined]);
    assert.deepEqual(shown.slice(3).map(m => [m.by.name, m.by.picture ?? null]), [
      ["Lin L", "https://avatars.slack-edge.com/lin.png"], ["Lin", "https://example.com/avatar.png"], ["Kai", null],
    ], "Slack and workspace author pictures");
  } finally { sql.close(); }
});

test("chat list filters keep station mine marks, watch names, and hidden search matches", async () => {
  const { sql, row, call } = await listFixture("visible-list-filters", ["maple", "cedar"], 2, 20);
  try {
    const watch = { names: ["CI"], since: now - 100, at: now };
    const first = { ...row(0), title: "Build first", mine: true, unread: true,
      last: { seq: 7, authorKind: "agent", author: row(0).session, text: "Ready", createdAt: now },
      agents: [{ ...row(0).agents[0], watch }],
    };
    const hidden = { ...row(1), title: "Build quiet", hidden: true, mine: true };
    const other = { ...row(0, "cedar"), title: "Build other" };
    const ours = { ...row(1, "cedar"), title: "Build next", mine: true };
    await call("budget.snapshot", { chats: [first, hidden] });
    for (const chat of [other, ours]) {
      sql.run("UPDATE chat SET json=?,title=?,mine=? WHERE station=? AND id=?", [JSON.stringify(chat), chat.title, +chat.mine, workspace + "/cedar", chat.id]);
    }
    const read = async (id, subscribe) => (await call("core.wire", { msg: { id, subscribe } })).ok.value;
    const ids = value => listItems(value).map(item => item.id);
    const visible = await read(410, listTopic);
    assert.deepEqual(ids(visible), [first.id, other.id, ours.id]);
    assert.deepEqual(ids(await read(411, { ...listTopic, mine: true })), [first.id, ours.id]);
    assert.equal(listItems(visible)[0].watch, undefined);
    assert.deepEqual(ids(await read(412, { ...listTopic, watching: true })), [first.id]);
    const details = await read(413, { topic: "chatRow", station, session: first.session });
    assert.equal(details.watch?.text, "监控中：CI");
    assert.deepEqual(ids(await read(414, { ...listTopic, hidden: true })), [hidden.id]);
    const results = await read(415, { topic: "chatSearch", scope: workspace, query: "Build" });
    assert.deepEqual(results.items.map(item => [item.id, item.hidden ?? false]).sort(), [
      [other.id, false], [ours.id, false], [first.id, false], [hidden.id, true],
    ], "a hidden chat is marked in search");
    assert.deepEqual(listItems(visible).map(item => [item.title, item.unread]), [["Build first", true], ["Build other", false], ["Build next", false]]);
    await call("budget.snapshot", { chats: [{ ...first, unread: false }, { ...hidden, unread: true, lastActiveAt: now + 1 }] });
    assert.deepEqual(ids(await read(416, listTopic)), [first.id, other.id, ours.id]);
    assert.deepEqual(ids(await read(417, { ...listTopic, hidden: true })), [hidden.id]);
    await call("budget.snapshot", { chats: [{ ...first, unread: false }, { ...hidden, hidden: false, lastActiveAt: now + 1 }] });
    const restored = await read(418, listTopic);
    assert.deepEqual(ids(restored), [hidden.id, first.id, other.id, ours.id]);
    assert.equal(listItems(restored)[1].unread, false);
    assert.deepEqual(ids(await read(419, { ...listTopic, hidden: true })), []);
  } finally { sql.close(); }
});

test("chat days follow the device's midnight and sort newest first", async () => {
  const { sql, row, call } = await listFixture("list-civil-days", ["maple"], 5, 20);
  try {
    const day = 86400000;
    const offset = 480 * 60000;
    const midnight = Math.floor((now + offset) / day) * day - offset;
    const times = [midnight - 1000, midnight - 2 * day - 1000, midnight + Math.floor((now - midnight) / 2), midnight - day + 1000, midnight - 3 * day - 1000];
    for (const [i, at] of times.entries()) {
      const chat = { ...row(i), lastActiveAt: at };
      sql.run("UPDATE chat SET json=?,last_active=? WHERE station=? AND id=?", [JSON.stringify(chat), at, station, chat.id]);
    }
    await call("budget.open", { workspace, station, sub: "s1", email, openAccount: true, offsetMin: 480, startMs: now });
    const { ok } = await call("core.wire", { msg: { id: 420, subscribe: listTopic } });
    assert.deepEqual(ok.value.days.map(group => [group.daysAgo, group.items.map(item => item.id)]), [
      [0, [row(2).id]], [1, [row(0).id, row(3).id]], [3, [row(1).id]], [4, [row(4).id]],
    ]);
    assert.ok(ok.value.days.every(group => group.at === undefined));
    assert.equal(ok.value.me, undefined);
  } finally { sql.close(); }
});

test("opened chats order failures, needs, running, ended and archived, then newest within each", async () => {
  const { sql, row, call } = await listFixture("opened-priority", ["maple"], 1, 10);
  try {
    const opened = [
      ["arch-old", "archived"], ["done-noted", "done"], ["idle-old", "idle"], ["run-old", "running"],
      ["need", "need"], ["failed", "failed"], ["done-bare", "done"], ["run-new", "running"],
      ["idle-new", "idle"], ["arch-new", "archived"],
    ];
    const put = sql.raw.prepare("INSERT INTO chat(station,archived,archived_mark,id,ord,session,title,json) VALUES (?,?,?,?,?,?,?,?)");
    for (const [ord, [id, state]] of opened.entries()) {
      const archived = Number(state === "archived");
      const turn = { kind: "message", outcome: "completed", declared: "final", ending: "all_done", startedAt: 1, endedAt: 2 };
      const agent = { key: "a-" + id, runtime: "claude", process: state === "running" ? "running" : "cold", pending: 0 };
      if (state === "done") agent.lastTurn = { ...turn, ...(id === "done-noted" && { need: "补齐单测" }) };
      if (state === "need") agent.lastTurn = { ...turn, declared: "block", ending: "need_help", need: "确认方案" };
      if (state === "failed") agent.lastTurn = { ...turn, outcome: "failed", detail: "auth: 401", declared: null, ending: null };
      put.run(station, archived, archived, id, ord, id, id, JSON.stringify({ id, session: id, title: id, unread: state === "done", agents: [agent] }));
    }
    const chat = row(0);
    sql.run("UPDATE chat SET json=? WHERE station=? AND id=?", [
      JSON.stringify({ ...chat, opened: opened.map(([session]) => ({ session, led: true })) }), station, chat.id,
    ]);
    const { ok } = await call("core.wire", { msg: { id: 423, subscribe: { topic: "chat", station, thread: chat.thread } } });
    const rows = ok.value.opened;
    assert.deepEqual(rows.map(r => r.session), ["failed", "need", "run-new", "run-old", "idle-new", "done-bare", "idle-old", "done-noted", "arch-new", "arch-old"]);
    const byId = new Map(rows.map(r => [r.session, r]));
    assert.equal(byId.get("done-noted").stateLead, "done");
    assert.match(byId.get("done-noted").stateText, /补齐单测/);
    assert.deepEqual([byId.get("done-bare").stateLead, byId.get("done-bare").stateText], ["done", "已完成"]);
    const originals = sql.all("SELECT json_extract(json,'$.unread') FROM chat WHERE station=? AND id IN ('done-noted','done-bare')", [station]);
    assert.deepEqual(originals, [[1], [1]], "reading the parent preserves both unread flags");
  } finally { sql.close(); }
});

test("workspace attention keeps hidden decisions, failures and unread rows whatever the badge counts", async () => {
  const { sql, row, call } = await listFixture("attention-badge", ["maple"], 0, 20);
  try {
    const make = (id, i, fields = {}) => {
      const base = row(i);
      return { ...base, id, session: id, title: id, lastActiveAt: now - i * 1000, ...fields };
    };
    const decision = (id, i, type, assignee = email) => {
      const r = make(id, i);
      const message = { seq: 5 + i, authorKind: "agent", author: id, text: "**" + id + "** 要合吗？\n细节", createdAt: now };
      return { ...r, decision: { seq: message.seq, message, card: { type, assignee, options: [{ label: "合" }], ...(type === "login" && { login: "L1" }) } } };
    };
    const failure = (id, i, endedAt, unread) => {
      const r = make(id, i, { mine: true, unread });
      return { ...r, agents: [{ ...r.agents[0], lastTurn: { kind: "message", outcome: "failed", detail: "auth: 401", startedAt: endedAt, endedAt } }] };
    };
    const update = async chats => {
      assert.ok(Object.hasOwn(await call("budget.snapshot", { chats }), "ok"));
    };
    const send = async msg => (await call("core.wire", { msg })).ok;
    const marks = { topic: "workspaceMarks" };
    const hidden = { ...decision("hidden", 3, "options"), mine: true, unread: true, hidden: true };
    const login = decision("login", 4, "login");
    const ignored = decision("other-assignee", 6, "options", "bo@example.com");
    const first = failure("new", 1, 1, true);
    const second = failure("old", 2, 1, false);
    const unread = (id, i, authorKind, mine) => make(id, i, { mine, unread: true, last: { seq: 30, authorKind } });
    const ordinary = [unread("person", 5, "person", true), unread("agent", 7, "agent", true), unread("others", 0, "person", false)];
    const base = [login, hidden, ignored, ...ordinary];
    await call("budget.link", { station, state: "online" });
    let nextId = 430;
    const read = async () => {
      const id = nextId++;
      const response = await send({ id, subscribe: marks });
      await send({ id, unsubscribe: true });
      assert.ok(response.value, JSON.stringify(response));
      return response.value;
    };
    const attention = value => value.workspaces[workspace].items.map(i => [i.kind, i.session, i.seq ?? null]);
    assert.deepEqual(attention(await read()), []);
    await update([first, second, ...base]);
    let state = await read();
    assert.deepEqual(attention(state), [
      ["wait", "login", 9], ["alert", "new", null], ["alert", "old", null],
      ["wait", "hidden", 8], ["done", "person", 30], ["done", "agent", 30],
    ], "the committed rows determine the attention order");
    assert.equal(state.badge, attention(state).length);
    const ws = state.workspaces[workspace];
    assert.deepEqual([ws.alert, ws.wait, ws.badge, ws.mineTone], [2, 2, 6, "alert"]);
    const loginItem = ws.items.find(i => i.session === "login");
    assert.equal(ws.items.find(i => i.session === "hidden")?.what, "hidden 要合吗？");
    assert.deepEqual([loginItem.login, loginItem.what, loginItem.stationName], ["L1", "需要你登录", "maple"]);
    const visible = (await send({ id: 499, subscribe: listTopic })).value;
    assert.ok(!listItems(visible).some(i => i.id === "hidden"), "hidden decisions stay off the normal list");
    const old = ws.items.find(i => i.session === "old").failure;
    assert.equal(old, station + "/old@1");
    const prefs = async (id, params) => {
      assert.equal((await send({ id, call: "prefs.set", params })).ok, null);
      state = await read();
    };
    await prefs(497, { failsGone: { [workspace]: [old] }, badgeKinds: { done: false } });
    assert.deepEqual(attention(state).map(i => i[1]), ["login", "new", "hidden", "person", "agent"]);
    assert.equal(state.badge, 4);
    await update([first, failure("old", 0, 2, false), ...base]);
    state = await read();
    assert.deepEqual(attention(state).map(i => i[1]), ["login", "old", "new", "hidden", "person", "agent"]);
    await update([first, make("old", 0, { mine: true }), ...base]);
    state = await read();
    assert.deepEqual(attention(state).map(i => i[1]), ["login", "new", "hidden", "person", "agent"]);
    // (the badge not counting what went wrong or unread: the app icon's number alone; the inbox still lists them, marks.ts)
    await prefs(498, { badgeKinds: { on: true, wait: true, failed: false, done: false, message: false, services: true } });
    assert.deepEqual(attention(state).map(i => i[1]), ["login", "new", "hidden", "person", "agent"]);
    assert.equal(state.badge, 2);

    const blocked = { ...decision("blocked", 0, "options"), mine: true, unread: true };
    const oldCard = decision("dismissed", 1, "options");
    const dismissed = { ...oldCard, decision: { ...oldCard.decision, dismissed: true } };
    const cleared = [first, second, hidden, ...ordinary].map((r, i) => make(r.id, i + 8));
    await update([...cleared, blocked, dismissed, login, ignored]);
    state = await read();
    const compact = (await send({ id: 496, subscribe: listTopic })).value;
    const item = id => listItems(compact).find(r => r.id === id);
    const whole = async (id, session) => (await send({ id, subscribe: { topic: "chatRow", station, session } })).value;
    const blockedPage = await whole(495, blocked.session);
    const dismissedPage = await whole(494, dismissed.session);
    assert.deepEqual([item("blocked")?.tone, item("blocked")?.stateText, item("blocked")?.decision, blockedPage?.decision?.text],
      ["wait", "待处理 · blocked 要合吗？", undefined, "待处理 · blocked 要合吗？"]);
    assert.deepEqual([item("dismissed")?.tone, dismissedPage?.decision?.dismissed, dismissedPage?.decision?.text],
      [undefined, true, undefined]);
    const pending = state.workspaces[workspace];
    assert.deepEqual([pending.wait, pending.alert, pending.label, pending.tone, pending.mineTone, pending.watchingTone],
      [2, 0, "2 个待你处理", "wait", "wait", undefined]);
    assert.deepEqual(attention(state), [["wait", "login", 9], ["wait", "blocked", 5]]);
    assert.deepEqual([state.badge, pending.badge, pending.items[1].what], [2, 2, "blocked 要合吗？"]);
  } finally { sql.close(); }
});

test("a completed chat owns its files and opens the exact occurrence of the same photo", async () => {
  const { sql, row, call } = await listFixture("chat-file-occurrences", ["maple"], 1, 10);
  try {
    const thread = 1;
    const session = "maple-0";
    // (its thread names its agent as a station does, `{ session }`: views.ts `members`)
    const threadDoc = { id: thread, surface: "chat", last: 3, sessions: [{ thread, session }] };
    sql.run("INSERT INTO thread(station,id,listed,last,json) VALUES (?,?,1,3,?)", [station, thread, JSON.stringify(threadDoc)]);
    const raw = row(0);
    const done = { kind: "message", declared: "final", ending: "all_done", outcome: "completed", startedAt: now - 55000, endedAt: now - 50000 };
    const agents = [{ ...raw.agents[0], process: "cold", running: false, lastTurn: done }];
    sql.run("UPDATE chat SET json=? WHERE station=? AND id=?", [JSON.stringify({ ...raw, agents, thread }), station, session]);
    const photo = { name: "photo.png", path: "ws/k/photo.png", size: 1 };
    const put = (n, authorKind, text, fields = {}) => sql.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,?,?)", [
      station, thread, n, JSON.stringify({ thread, n, kind: "message", ts: n + ".0", at: now - 60000 + n * 1000, authorKind, author: authorKind === "person" ? email : session, text, ...fields }),
    ]);
    put(1, "person", "", { attachments: [photo] });
    put(2, "person", ".", { attachments: [photo], quotes: [{ author: "Ana", text: "photo.png", comment: "", ts: "1.0", file: "photo.png" }] });
    put(3, "agent", "好了", { declared: "final", ending: "all_done" });
    sql.run("INSERT INTO outbox(station,thread,json) VALUES (?,?,?)", [station, thread, JSON.stringify([{ id: "sent-1", seq: 2, state: "sent", text: ".", after: 1 }])]);
    const read = async (id, topic, fields = {}) => (await call("core.wire", { msg: { id, subscribe: { topic, station, thread, ...fields } } })).ok.value;
    const chat = await read(482, "chat");
    assert.deepEqual(chat.messages.map(m => m.attachments.map(f => f.owner)), [[session], [session], []]);
    assert.deepEqual([chat.archivable, chat.stateText, chat.stateLead, chat.stateRest, chat.archiveOffered], [true, "已完成", "done", "", undefined]);
    assert.ok(chat.messages.every(m => m.archive === undefined && m.archiveCheck === undefined));
    assert.equal(chat.messages[1].outgoing, "sent-1");
    for (const [id, at, index, neighbor, other] of [[483, "m:1.0/f", 0, "afterAt", "o:sent-1/q:0"], [484, "o:sent-1/q:0", 1, "beforeAt", "m:1.0/f"]]) {
      const near = await read(id, "imageNear", { path: photo.path, at });
      assert.deepEqual([near.count, near.index, near[neighbor]], [2, index, other]);
    }
  } finally { sql.close(); }
});

test("made chat rows keep swipe archive across chat states and defer confirmation to the menu", async () => {
  const { sql, row, call } = await listFixture("swipe-states", ["maple"], 10, 20);
  try {
    const lastTurn = { kind: "message", declared: "final", ending: "all_done", outcome: "completed", startedAt: 1, endedAt: 1 };
    const states = [
      { row: { unread: true }, agent: { lastTurn } },
      { row: { pinned: 5 }, agent: { lastTurn } },
      { row: { archiveReminderDismissed: true }, agent: { lastTurn } },
      { row: { archiveReviewed: true, archiveRecommended: false }, agent: { lastTurn } },
      { agent: { process: "running" } },
      { agent: { lastTurn: { kind: "message", outcome: "failed", startedAt: 1, endedAt: 2 } } },
      { agent: { watch: { names: ["CI"], since: 1, at: 2 } } },
      { row: { decision: { seq: 3, card: { type: "options", assignee: email, options: [{ label: "Proceed" }] } } } },
      { row: { pending: true } },
      { row: { agents: [] } },
    ];
    await call("budget.link", { station, state: "online" });
    for (const [i, state] of states.entries()) {
      const original = row(i);
      const value = { ...original, creator: { email, name: "Lin" }, agents: [{ ...original.agents[0], ...state.agent }], ...state.row };
      sql.run("UPDATE chat SET json=?, unread=?, pinned_at=? WHERE station=? AND id=?", [JSON.stringify(value), state.row?.unread ? 1 : 0, state.row?.pinned ?? null, station, original.id]);
    }
    const read = async (id, subscribe) => (await call("core.wire", { msg: { id, subscribe } })).ok.value;
    const online = listItems(await read(485, listTopic));
    const flags = x => [x.swipeArchive ?? false, x.archivable ?? false, x.swipeAsk];
    for (const [i] of states.entries()) {
      const item = online.find(x => x.id === row(i).id);
      assert.ok(item, row(i).id);
      assert.deepEqual(flags(item), [i !== 8, false, undefined], row(i).id);
    }
    const asks = {};
    let openMenu;
    for (const [i] of states.entries()) {
      const whole = await read(520 + i, { topic: "chatRow", station, session: row(i).session });
      if (whole?.swipeAsk) asks[i] = whole.swipeAsk;
      if (i === 4) openMenu = whole;
    }
    assert.deepEqual(asks, {
      4: "此对话正在进行中。归档后，agent 完成当前回复即停止，等待中的任务也会停止。",
      6: "「CI」仍在监控。归档会停止监控。",
    });
    await call("budget.link", { station, state: "offline" });
    const { ok: updates } = await call("budget.advance", { ms: 0 });
    const held = await read(486, listTopic);
    assert.ok(held.stations[0].offline);
    for (const item of online.filter(x => !x.pending)) {
      const offline = await read(600 + states.length + Number(item.id.split("-").at(-1)), { topic: "chatRow", station, session: item.session });
      assert.equal(offline.swipeArchive, undefined, item.id + " loses its archive action while offline");
    }
    const menuUpdates = updates.filter(f => f.id === 524);
    assert.equal(menuUpdates.length, 1, "the already opened menu also responds to the station going offline");
    const update = menuUpdates[0];
    const menu = update.value ?? (await call("collections.applyKeyed", { value: openMenu, ops: update.delta })).ok;
    assert.deepEqual([menu.swipeArchive, menu.swipeAsk], [undefined, undefined]);
  } finally { sql.close(); }
});

test("the Slack thread itself uses its title and two messages in the chat topic", async () => {
  const { sql, row, call } = await listFixture("slack-thread-content", ["maple"], 1, 10);
  try {
    const thread = 3;
    const chat = row(0);
    const surface = "slack:T1";
    const title = "部署挂了";
    const threadDoc = { id: thread, surface, channel: "C1", channelName: "ops", firstText: "<@U0BOT> " + title, last: 2, sessions: [chat.session] };
    sql.run("INSERT INTO thread(station,id,listed,last,surface,json) VALUES (?,?,1,2,?,?)", [station, thread, surface, JSON.stringify(threadDoc)]);
    sql.run("UPDATE chat SET thread=?, title=?, json=? WHERE station=? AND id=?", [thread, title, JSON.stringify({ ...chat, thread, title }), station, chat.id]);
    for (const [i, text] of [threadDoc.firstText, "在看"].entries()) {
      const n = i + 1;
      sql.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,?,?)", [station, thread, n, JSON.stringify({ thread, n, kind: "message", authorKind: "person", author: "U111", at: now + i, text })]);
    }
    const { ok } = await call("core.wire", { msg: { id: 530, subscribe: { topic: "chat", station, thread } } });
    const view = ok.value;
    assert.deepEqual([view.title, view.thread.surface, view.messages.length, view.me], [title, surface, 2, { id: email, email }], "the Slack thread exposes its mounted viewer");
    assert.deepEqual(view.messages.map(m => m.seq), [1, 2]);
  } finally { sql.close(); }
});

test("a Slack letter goes to the letters page while bot messages keep their name", async () => {
  const { sql, row, call } = await listFixture("slack-letter-and-bot", ["maple"], 1, 10);
  try {
    const source = row(0);
    const bot = "U0BOT";
    const name = "Build Bot";
    const connect = "bot";
    const { thread, session } = source;
    const surface = "ember";
    const channel = "C1";
    const dest = channel + "/1.0";
    const title = "<@" + bot + "> 看看发布";
    const url = "https://example.com/o/ws/maple/release";
    const words = "请核对 <@" + bot + "> 的构建";
    const letterText = "来自 [" + title + "](" + url + ")：\n\n" + words;
    const doc = { id: thread, surface, sessions: [{ session }], last: 1, lettersLast: 1 };
    const slackDoc = { id: 99, surface: "slack:T1", channel, threadTs: "1.0", sessions: [{ session }] };
    sql.run("INSERT INTO thread(station,id,listed,last,surface,first_member,json) VALUES (?,?,1,1,?,?,?)", [station, thread, surface, session, JSON.stringify(doc)]);
    sql.run("UPDATE chat SET json=? WHERE station=? AND id=?", [JSON.stringify({ ...source, connect, agents: source.agents.map(a => ({ ...a, connect })) }), station, source.id]);
    await call("budget.session", { key: session, value: { session: { key: session, connect, runtime: "claude" }, threads: [slackDoc], turns: [] } });
    await call("budget.stationEvent", { event: "overview", body: { connects: [
      { id: connect, name: "@" + name, kind: "slack", enabled: true, connection: { state: "connected", botUserId: bot, workspace: { teamId: "T1", botUserId: bot } } },
    ] } });
    sql.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,1,?)", [station, thread, JSON.stringify({
      kind: "message", thread, n: 1, at: now - 1000, authorKind: "person", author: email, text: "开始吧",
    })]);
    sql.run("INSERT INTO letter(station,thread,n,json) VALUES (?,?,1,?)", [station, thread, JSON.stringify({
      kind: "message", thread, n: 1, at: now, authorKind: "agent", author: "other-agent",
      ts: "l1", text: letterText, letter: { way: "in", title, link: url },
    })]);
    const put = sql.raw.prepare("INSERT INTO slack_said (station,session,i,k,out,user,at,dest,text,failed) VALUES (?,?,?,0,0,?,?,?,?,0)");
    put.run(station, session, 0, title, now, dest, letterText);
    put.run(station, session, 1, "<@" + bot + ">", now + 1000, dest, "收到，等 <@" + bot + "> 确认");
    const read = async (id, topic) => (await call("core.wire", { msg: { id, subscribe: { topic, station, thread } } })).ok.value;
    const view = await read(532, "chat");
    assert.deepEqual(view.messages.map(message => message.text), ["开始吧"]);
    const elsewhere = [...view.elsewhere, ...view.messages.flatMap(message => message.elsewhere ?? [])];
    assert.deepEqual(elsewhere.map(message => [message.by.name, message.text]), [[name, "收到，等 @" + name + " 确认"]], "the legacy letter is not a Slack message and the bot has its name");
    const letters = await read(533, "chatLetters");
    assert.equal(letters.chats[0].title, "看看发布");
    assert.deepEqual(letters.chats[0].letters.map(letter => [letter.by.name, letter.text]), [
      ["「看看发布」的 agent", "请核对 @" + name + " 的构建"],
    ], "the letters page gives the bot its display name");
  } finally { sql.close(); }
});

test("a session page becomes its linked chat on the same subscription", async () => {
  const { sql, row, call } = await listFixture("from-session-to-thread", ["maple"], 1, 10);
  try {
    const listed = { ...row(0), title: "修构建", thread: null, connect: "c1",
      origin: { teamName: "Example", channel: "C1", channelName: "ops", threadTs: "1.2" } };
    const { session } = listed;
    const thread = 7;
    const read = async (id, subscribe) => (await call("core.wire", { msg: { id, subscribe } })).ok.value;
    const target = { topic: "chat", station, session };
    await call("budget.snapshot", { chats: [listed] });
    const detail = archivedAt => ({ key: session, value: { session: { key: session, runtime: "claude", connect: "c1", archivedAt }, turns: [{ id: "t1" }], threads: [] } });
    await call("budget.stationEvent", { event: "overview", body: {
      connects: [{ id: "c1", type: "slack", kind: "slack", name: "Slack", enabled: true, mode: "multi-session", requireMention: true,
        bind: { runtime: "claude" }, connection: { state: "connected", workspace: { team: "Example", teamId: "T1",
          url: "https://example.slack.com/", botUserId: "U0BOT", botName: "Bot" } } }],
      profiles: [], counts: { sessions: 1, running: 0 },
    } });
    await call("budget.session", detail(null));
    const page = await read(540, target);
    assert.deepEqual([page.thread ?? null, page.messages, page.outbox, page.more, page.title], [null, [], [], false, listed.title]);
    assert.deepEqual(page.me, { id: email, email });
    assert.deepEqual(page.agents.map(a => [a.session.key, a.status, a.turns, a.threads]), [[session, "idle", undefined, undefined]]);
    assert.deepEqual([page.agents[0].connect?.name, page.place, page.slackUrl, page.slackApp, page.feishuUrl, page.noChat],
      ["Slack", "#ops", "https://example.slack.com/archives/C1/p12", "slack://channel?team=T1&id=C1&message=1.2", undefined, undefined],
      "a session page shows its Slack place and deep links");
    for (const [id, archivedAt] of [[548, 42], [549, null]]) {
      await call("budget.session", detail(archivedAt));
      const shown = await read(id, target);
      assert.deepEqual([shown.archived, shown.noChat], [archivedAt !== null, undefined]);
    }
    const doc = { id: thread, title: listed.title, surface: "ember", last: 1, sessions: [{ session }] };
    sql.run("INSERT INTO thread(station,id,listed,last,surface,first_member,json) VALUES (?,?,1,1,'ember',?,?)", [station, thread, session, JSON.stringify(doc)]);
    sql.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,1,?)", [station, thread, JSON.stringify({
      thread, n: 1, kind: "message", authorKind: "person", author: email, at: now, text: "开始吧",
    })]);
    await call("budget.snapshot", { chats: [{ ...listed, thread }] });
    const frames = (await call("budget.advance", { ms: 0 })).ok;
    const frame = frames.find(f => f.id === 540);
    assert.ok(frame, "the same session subscription is told of its new thread");
    const full = frame.value ?? await rpc("collections.applyKeyed", { value: page, ops: frame.delta });
    assert.deepEqual([full.thread.id, full.title, full.messages.map(m => m.text), full.agents[0].session.key], [thread, listed.title, ["开始吧"], session]);
  } finally { sql.close(); }
});

test("a Slack post splits consecutive identical failures into two notices", async () => {
  const { sql, row, call } = await listFixture("fold-failure-around-slack", ["maple"], 1, 10);
  try {
    const listed = row(0);
    const { thread, session } = listed;
    const doc = { id: thread, title: "修构建", surface: "ember", sessions: [{ session }], last: 4 };
    sql.run("INSERT INTO thread(station,id,listed,last,surface,first_member,json) VALUES (?,?,1,4,'ember',?,?)", [station, thread, session, JSON.stringify(doc)]);
    await call("budget.session", { key: session, value: { session: { key: session, connect: "slack-connect", runtime: "claude" }, threads: [], turns: [] } });
    for (let seq = 1; seq <= 4; seq++) {
      sql.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,?,?)", [station, thread, seq, JSON.stringify({
        thread, n: seq, kind: "message", authorKind: "ember", author: "station", at: now + seq * 1000,
        text: "⚠️ 与模型服务的连接中断，回复即可重试",
      })]);
    }
    const put = sql.raw.prepare("INSERT INTO slack_said (station,session,i,k,out,at,dest,text,failed) VALUES (?,?,?,0,1,?,?,?,0)");
    put.run(station, session, 0, now + 2500, "C1/1.0", "连不上了");
    put.run(station, session, 1, now + 4500, "C1/1.0", "还是连不上");
    const frame = (await call("core.wire", { msg: { id: 541, subscribe: { topic: "chat", station, thread } } })).ok;
    assert.deepEqual(frame.value.messages.map(m => [m.seq, m.notice.count, m.notice.lastSeq, m.elsewhere?.map(s => s.text)]), [
      [1, 2, 2, ["连不上了"]], [3, 2, 4, ["还是连不上"]],
    ]);
  } finally { sql.close(); }
});

test("the chat list keeps same-named rows and roster marks scoped to their station", async () => {
  const places = ["maple", "cedar", "pine"];
  const { sql, row, call } = await listFixture("three-station-list", places, 1, 10);
  try {
    const read = async id => (await call("core.wire", { msg: { id, subscribe: listTopic } })).ok.value;
    const address = name => workspace + "/" + name;
    const remake = (index, name, doc) => sql.run("UPDATE chat SET id=?,session=?,json=? WHERE station=? AND id=?", [
      doc.id, doc.session, JSON.stringify(doc), address(name), row(index, name).id,
    ]);
    remake(0, "maple", { ...row(0), id: "same", session: "same" });
    remake(0, "cedar", { ...row(0, "cedar"), id: "same", session: "same" });
    sql.run("DELETE FROM chat WHERE station=?", [address("pine")]);
    const first = { ...row(0), id: "slack", session: "slack", thread: 9, title: "Slack",
      origin: { teamName: "Example", channel: "C1", channelName: "ops", threadTs: "1.0" }, connect: "c1",
      lastActiveAt: now - 200_000,
    };
    sql.run("INSERT INTO chat(station,archived,id,ord,thread,session,last_active,json) VALUES (?,0,?,2,?,?,?,?)",
      [station, first.id, first.thread, first.session, first.lastActiveAt, JSON.stringify(first)]);
    for (const name of places.slice(0, 2)) await call("budget.link", { station: address(name), state: "online" });
    await call("budget.link", { station: address("pine"), state: "offline" });
    const online = await read(545);
    assert.deepEqual(listItems(online).map(x => [x.id, x.station]), [["same", station], ["same", address("cedar")], ["slack", station]]);
    assert.equal(listItems(online)[2].agents[0].key, undefined, "compact rows leave out agent keys");
    const roster = { id: workspace, role: "owner", stations: places.map(id => ({
      id, name: id, ...(id === "cedar" ? { emoji: "🍎", icon: "glyph:apple" } : {}),
    })) };
    sql.run("UPDATE workspace SET json=? WHERE id=?", [JSON.stringify(roster), workspace]);
    const marked = await read(546);
    assert.deepEqual(listItems(marked).map(x => [x.stationEmoji, x.stationIcon]), [[undefined, undefined], ["🍎", "glyph:apple"], [undefined, undefined]]);
  } finally { sql.close(); }
});

test("drawing a chat and its neighboring views leaves all shared source records unchanged", async () => {
  const { sql, row, call } = await listFixture("immutable-view-inputs", ["maple"], 1, 10);
  try {
    const listed = row(0);
    const { thread, session } = listed;
    const doc = { id: thread, title: "Shared records", surface: "ember", sessions: [{ session }], last: 60 };
    sql.run("INSERT INTO thread(station,id,listed,last,surface,first_member,json) VALUES (?,?,1,60,'ember',?,?)", [station, thread, session, JSON.stringify(doc)]);
    for (let seq = 1; seq <= 60; seq++) {
      const held = { n: seq, kind: "message", authorKind: seq % 2 ? "person" : "agent", author: seq % 2 ? email : session,
        thread, at: now + seq, text: seq % 3 ? "Words " + seq : "## Notes\n\n- Item " + seq };
      if (seq % 5 === 0) held.attachments = [{ name: "report.txt", path: "/work/report.txt", size: seq }];
      if (seq % 7 === 0) held.quotes = [{ author: "Viewer", text: "Source", role: "person", ts: "1" }];
      sql.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,?,?)", [station, thread, seq, JSON.stringify(held)]);
    }
    const connect = { id: "c1", kind: "slack", name: "Shared", enabled: true, mode: "multi-session", requireMention: true, bind: { runtime: "claude" },
      connection: { state: "no_tokens" }, slack: { appToken: "", botToken: "" } };
    await call("budget.stationEvent", { event: "overview", body: { connects: [connect], counts: { running: 0, sessions: 1 }, profiles: [] } });
    await call("budget.session", { key: session, value: { session: { key: session, connect: "c1", runtime: "claude" }, threads: [doc], turns: [] } });
    sql.run("INSERT INTO outbox(station,thread,json) VALUES (?,?,?)", [station, thread, JSON.stringify([{ id: "future", clientKey: "future", queued: true, state: "sending", text: "Waiting", createdAt: now }])]);
    const statements = [
      "SELECT json FROM entry ORDER BY n",
      "SELECT json FROM thread ORDER BY id",
      "SELECT json FROM chat ORDER BY id",
      "SELECT json FROM outbox ORDER BY thread",
      "SELECT json FROM workspace ORDER BY id",
      "SELECT json FROM station WHERE kind='overview'",
      "SELECT summary,detail FROM session ORDER BY key",
    ];
    const inputs = () => statements.map(q => sql.all(q));
    const before = inputs();
    const topics = [
      { topic: "chat", station, thread },
      listTopic,
      { topic: "stations", scope: workspace },
      { topic: "connects", scope: workspace },
      { topic: "connect", scope: workspace, station, id: connect.id },
      { topic: "connectCandidates", scope: workspace, station, id: connect.id },
      { topic: "overview", station },
      { topic: "sessions", station },
      { topic: "host", station },
    ];
    const values = [];
    for (const [i, subscribe] of topics.entries()) {
      const frame = (await call("core.wire", { msg: { id: 560 + i, subscribe } })).ok;
      assert.ok(!frame?.error, JSON.stringify(frame));
      values.push(frame?.value);
    }
    assert.ok(values[0].messages.length > 0);
    assert.equal(values[0].outbox[0].id, "future");
    assert.deepEqual(inputs(), before, "the views leave the shared persisted JSON byte-for-byte unchanged");
    const again = (await call("core.wire", { msg: { id: 570, subscribe: topics[0] } })).ok.value;
    assert.deepEqual(again, values[0], "interleaving other views leaves the held page unchanged");
  } finally { sql.close(); }
});

test("chat list, row, and watch agree on the station's Slack author", async () => {
  const places = ["maple", "cedar"];
  const { sql, row, call } = await listFixture("watch-slack-author", places, 1, 10);
  try {
    for (const place of places) {
      const address = workspace + "/" + place;
      sql.run("INSERT INTO list(station,list) VALUES (?,'chats')", [address]);
      const record = row(0, place);
      record.last = { authorKind: "person", author: "U123", seq: 2, text: "hello", createdAt: now };
      sql.run("UPDATE chat SET json=? WHERE station=? AND id=?", [JSON.stringify(record), address, record.id]);
    }
    await call("budget.link", { station, state: "online" });
    await call("budget.stationEvent", { event: "overview", body: { online: true, counts: { running: 0 }, slackUsers: ["U123"] } });
    const list = (await call("budget.listTick", { topic: listTopic, now, first: true })).ok.value;
    for (const [i, place] of places.entries()) {
      const address = workspace + "/" + place;
      const { session } = row(0, place);
      const one = async (id, topic) =>
        (await call("core.wire", { msg: { id, subscribe: { topic, station: address, session } } })).ok.value;
      const item = await one(157 + 2 * i, "chatRow");
      const watch = await one(158 + 2 * i, "chatWatch");
      const listed = listItems(list).find(item => item.station === address && item.session === session);
      assert.equal(watch.exists, true);
      const mine = place === "maple";
      assert.deepEqual([listed.last.by.mine, item.last.by.mine, watch.lastMine], [mine, mine, mine], address);
    }
  } finally { sql.close(); }
});

test("a failed agent gives its reason on the compact chat list", async () => {
  const { sql, row, call } = await listFixture("listed-failure-reason", ["maple"], 1, 10);
  try {
    // (a chat of the viewer's: a failure is told to whoever takes part in and started it, decisions.ts attention)
    const record = { ...row(0, "maple"), mine: true };
    record.agents[0].lastTurn = { outcome: "failed", detail: "auth: 401", startedAt: 1, endedAt: 2 };
    sql.run("UPDATE chat SET json=? WHERE station=? AND id=?", [JSON.stringify(record), station, record.id]);
    const list = (await call("budget.listTick", { topic: listTopic, now, first: true })).ok.value;
    const item = listItems(list)[0];
    assert.deepEqual([item.state, item.tone, item.stateText], ["failed", "alert", "出错：账号认证失败"]);
  } finally { sql.close(); }
});

test("an open chatWatch follows additions and removals of its station's Slack viewer IDs", async () => {
  const { sql, row, call } = await listFixture("watch-slack-viewer", ["maple"], 1, 10);
  try {
    sql.run("INSERT INTO list(station,list) VALUES (?,'chats')", [station]);
    await call("budget.link", { station, state: "online" });
    const publish = slackUsers => call("budget.stationEvent", {
      event: "overview", body: { online: true, counts: { running: 0 }, slackUsers },
    });
    await publish([]);
    const record = row(0, "maple");
    record.last = { authorKind: "person", author: "U123", seq: 2, text: "hello", createdAt: now };
    sql.run("UPDATE chat SET json=? WHERE station=? AND id=?", [JSON.stringify(record), station, record.id]);
    const watch = { topic: "chatWatch", station, session: record.session };
    let held = (await call("core.wire", { msg: { id: 157, subscribe: watch } })).ok.value;
    assert.equal(held.lastMine, false);
    for (const [slackUsers, mine] of [[["U123"], true], [[], false]]) {
      const { ok: frames } = await publish(slackUsers);
      frames.push(...(await call("budget.advance", { ms: 1000 })).ok);
      const updates = frames.filter(frame => frame.id === 157);
      assert.equal(updates.length, 1, "the open watch receives one update after the station's Slack IDs change");
      const update = updates[0];
      held = update.value ?? await rpc("collections.applyKeyed", { value: held, ops: update.delta });
      assert.equal(held.lastMine, mine);
    }
  } finally { sql.close(); }
});

test("a connect links each session to its newest listed thread, including Slack threads", async () => {
  const { sql, call } = await listFixture("connect-listed-thread", ["maple"], 1, 10);
  try {
    const connect = { id: "slack-link", kind: "slack", name: "Team bot", enabled: true, mode: "multi-session", requireMention: true,
      bind: { runtime: "claude" }, connection: { state: "connected" }, sessions: 1, session: "joined", slack: { botToken: "", appToken: "" } };
    const session = { key: "joined", runtime: "claude", connect: connect.id, process: "running", lastActiveAt: now };
    const thread = (id, at) => ({
      id, surface: "slack", channel: "C1", threadTs: String(id), last: 0, read: 0, createdAt: at, sortAt: at,
      sessions: [{ session: "another", thread: id, joinedAt: at }, { session: session.key, thread: id, joinedAt: at + 1 }],
    });
    sql.run("INSERT OR IGNORE INTO list(station,list) VALUES (?,'sessions')", [station]);
    await call("budget.snapshot", {
      sessions: [session],
      threads: [
        thread(101, now - 1000),
        thread(102, now - 1000),
        { ...thread(103, now - 2000), sortAt: now - 1000 },
        thread(104, now - 2000),
      ],
    });
    await call("budget.stationEvent", { station, event: "overview", body: { id: "maple", name: "Maple", connects: [connect] } });
    const { ok } = await pion.call(sql, "core.wire", { msg: { id: 91, subscribe: { topic: "connect", scope: workspace, station, id: connect.id } } });
    assert.ok(ok.value, JSON.stringify(ok));
    assert.equal(ok.value.sessions[0]?.chat, 102);
    assert.equal(ok.value?.bound?.chat, 102);
  } finally {
    sql.close();
  }
});

// PR #10692 parity: cold SQLite byte budgets for stationPart(profiles|machineLogins) and pick (1x & 3x stations),
// in-memory overviewProfiled === SQL station_part_profiles.profiled, and volatile-tick isolation on real SQLite.
test("cold pick and profiled stationParts stay within SQLite byte budgets and isolate volatile overview ticks", async () => {
  function realisticOverview(index, opts = {}) {
    const id = `st-${index}`;
    const models = ["claude-opus-5-5", "gpt-6.2-astra", "gemini-4-neon", "claude-sonnet-5-5"];
    const runtimes = ["claude", "codex", "agy", "claude"];
    const rt = runtimes[index % runtimes.length];
    const model = models[index % models.length];
    // Realistic ~36 KB schema-valid overview: small profiled slice (~2.5 KB) + bulky connects/processes/updates/agentEnv/slackUsers (~33.5 KB).
    const connects = Array.from({ length: 18 }, (_, c) => ({
      id: `conn-${index}-${c}`, kind: "slack", name: `Team Connect ${c}`, team: "Example", enabled: true, mode: "multi-session",
      requireMention: true, bind: { runtime: rt, model }, sessions: c + 1,
      connection: { state: "connected" },
      slack: { botToken: "", appToken: "" },
    }));
    const processes = Array.from({ length: 24 }, (_, p) => ({
      pgid: 10000 + p, startedAt: now - p * 60_000, runtime: rt, rssMb: 128 + p * 4,
      label: `/srv/work/${id}/repo-${p} --model ${model} ${"task-context ".repeat(14)}`,
    }));
    const agentEnv = Array.from({ length: 24 }, (_, e) => ({
      key: `ENV_${index}_${e}`, secret: false, value: `configured-value-${e}-` + "payload-".repeat(60),
    }));
    const updates = [
      { id: "station", name: "Station", version: "2026.12.06", latest: "2026.12.06", installed: true, newer: false, updatable: false, channel: "stable", state: "idle" },
      { id: "claude", name: "Claude Code", version: "2.1.0", latest: "2.1.0", installed: true, newer: false, updatable: false, state: "idle" },
      { id: "codex", name: "Codex", version: "1.9.0", latest: "1.9.0", installed: true, newer: false, updatable: false, state: "idle" },
      { id: "agy", name: "Antigravity CLI", version: "1.4.0", latest: "1.4.0", installed: true, newer: false, updatable: false, state: "idle" },
    ];
    const profileCount = opts.profileCount ?? 4;
    const profiles = Array.from({ length: profileCount }, (_, p) => ({
      id: `p-${index}-${p}`, name: `Lin ${index}-${p}`, runtime: rt, runtimes: [rt], enabled: true,
      access: { kind: "subscription", key: "" }, home: `/home/lin/${p}`, homeExists: true, env: [], usedBy: [],
      loginCommand: `${rt} /login`, models: [model],
      check: { state: "ok", plan: "max_20x", detail: "", checkedAt: Math.floor(now / 1000) },
      quota: { state: "ok", checkedAt: Math.floor(now / 1000), windows: [{ label: "5 小时", usedPercent: 15 + (p % 10) * 5 }] },
    }));
    const machineLogins = opts.machineLogins ?? [
      { runtime: rt, email: `lin+${index}@example.com`, loggedIn: true, plan: "max_20x" },
    ];
    const slackUsers = opts.slackUsers ?? Array.from({ length: 120 }, (_, u) => `U${String(index * 1000 + u).padStart(9, "0")}`);
    return {
      viewer: { via: "mesh" },
      sharing: opts.sharing ?? true,
      shareAllowAuto: true,
      accountSubsets: true,
      sessionRuntimeChange: true,
      connectRuntimeChange: true,
      claudeTui: true,
      interrupted: opts.interrupted ?? 0,
      counts: { sessions: 40, running: opts.running ?? 2, warm: 4 },
      connects,
      processes,
      agentEnv,
      updates,
      profiles,
      machineLogins,
      slackUsers,
      slackTeams: [],
      logins: [],
      archiving: { days: 7, slackDays: 0, reviewed: true, canEdit: true },
      diagnostics: { logs: true },
    };
  }

  async function seedColdWorkspace(name, stationCount, profileCount = 4) {
    const file = path.join(dir, `${name}.sqlite`);
    const sql = nodeSql(file);
    const ids = Array.from({ length: stationCount }, (_, i) => `st-${i}`);
    const primary = `${workspace}/${ids[0]}`;
    await pion.call(sql, "budget.open", { workspace, station: primary, email, sub: "s1", openAccount: true, startMs: now }, false);
    const wsDoc = {
      id: workspace, name: "Example", role: "owner",
      stations: ids.map((id, i) => ({ id, name: `Station ${i}`, joined: false })),
      members: [{ id: "m1", email, name: "Lin", role: "owner" }],
    };
    sql.run("INSERT OR REPLACE INTO workspace(id,json) VALUES (?,?)", [workspace, JSON.stringify(wsDoc)]);
    sql.run("INSERT OR REPLACE INTO account_doc(name,json) VALUES ('me',?)", [JSON.stringify({
      user: { sub: "s1", email }, workspaces: [{ id: workspace, name: "Example", role: "owner" }],
    })]);
    for (let i = 0; i < stationCount; i++) {
      const addr = `${workspace}/${ids[i]}`;
      if (i > 0) {
        await pion.call(sql, "budget.stationReplies", { workspace, station: addr, replies: [] }, false);
      }
      await pion.call(sql, "budget.stationEvent", { station: addr, event: "overview", body: realisticOverview(i, { profileCount }) }, false);
    }
    return { sql, ids, primary };
  }

  async function openCold(sql, ids, primary) {
    await pion.call(sql, "budget.open", { workspace, station: primary, email, sub: "s1", openAccount: true, startMs: now }, false);
    for (let i = 0; i < ids.length; i++) {
      const addr = `${workspace}/${ids[i]}`;
      if (i > 0) {
        await pion.call(sql, "budget.stationReplies", { workspace, station: addr, replies: [] }, false);
      }
      await pion.call(sql, "budget.link", { station: addr, state: "online" }, false);
    }
    await pion.call(sql, "budget.overviewWork", { reset: true }, false);
  }

  // 1x workspace (4 stations): cold stationPart(machineLogins & profiles), cold pick, in-memory overviewProfiled parity, and 25 volatile ticks.
  const one = await seedColdWorkspace("cold-1x-pick", 4);
  try {
    // Cold stationPart(machineLogins) + stationPart(profiles): <= 24 KB, 0 full overviews read/decorated, 1 profiled decoration shared.
    await openCold(one.sql, one.ids, one.primary);
    const loginsRes = await pion.call(one.sql, "core.wire", {
      msg: { id: 601, subscribe: { topic: "stationPart", scope: workspace, station: one.primary, part: "machineLogins" } },
    });
    assert.ok(Array.isArray(loginsRes.ok.value) && loginsRes.ok.value.length === 1,
      JSON.stringify(loginsRes.ok) + " fits=" + JSON.stringify(one.sql.all("SELECT address, readable FROM station_fit")) +
      " parts=" + JSON.stringify(one.sql.all("SELECT address, length(profiled) FROM station_part_profiles")));
    assert.ok(loginsRes.count.bytes <= 24 * 1024, `cold stationPart machineLogins read ${loginsRes.count.bytes} > 24576 bytes`);
    const profilesRes = await pion.call(one.sql, "core.wire", {
      msg: { id: 602, subscribe: { topic: "stationPart", scope: workspace, station: one.primary, part: "profiles" } },
    });
    assert.ok(Array.isArray(profilesRes.ok.value) && profilesRes.ok.value.length === 4, JSON.stringify(profilesRes.ok));
    const partWork = (await pion.call(one.sql, "budget.overviewWork", {}, false)).ok;
    assert.equal(partWork.overviewsRead, 0, `cold stationPart must read 0 full overviews: ${JSON.stringify(partWork)}`);
    assert.equal(partWork.overviewsDecorated, 0, `cold stationPart must decorate 0 full overviews: ${JSON.stringify(partWork)}`);
    assert.equal(partWork.profiledPartsDecorated, 1, `profiles & machineLogins share 1 profiled decoration: ${JSON.stringify(partWork)}`);

    // Cold pick (1x = 4 stations): <= 96 KB, no full overview read: the target's model fields read cut by SQLite
    // (`store::STATION_MODEL_OVERVIEW_SQL`), the others' overviewProfiled.
    await openCold(one.sql, one.ids, one.primary);
    const pick1x = await pion.call(one.sql, "core.wire", {
      msg: { id: 603, subscribe: { topic: "pick", station: one.primary, of: "new" } },
    });
    assert.ok((pick1x.ok.value?.options?.length ?? 0) >= 1 && pick1x.ok.value?.otherStations === false, JSON.stringify(pick1x.ok).slice(0, 300));
    assert.ok(pick1x.count.bytes <= 96 * 1024, `cold 1x pick read ${pick1x.count.bytes} > 98304 bytes`);
    const pick1xWork = (await pion.call(one.sql, "budget.overviewWork", {}, false)).ok;
    assert.equal(pick1xWork.overviewsRead, 0, `cold 1x pick must read no full overview: ${JSON.stringify(pick1xWork)}`);
    assert.equal(pick1xWork.modelOverviewsCut, 1, `cold 1x pick must read only the target's model overview cut: ${JSON.stringify(pick1xWork)}`);

    // In-memory overviewProfiled (when full overview is cached in read scope) runs 0 SQL queries and equals cold SQL overviewProfiled.
    const memProf = await pion.call(one.sql, "budget.overviewProfiled", { station: one.primary, fromMemory: true });
    assert.equal(memProf.ok.sqlQueries, 0, `in-memory overviewProfiled must run 0 SQL queries (got ${memProf.ok.sqlQueries})`);
    await openCold(one.sql, one.ids, one.primary);
    const sqlProf = await pion.call(one.sql, "budget.overviewProfiled", { station: one.primary });
    const sqlProfWork = (await pion.call(one.sql, "budget.overviewWork", {}, false)).ok;
    assert.equal(sqlProfWork.overviewsRead, 0, "cold overviewProfiled must not read full overview");
    assert.deepEqual(memProf.ok.value, sqlProf.ok, "in-memory overviewProfiled must equal SQL station_part_profiles.profiled");

    // 25 volatile ticks across all 4 stations on real SQLite: 0 profiled stationPart updates/recomputes.
    await openCold(one.sql, one.ids, one.primary);
    await pion.call(one.sql, "core.wire", { msg: { id: 611, subscribe: { topic: "stationPart", scope: workspace, station: one.primary, part: "profiles" } } }, false);
    await pion.call(one.sql, "core.wire", { msg: { id: 612, subscribe: { topic: "stationPart", scope: workspace, station: one.primary, part: "machineLogins" } } }, false);
    // Warm StationEvents baseline once, then run 25 volatile ticks on all 4 stations.
    for (let i = 0; i < one.ids.length; i++) {
      await pion.call(one.sql, "budget.stationEvent", { station: `${workspace}/${one.ids[i]}`, event: "overview", body: realisticOverview(i, { running: 2, interrupted: 0 }) }, false);
    }
    await pion.call(one.sql, "budget.overviewWork", { reset: true }, false);
    let emittedPartFrames = 0;
    for (let tick = 1; tick <= 25; tick++) {
      for (let i = 0; i < one.ids.length; i++) {
        const res = await pion.call(one.sql, "budget.stationEvent", {
          station: `${workspace}/${one.ids[i]}`,
          event: "overview",
          body: realisticOverview(i, { running: 2 + tick, interrupted: tick % 2, slackUsers: [`U${tick}`] }),
        }, false);
        emittedPartFrames += res.ok.filter(f => f.id === 611 || f.id === 612).length;
      }
    }
    const volWork = (await pion.call(one.sql, "budget.overviewWork", {}, false)).ok;
    assert.equal(emittedPartFrames, 0, `volatile ticks must emit 0 profiled stationPart frames (got ${emittedPartFrames})`);
    assert.equal(volWork.stationPartRuns, 0, `volatile ticks must not recompute profiled stationParts: ${JSON.stringify(volWork)}`);
    assert.equal(volWork.profiledPartsDecorated, 0, `volatile ticks must not re-decorate profiled parts: ${JSON.stringify(volWork)}`);
    if (process.env.CORE_PERF_PRINT) {
      console.log(JSON.stringify({ label: "cold.stationPart.machineLogins", bytes: loginsRes.count.bytes, limit: 24 * 1024 }));
      console.log(JSON.stringify({ label: "cold.pick.1x", bytes: pick1x.count.bytes, limit: 96 * 1024 }));
    }

    // Burst with [overview (machineLogins cleared), overview-patch (volatile interrupted)] must preserve Write 1's delta in the write hook.
    const burstRes = await pion.call(one.sql, "budget.stationEvent", {
      station: one.primary,
      events: [
        { event: "overview", body: realisticOverview(0, { running: 30, interrupted: 0, machineLogins: [] }) },
        { event: "overview-patch", body: { set: { interrupted: 9 } } },
      ],
    }, false);
    assert.equal(burstRes.ok.filter(f => f.id === 612).length, 1, `burst [overview, volatile patch] must update stationPart(machineLogins) from write hook: ${JSON.stringify(burstRes.ok)}`);
  } finally {
    one.sql.close();
  }

  // 3x profiles workspace (4 stations x 12 profiles): cold stationPart machineLogins <= 48 KB, cold pick <= 216 KB (topic-work.test.ts parity).
  const prof3x = await seedColdWorkspace("cold-3x-profiles", 4, 12);
  try {
    await openCold(prof3x.sql, prof3x.ids, prof3x.primary);
    const logins3x = await pion.call(prof3x.sql, "core.wire", {
      msg: { id: 625, subscribe: { topic: "stationPart", scope: workspace, station: prof3x.primary, part: "machineLogins" } },
    });
    assert.ok(Array.isArray(logins3x.ok.value) && logins3x.ok.value.length === 1, JSON.stringify(logins3x.ok));
    assert.ok(logins3x.count.bytes <= 48 * 1024, `cold 3x-profiles stationPart machineLogins read ${logins3x.count.bytes} > 49152 bytes`);
    const profiles3x = await pion.call(prof3x.sql, "core.wire", {
      msg: { id: 626, subscribe: { topic: "stationPart", scope: workspace, station: prof3x.primary, part: "profiles" } },
    });
    assert.ok(Array.isArray(profiles3x.ok.value) && profiles3x.ok.value.length === 12, JSON.stringify(profiles3x.ok));
    const part3xWork = (await pion.call(prof3x.sql, "budget.overviewWork", {}, false)).ok;
    assert.equal(part3xWork.overviewsRead, 0, `cold 3x-profiles stationPart must read 0 full overviews: ${JSON.stringify(part3xWork)}`);
    assert.equal(part3xWork.overviewsDecorated, 0, `cold 3x-profiles stationPart must decorate 0 full overviews: ${JSON.stringify(part3xWork)}`);
    assert.equal(part3xWork.profiledPartsDecorated, 1, `cold 3x-profiles stationPart shares 1 profiled decoration: ${JSON.stringify(part3xWork)}`);

    await openCold(prof3x.sql, prof3x.ids, prof3x.primary);
    const pickProf3x = await pion.call(prof3x.sql, "core.wire", {
      msg: { id: 627, subscribe: { topic: "pick", station: prof3x.primary, of: "new" } },
    });
    assert.ok((pickProf3x.ok.value?.options?.length ?? 0) >= 1 && pickProf3x.ok.value?.otherStations === false, JSON.stringify(pickProf3x.ok).slice(0, 300));
    assert.ok(pickProf3x.count.bytes <= 216 * 1024, `cold 3x-profiles pick read ${pickProf3x.count.bytes} > 221184 bytes`);
    const pickProf3xWork = (await pion.call(prof3x.sql, "budget.overviewWork", {}, false)).ok;
    assert.equal(pickProf3xWork.overviewsRead, 0, `cold 3x-profiles pick must read no full overview: ${JSON.stringify(pickProf3xWork)}`);
    assert.equal(pickProf3xWork.modelOverviewsCut, 1, `cold 3x-profiles pick must read only the target's model overview cut: ${JSON.stringify(pickProf3xWork)}`);
    if (process.env.CORE_PERF_PRINT) {
      console.log(JSON.stringify({ label: "cold.stationPart.machineLogins.profiles3x", bytes: logins3x.count.bytes, limit: 48 * 1024 }));
      console.log(JSON.stringify({ label: "cold.pick.profiles3x", bytes: pickProf3x.count.bytes, limit: 216 * 1024 }));
    }
  } finally {
    prof3x.sql.close();
  }

  // 3x stations workspace (12 stations): cold pick <= 240 KB, no full overview read, the target's model fields cut.
  const three = await seedColdWorkspace("cold-3x-pick", 12);
  try {
    await openCold(three.sql, three.ids, three.primary);
    const pick3x = await pion.call(three.sql, "core.wire", {
      msg: { id: 620, subscribe: { topic: "pick", station: three.primary, of: "new" } },
    });
    assert.ok((pick3x.ok.value?.options?.length ?? 0) >= 1 && pick3x.ok.value?.otherStations === false, JSON.stringify(pick3x.ok).slice(0, 300));
    assert.ok(pick3x.count.bytes <= 240 * 1024, `cold 3x stations pick read ${pick3x.count.bytes} > 245760 bytes`);
    const pick3xWork = (await pion.call(three.sql, "budget.overviewWork", {}, false)).ok;
    assert.equal(pick3xWork.overviewsRead, 0, `cold 3x pick must read no full overview: ${JSON.stringify(pick3xWork)}`);
    assert.equal(pick3xWork.modelOverviewsCut, 1, `cold 3x pick must read only the target's model overview cut: ${JSON.stringify(pick3xWork)}`);
    if (process.env.CORE_PERF_PRINT) {
      console.log(JSON.stringify({ label: "cold.pick.3x", bytes: pick3x.count.bytes, limit: 240 * 1024 }));
    }
  } finally {
    three.sql.close();
  }
});

test("entry_person upgrades in place to covering index, read-only legacy accounts keep working, and outline/rows/saidMine stay bounded", async () => {
  const label = "outline-covering-index";
  const dbPath = path.join(dir, label + ".sqlite");
  const { sql } = await listFixture(label, ["maple"], 0, 10);
  const pad = "长文本填充内容".repeat(300);
  let lastSeq = 0;
  let editedSeq = 0;
  try {
    const putEntry = sql.raw.prepare("INSERT OR REPLACE INTO entry(station, thread, n, json) VALUES (?, ?, ?, ?)");
    sql.exec("BEGIN");
    for (let i = 1; i <= 120; i++) {
      const isViewer = i % 3 !== 0;
      const author = isViewer ? email : "colleague@example.com";
      const text = isViewer && (i % 10 === 2 || i % 10 === 3)
        ? `dup-run-${Math.floor(i / 10)}`
        : `msg-${i} ${pad}`;
      putEntry.run(station, 77, ++lastSeq, JSON.stringify({
        thread: 77, n: lastSeq, kind: "message", ts: `${lastSeq}.0`,
        authorKind: "person", author, text, at: now - (300 - lastSeq) * 60_000,
      }));
      if (i === 118) editedSeq = lastSeq;
      putEntry.run(station, 77, ++lastSeq, JSON.stringify({
        thread: 77, n: lastSeq, kind: "message", ts: `${lastSeq}.0`,
        authorKind: "agent", author: "k1", text: `agent-${i} ${pad}`, at: now - (300 - lastSeq) * 60_000,
      }));
    }
    putEntry.run(station, 77, ++lastSeq, JSON.stringify({
      thread: 77, n: lastSeq, kind: "edit", target: editedSeq, ts: `${lastSeq}.0`,
      authorKind: "person", author: email, text: "edited-outline-msg", at: now,
    }));
    sql.run("INSERT OR REPLACE INTO thread(station, id, listed, last, json) VALUES (?, 77, 1, ?, ?)", [
      station, lastSeq, JSON.stringify({ id: 77, title: "Long", last: lastSeq, sessions: [] }),
    ]);
    // Downgrade entry_person to legacy 3-column definition before reopening.
    sql.exec("DROP INDEX entry_person; CREATE INDEX entry_person ON entry (station, thread, n) WHERE json_extract(json, '$.kind') = 'message' AND json_extract(json, '$.authorKind') = 'person'");
    sql.exec("COMMIT");
  } finally { sql.close(); }

  // 1) Reopen with Pion: defers stale entry_person upgrade off cold open (0 writes on non-empty entry table),
  // then upgrades entry_person in place during background maintenance; next cold open writes nothing.
  const upgraded = nodeSql(dbPath);
  try {
    const firstOpen = await pion.call(upgraded, "l5real.initPionDb", {});
    assert.equal(firstOpen.count.writes, 0, `first open defers stale entry_person rebuild off cold start: ${JSON.stringify(firstOpen.count.by)}`);
    const ddlBefore = String(upgraded.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'entry_person'")[0][0]);
    assert.ok(!ddlBefore.includes("$.at"), `expected legacy entry_person still intact on cold open: ${ddlBefore}`);

    const deferred = await pion.call(upgraded, "l5real.runDeferredUpgrades", {});
    assert.ok(deferred.ok.indexSteps >= 1, `expected deferred upgrade step for entry_person: ${JSON.stringify(deferred.ok)}`);
    const ddl = String(upgraded.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'entry_person'")[0][0]);
    assert.ok(ddl.includes("$.at") && ddl.includes("$.author") && ddl.includes("$.authorKind"), `upgraded DDL: ${ddl}`);
    const plan = upgraded.all(
      "EXPLAIN QUERY PLAN SELECT n, json_extract(json, '$.at'), json_extract(json, '$.author') FROM entry INDEXED BY entry_person WHERE station = ?1 AND thread = ?2 AND n BETWEEN 1 AND ?3 AND json_extract(json, '$.kind') = 'message' AND json_extract(json, '$.authorKind') = 'person' ORDER BY n",
      [station, 77, lastSeq],
    ).map((r) => r[3]).join("\n");
    assert.match(plan, /USING COVERING INDEX entry_person/, plan);
    assert.doesNotMatch(plan, /TEMP B-TREE/i, plan);

    const reopen = await pion.call(upgraded, "l5real.initPionDb", {});
    assert.equal(reopen.count.writes, 0, `second open after entry_person upgrade performs zero writes: ${JSON.stringify(reopen.count.by)}`);
    assert.equal(reopen.count.transactions, 0, "second open performs zero transactions");

    await pion.call(upgraded, "budget.open", { workspace, station, sub: "s1", email, openAccount: true });

    // 2) chatOutline reads tiny bytes (zero full entry JSON blobs out of ~500 KB of person messages).
    const outlineFrame = await pion.call(upgraded, "core.wire", {
      msg: { id: 700, subscribe: { topic: "chatOutline", station, thread: 77 } },
    });
    assert.equal(outlineFrame.ok.value?.count, 120, JSON.stringify(outlineFrame.ok).slice(0, 300));
    assert.equal(outlineFrame.ok.value?.others, true);
    assert.ok(outlineFrame.count.bytes < 20_000, `chatOutline must not read full entry JSON, read ${outlineFrame.count.bytes} B`);

    // 3) chat.outline.rows for 3 seqs reads only those 3 messages + matching edit (<< 500 KB total).
    const rowsFrame = await pion.call(upgraded, "core.wire", {
      msg: { id: 701, call: "chat.outline.rows", params: { station, thread: 77, seqs: [1, editedSeq, lastSeq - 2] } },
    });
    assert.equal(rowsFrame.ok.ok?.rows?.length, 3, JSON.stringify(rowsFrame.ok).slice(0, 300));
    assert.equal(rowsFrame.ok.ok.rows.find((r) => r.seq === editedSeq)?.words, "edited-outline-msg");
    assert.ok(rowsFrame.count.bytes < 40_000, `outline.rows must read only requested seqs, read ${rowsFrame.count.bytes} B`);

    // 4) chat.said.mine returns newest 20 deduplicated viewer messages without reading all 120 person messages.
    const saidFrame = await pion.call(upgraded, "core.wire", {
      msg: { id: 702, call: "chat.said.mine", params: { station, thread: 77 } },
    });
    assert.equal(saidFrame.ok.ok?.items?.length, 20, JSON.stringify(saidFrame.ok).slice(0, 300));
    assert.equal(saidFrame.ok.ok?.first, false);
    assert.equal(saidFrame.ok.ok.items.find((r) => r.seq === editedSeq)?.text, "edited-outline-msg");
  } finally { upgraded.close(); }

  // 5) Future read-only DB with legacy 3-column entry_person still answers chatOutline & outline.rows cleanly.
  const rw = nodeSql(dbPath);
  try {
    rw.exec("DROP INDEX entry_person; CREATE INDEX entry_person ON entry (station, thread, n) WHERE json_extract(json, '$.kind') = 'message' AND json_extract(json, '$.authorKind') = 'person'; PRAGMA user_version = 1000");
  } finally { rw.close(); }
  const ro = nodeSql(dbPath);
  try {
    ro.exec("PRAGMA query_only = ON");
    const openRo = await pion.call(ro, "budget.open", { workspace, station, sub: "s1", email, openAccount: true });
    assert.equal(openRo.count.writes, 0);
    const outRo = await pion.call(ro, "core.wire", {
      msg: { id: 710, subscribe: { topic: "chatOutline", station, thread: 77 } },
    });
    assert.equal(outRo.count.writes, 0);
    assert.equal(outRo.ok.value?.count, 120);
  } finally { ro.close(); }
});

test("pre-bot slack_said and missing large indexes defer off cold open and backfill resumably", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-upgrade-defer-"));
  const dbPath = path.join(dir, "account.db");
  const station = "ws/st-up";

  // 1) Create a fresh Pion DB, populate entry/said/transcript/slack_said, then downgrade to pre-#11187 schema.
  const seed = nodeSql(dbPath);
  try {
    await pion.call(seed, "l5real.initPionDb", {});
    seed.exec("BEGIN");
    const putEntry = seed.raw.prepare("INSERT INTO entry(station, thread, n, json) VALUES (?, 7, ?, ?)");
    for (let i = 1; i <= 25; i++) {
      putEntry.run(station, i, JSON.stringify({
        thread: 7, n: i, kind: "message", ts: `${i}.0`,
        authorKind: i % 2 === 0 ? "person" : "agent",
        author: i % 2 === 0 ? "alice@example.com" : "k1",
        text: `entry ${i}`, at: 1000 + i,
      }));
    }
    const bigBlob = "x".repeat(32_768);
    const putTr = seed.raw.prepare("INSERT INTO transcript(station, session, i, json) VALUES (?, ?, ?, ?)");
    putTr.run(station, "s1", 0, JSON.stringify({ kind: "user", text: '<message via="slack" thread="C1/1.0" from="U_HUMAN" ts="100.0">hi</message>' }));
    putTr.run(station, "s1", 1, JSON.stringify({ kind: "tool_result", output: bigBlob }));
    putTr.run(station, "s1", 2, JSON.stringify({ kind: "user", text: '<message via="slack" thread="C1/1.0" from="B_BOT" bot ts="101.0">bot</message>' }));
    putTr.run(station, "s2", 0, JSON.stringify({ kind: "tool_result", output: bigBlob }));
    putTr.run(station, "s2", 1, JSON.stringify({ kind: "user", text: '<message via="group" thread="G1/2.0" from="U_GRP" ts="200.0">grp</message>' }));
    putTr.run(station, "s2", 2, JSON.stringify({ kind: "user", text: '<message via="comma" thread="M1/3.0" from="U_COM" ts="201.0">com</message>' }));
    putTr.run(station, "s2", 99, "{malformed-json");

    // Downgrade schema: legacy 3-col entry_person, missing said_station_at/said_at/slack_said_at, slack_said without bot.
    seed.exec(`
      DROP INDEX IF EXISTS entry_person;
      CREATE INDEX entry_person ON entry (station, thread, n)
        WHERE json_extract(json, '$.kind') = 'message' AND json_extract(json, '$.authorKind') = 'person';
      DROP INDEX IF EXISTS said_station_at;
      DROP INDEX IF EXISTS said_at;
      DROP INDEX IF EXISTS slack_said_at;
      DROP TABLE IF EXISTS slack_said;
      CREATE TABLE slack_said (
        station TEXT NOT NULL,
        session TEXT NOT NULL,
        i INTEGER NOT NULL,
        k INTEGER NOT NULL,
        out INTEGER NOT NULL,
        call TEXT,
        user TEXT,
        who TEXT,
        at INTEGER NOT NULL,
        dest TEXT NOT NULL,
        text TEXT NOT NULL,
        failed INTEGER NOT NULL DEFAULT 0,
        refused INTEGER NOT NULL DEFAULT 0,
        agent_identity TEXT,
        PRIMARY KEY (station, session, i, k)
      );
      INSERT INTO slack_said VALUES ('${station}', 's1', 0, 0, 0, NULL, 'U_HUMAN', NULL, 100000, 'C1/1.0', 'hi', 0, 0, NULL);
      DELETE FROM meta WHERE key = 'slack_said_bot_backfill';
    `);
    seed.exec("COMMIT");
  } finally { seed.close(); }

  // 2) Cold open: adds bot column + marker atomically without reading transcript rows or building large-table indexes.
  const upgraded = nodeSql(dbPath);
  try {
    const firstOpen = await pion.call(upgraded, "l5real.initPionDb", {});
    const transcriptReads = Object.entries(firstOpen.count.by).filter(([sql]) => /\bFROM\s+transcript\b/i.test(sql));
    if (process.env.CORE_PERF_PRINT) console.log(JSON.stringify({ label: "pre-bot cold open", bytes: firstOpen.count.bytes, transcriptReads }));
    assert.deepEqual(transcriptReads, [], `cold open must not read transcript rows: ${JSON.stringify(transcriptReads)}`);
    // `sqlite_master` metadata baseline is ~70 KB (including `session_detail` + triggers); scanning 64 KB transcript blobs still exceeds 130 KB.
    assert.ok(firstOpen.count.bytes < 80_000, `cold open must not scan 64 KB transcript blobs, read ${firstOpen.count.bytes} B: ${JSON.stringify(firstOpen.count.by)}`);
    const missingIdx = upgraded.all("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('said_station_at', 'said_at', 'slack_said_at')");
    assert.equal(missingIdx.length, 0, `large-table indexes must be deferred off cold open, got ${JSON.stringify(missingIdx)}`);
    const epBefore = String(upgraded.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'entry_person'")[0][0]);
    assert.ok(!epBefore.includes("$.at"), `entry_person upgrade must be deferred off cold open: ${epBefore}`);
    const cols = upgraded.all("PRAGMA table_info(slack_said)").map((r) => String(r[1]));
    assert.ok(cols.includes("bot"), "bot column added on cold open");
    const marker = upgraded.all("SELECT value FROM meta WHERE key = 'slack_said_bot_backfill'");
    assert.deepEqual(marker, [], "done sentinel absent until background backfill finishes");

    // 3) Background maintenance creates all deferred indexes and completes resumable bot/group/comma backfill.
    const deferred = await pion.call(upgraded, "l5real.runDeferredUpgrades", {});
    assert.ok(deferred.ok.indexSteps >= 4, `expected >= 4 deferred index steps, got ${JSON.stringify(deferred.ok)}`);
    assert.equal(deferred.ok.backfillSteps, 2, `expected 2 session backfill steps, got ${JSON.stringify(deferred.ok)}`);
    const idxs = upgraded
      .all("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('said_station_at', 'said_at', 'slack_said_at') ORDER BY name")
      .map((r) => String(r[0]));
    assert.deepEqual(idxs, ["said_at", "said_station_at", "slack_said_at"]);
    const epAfter = String(upgraded.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'entry_person'")[0][0]);
    assert.ok(epAfter.includes("$.at") && epAfter.includes("$.fromBot"), `upgraded entry_person: ${epAfter}`);
    assert.deepEqual(upgraded.all("SELECT value FROM meta WHERE key = 'slack_said_bot_backfill'"), [["done"]]);
    const rows = upgraded.all("SELECT session, i, dest, user, bot FROM slack_said ORDER BY session, i");
    assert.deepEqual(rows, [
      ["s1", 0, "C1/1.0", "U_HUMAN", 0],
      ["s1", 2, "C1/1.0", "B_BOT", 1],
      ["s2", 1, "G1/2.0", "U_GRP", 0],
      ["s2", 2, "M1/3.0", "U_COM", 0],
    ]);

    // 4) Subsequent cold open performs 0 writes and 0 transactions.
    const steady = await pion.call(upgraded, "l5real.initPionDb", {});
    assert.equal(steady.count.writes, 0, `steady cold open must write nothing: ${JSON.stringify(steady.count.by)}`);
    assert.equal(steady.count.transactions, 0);

    // 5) Recovery case: DB already has `bot` column (killed mid-#11187 fill) with missing done sentinel heals in background.
    upgraded.exec("DELETE FROM slack_said WHERE dest NOT LIKE 'C%'; UPDATE slack_said SET bot = 0; DELETE FROM meta WHERE key = 'slack_said_bot_backfill'");
    const healOpen = await pion.call(upgraded, "l5real.initPionDb", {});
    assert.equal(healOpen.count.writes, 0, "cold open on pre-sentinel bot-column DB performs 0 writes");
    const healed = await pion.call(upgraded, "l5real.runDeferredUpgrades", {});
    assert.equal(healed.ok.backfillSteps, 2, `expected 2 heal backfill steps: ${JSON.stringify(healed.ok)}`);
    assert.deepEqual(upgraded.all("SELECT value FROM meta WHERE key = 'slack_said_bot_backfill'"), [["done"]]);
    assert.deepEqual(upgraded.all("SELECT session, i, dest, user, bot FROM slack_said ORDER BY session, i"), rows);
  } finally { upgraded.close(); }
});

// One station's job moving says again every page of the jobs (`job_topic_names`), and the long jobs' page names the
// chat of every job of every station up (`cc_job_chats.pion`): those are read together, of the columns of `chat_named_id`,
// `chat_session` and `chat_agent` alone, two statements however many jobs there are and no record read whole. A job told
// again as it is held (a stream opened again, a station saying it twice) tells nothing: no page made again.
test("a job moving names twelve stations' jobs' chats from what was read as no chat moved, at 1x, 3x and 10x the jobs, and one told again as held makes nothing", async () => {
  const ids = Array.from({ length: 12 }, (_, i) => `jc-${i}`);
  const addrs = ids.map((id) => `${workspace}/${id}`);
  const startedAt = now - 3 * 3600000;
  // (each job's session one of the ways a chat is found: its id listed, its own session, a sub-agent's, an archived
  // chat's id, a remote job owned by another station's chat/sub-agent so `fleet` reads them too, or none)
  const kinds = (st, j) => {
    const c = `c-${st}-${j}`;
    const other = (st + 1) % ids.length;
    switch (j % 6) {
      case 0: {
        // Half match both arms of the lookup, half match only by listed id.
        const session = j % 12 === 0 ? c : `k-${st}-${j}`;
        return { session: c, chat: { id: c, archived: 0, session, agents: [session] } };
      }
      case 1: return { session: `k-${st}-${j}`, chat: { id: c, archived: 0, session: `k-${st}-${j}`, agents: [`k-${st}-${j}`] } };
      case 2: return { session: `sub-${st}-${j}`, chat: { id: c, archived: 0, session: `k-${st}-${j}`, agents: [`k-${st}-${j}`, `sub-${st}-${j}`] } };
      case 3: return { session: c, chat: { id: c, archived: 1, session: `k-${st}-${j}`, agents: [`k-${st}-${j}`] } };
      case 4: return { session: `remote:${workspace}:${ids[other]}:${j % 12 === 4 ? `c-${other}-0` : `sub-${other}-2`}`, chat: null };
      default: return { session: `gone-${st}-${j}`, chat: null };
    }
  };
  const jobOf = (st, j, session, name = `job ${j}`) => ({ id: `j-${st}-${j}`, session, name, command: `run ${j}`, state: "running", port: null, startedAt, notices: [] });
  const chatJson = (station, c, i) => JSON.stringify({ id: c.id, session: c.session, title: `Chat ${c.id}`, lastActiveAt: i, mine: i % 2 === 0, agents: c.agents.map((key) => ({ key, process: "cold" })) });
  const chatRead = (q) => /^\s*SELECT\b/i.test(q) && /\bFROM chat\b(?!_)/i.test(q) && /(^|[\s,(.])json\s*(,|FROM)/i.test(q.replace(/json_\w+\([^)]*\)/g, ""));
  const named = (q) => q.includes("AS req_id, c.ord, c.title, c.mine FROM json_each(?1)");
  const agent = (q) => q.startsWith("SELECT a.station, a.session, c.id, c.ord, c.title, c.mine FROM json_each(?1)");
  async function moving(perStation) {
    const sql = nodeSql(path.join(dir, `jobs-chats-${perStation}.sqlite`));
    try {
      await pion.call(sql, "budget.open", { workspace, station: addrs[0], email, sub: "s1", openAccount: true, live: true, startMs: now, online: addrs }, false);
      sql.run("INSERT OR REPLACE INTO workspace(id,json) VALUES (?,?)", [workspace, JSON.stringify({
        id: workspace, name: "Example", role: "owner",
        stations: ids.map((id, i) => ({ id, name: `Station ${i}`, online: true })),
        members: [{ id: "s1", email, name: "Lin", role: "owner" }, { id: "s2", email: "kai@example.com", name: "Kai", role: "member" }],
      })]);
      sql.run("INSERT OR REPLACE INTO account_doc(name,json) VALUES ('me',?)", [JSON.stringify({ user: { sub: "s1", email }, workspaces: [{ id: workspace, name: "Example", role: "owner" }] })]);
      const put = sql.raw.prepare("INSERT INTO chat (station, id, archived, ord, session, mine, title, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
      const jobsBy = new Map();
      sql.exec("BEGIN");
      for (let s = 0; s < addrs.length; s++) {
        const list = [];
        for (let j = 0; j < perStation; j++) {
          const k = kinds(s, j);
          if (k.chat) put.run(addrs[s], k.chat.id, k.chat.archived, -j, k.chat.session, j % 2 === 0 ? 1 : 0, `Chat ${k.chat.id}`, chatJson(addrs[s], k.chat, j));
          list.push(jobOf(s, j, k.session));
        }
        jobsBy.set(addrs[s], list);
      }
      sql.exec("COMMIT");
      for (let s = 0; s < addrs.length; s++) {
        if (s > 0) await pion.call(sql, "budget.stationReplies", { workspace, station: addrs[s], replies: [] }, false);
        await pion.call(sql, "budget.stationJobs", { station: addrs[s], body: jobsBy.get(addrs[s]) }, false);
      }
      const first = await pion.call(sql, "core.wire", { msg: { id: 900, subscribe: { topic: "longJobs", scope: workspace, every: true } } });
      const shown = JSON.stringify(first.ok.value);
      assert.ok(shown.includes(`Chat c-3-0`) && shown.includes(`Chat c-3-3`), `the jobs' chats named: ${shown.slice(0, 400)}`);
      const fleetFirst = await pion.call(sql, "core.wire", { msg: { id: 901, subscribe: { topic: "fleet", scope: workspace } } });
      assert.equal(fleetFirst.ok?.value?.devices, addrs.length, `fleet opened: ${JSON.stringify(fleetFirst.ok).slice(0, 300)}`);
      assert.equal(fleetFirst.ok?.value?.chats, addrs.length * 2, `fleet resolved remote owner chats: ${JSON.stringify(fleetFirst.ok).slice(0, 300)}`);
      await pion.call(sql, "budget.advance", { ms: 60 }, false);
      const asked = (round) => {
        // Replay the statement with its actual bindings. Only missing keys go to the next lookup.
        let missing = [];
        for (const r of round) {
          if (named(r.sql)) {
            assert.deepEqual(missing, []);
            const found = sql.all(r.sql, r.params);
            const hits = new Set();
            const rows = new Set();
            for (const row of found) {
              assert.equal(row.length, 7);
              const [station, archived, id, req] = row;
              const key = JSON.stringify([station, archived, id, req]);
              assert.ok(!rows.has(key), "an id matching its own session is returned once");
              rows.add(key);
              hits.add(JSON.stringify([station, req]));
            }
            missing = JSON.parse(r.params[0]).filter((pair) => !hits.has(JSON.stringify(pair)));
          } else if (agent(r.sql)) {
            assert.ok(missing.length > 0);
            assert.deepEqual(JSON.parse(r.params[0]), missing);
            missing = [];
          }
        }
        assert.deepEqual(missing, []);
        const qs = round.map((r) => r.sql);
        return { statements: qs.length, named: qs.filter(named).length, agent: qs.filter(agent).length, chatWhole: qs.filter(chatRead).length };
      };
      const moved = jobOf(3, 2, kinds(3, 2).session, "job 2 moved");
      pion.log = [];
      const told = await pion.call(sql, "budget.stationEvent", { station: addrs[3], event: "job", body: moved });
      // (`fleet` is `lazy_when_idle` and coalesces behind `VIEW_COALESCE_MS = 50`; advance past it so its remote-owner batch runs too)
      const toldHeavy = await pion.call(sql, "budget.advance", { ms: 60 });
      const movedRound = asked(pion.log);
      pion.log = [];
      const again = await pion.call(sql, "budget.stationEvent", { station: addrs[3], event: "job", body: moved });
      const againHeavy = await pion.call(sql, "budget.advance", { ms: 60 });
      const againRound = asked(pion.log);
      pion.log = [];
      const snapSame = await pion.call(sql, "budget.stationJobs", { station: addrs[2], body: jobsBy.get(addrs[2]) });
      const snapHeavy = await pion.call(sql, "budget.advance", { ms: 60 });
      const snapRound = asked(pion.log);
      pion.log = null;
      assert.ok(told.ok.some((f) => f.id === 900), `the long jobs said the job moved: ${JSON.stringify(told.ok).slice(0, 300)}`);
      assert.equal([...again.ok, ...againHeavy.ok].filter((f) => f.id === 900 || f.id === 901).length, 0, "a job told again as held says nothing");
      assert.equal([...snapSame.ok, ...snapHeavy.ok].filter((f) => f.id === 900 || f.id === 901).length, 0, "a station's jobs snapshot told again as held says nothing");
      return { moved: movedRound, again: againRound, snapSame: snapRound };
    } finally {
      sql.close();
    }
  }
  const once = await moving(12);
  const triple = await moving(36);
  const tenfold = await moving(120);
  if (process.env.CORE_PERF_PRINT) console.log(JSON.stringify({ once, triple, tenfold }));
  assert.deepEqual(triple, once, "the same statements at 3x the jobs");
  assert.deepEqual(tenfold, once, "the same statements at 10x the jobs");
  // (`longJobs` + coalesced `fleet` remote-owner lookup: what their first views read of the chats named and the
  // sub-agents' chats is kept while no chat or agent row moves (`JobChatsMemo`), so a job moving reads none again;
  // never a chat's record whole)
  assert.deepEqual([once.moved.named, once.moved.agent, once.moved.chatWhole], [0, 0, 0], JSON.stringify(once));
  assert.deepEqual([once.again.named, once.again.agent, once.again.chatWhole], [0, 0, 0], JSON.stringify(once));
  assert.deepEqual([once.snapSame.named, once.snapSame.agent, once.snapSame.chatWhole], [0, 0, 0], JSON.stringify(once));
});

test("budget.sqlRun direct external writes invalidate warm hot-table row_caches and list_caches", async () => {
  const dbPath = path.join(dir, "direct-sqlrun-cache.sqlite");
  await pion.call(null, "budget.open", { workspace, station, email, sub: "s1", openAccount: true, dbPath });
  const ws1 = JSON.stringify({ id: workspace, name: "W-V1", role: "owner", stations: [{ id: "maple", name: "Maple-V1", online: true }] });
  await pion.call(null, "budget.sqlRun", { sql: "INSERT OR REPLACE INTO workspace(id,json) VALUES (?,?)", params: [workspace, ws1] });
  const first = (await pion.call(null, "core.wire", { msg: { id: 910, subscribe: { topic: "stations", scope: workspace } } })).ok.value;
  assert.equal(first.find((r) => r.id === "maple")?.name, "Maple-V1");
  const list1 = (await pion.call(null, "core.wire", { msg: { id: 912, call: "workspaces.list", params: {} } })).ok.ok.workspaces;
  assert.equal(list1.find((w) => w.id === workspace)?.doc?.name, "W-V1");

  const ws2 = JSON.stringify({ id: workspace, name: "W-V2", role: "owner", stations: [{ id: "maple", name: "Maple-V2", online: true }] });
  await pion.call(null, "budget.sqlRun", { sql: "UPDATE workspace SET json=? WHERE id=?", params: [ws2, workspace] });
  const second = (await pion.call(null, "core.wire", { msg: { id: 911, subscribe: { topic: "stations", scope: workspace } } })).ok.value;
  assert.equal(second.find((r) => r.id === "maple")?.name, "Maple-V2");
  const list2 = (await pion.call(null, "core.wire", { msg: { id: 913, call: "workspaces.list", params: {} } })).ok.ok.workspaces;
  assert.equal(list2.find((w) => w.id === workspace)?.doc?.name, "W-V2");
});

test("shallow-cloned nodeSql wrapper shares extState dirty flag across external writes", async () => {
  const sql = nodeSql(path.join(dir, "shallow-clone-extstate.sqlite"));
  const wrapped = { ...sql, all: (q, p) => sql.all(q, p) };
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
    sql.close();
  }
});
