// An account's page held to what it reads whole, at the host's door, as the workspace grows along each way it can
// (`cc_pc_accounts.pion`, `cc_topics_profile_detail.pion`): no number here is of a clock or a machine.
//
// The workspace is the real-size one (`fixtures/pc-scale.json.br`, `client/core-ts/test/real-size.ts`'s overviews,
// written by `scripts/gen-pc-scale-fixture.mjs`), each database made by the TypeScript core's own `migrate` and its
// overviews written as that core writes them, then opened by this core (`parity_cli`'s `viewwork.*`, its `sql.*` asked
// of the test's `node:sqlite`): a database this core never kept accounts of. It grows, one way at a time, from a
// size to ten times it, the account's page holding what it shows the same:
//
//   stations   stations of the workspace none of the account's profiles is on (5 → 50 more)
//   entities   profiles and connects of the account's own station that are not the account (20 → 200 more)
//   members    copies of the account's share on stations of their own (10 → 100; its page shows 8)
//   width      one value of the account's own station grown wide (1 KB → 256 KB)
//
// For each, an account's page (`profileDetail`, by its station and id and by its key), a page of where it may be used
// (`profilePlaces`) and a window of the accounts' list (`profiles` with `rows`) is read where the kept accounts are whole, each read counted whole: the statements asked, the
// rows and bytes they gave, the virtual machine's instructions SQLite ran for them (each statement run again, with what
// it was given, on a copy of the database as it stood, by Python's `sqlite3` with a progress handler called at every
// instruction), what this core allocated for it (`parity_cli` built `--profile=alloc`, the reads' count apart from the
// rest's), the bytes said, and what else was said meanwhile. At ten times, every one of them is as at one (statements and
// rows exactly; instructions, bytes and allocations within `SLACK`), what is said at most 8 KB, and nothing else said.
// The judging is tested too: a scan slipped into what was read, a page said that was not asked, an allocation that grows
// with the size, each must fail it.
//
// What the kept accounts are is held to the core's own (`profile`, the workspace's accounts made whole as before, held
// to the TypeScript core's by `parity-real-size`): every account, by its key and by each of its members, its members,
// owners, lender and the stations it may be used on, as the workspace changes (a station's whitelist turned on where
// the account has no copy, an overview written by the other core, a making cut short).
//
//   PIONC=<pionc> node --test pion/client-core/test/pc-scale-gate.test.mjs
//   PC_GATE_PRINT=1 ... (prints what was counted)

import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync } from "node:zlib";

import { Pion, nodeSql } from "./parity-b6d2-budgets-support.mjs";
import { migrate } from "../../../client/core-ts/src/db/schema.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const fx = JSON.parse(brotliDecompressSync(fs.readFileSync(path.join(repoRoot, "pion/client-core/test/fixtures/pc-scale.json.br"))).toString("utf8"));

/// How far over its count at one size a count at ten may come (instructions, bytes, allocations).
const SLACK = 0.1;
/// The most an account's page says.
const DETAIL_BYTES = 8192;
/// What any topic says at most (`client/core-ts/test/topic-bytes.test.ts`).
const TOPIC_BYTES = 32 * 1024;
/// Reads counted apart, for what they allocate.
const ALLOC_READS = 2;
/// Each way the workspace grows, at one size and at ten.
const DIMS = {
  stations: [5, 50],
  entities: [20, 200],
  members: [10, 100],
  width: [1024, 256 * 1024],
};
const WS = "ws";
const VIEWED = { station: `${WS}/maple`, id: "claude-maple-0" };

const clone = (x) => JSON.parse(JSON.stringify(x));
const base = () => clone(fx.stations);
const byId = (stations, id) => stations.find((s) => s.id === id);

/// A station of its own, `cedar`'s overview with its every id its own and no share of another's.
function unrelated(i) {
  const s = clone(byId(fx.stations, "cedar"));
  const id = `cedar-u${i}`;
  s.id = id;
  s.name = `Cedar ${i}`;
  s.online = true;
  const o = s.overview;
  for (const p of o.profiles) {
    p.id = `${p.id}-u${i}`;
    if (p.email) p.email = `u${i}.${p.email}`;
    if (p.share) p.share = { id: `${p.share.id}-u${i}`, role: "host", host: id, users: [] };
    p.usedBy = (p.usedBy ?? []).map((c) => `${c}-u${i}`);
  }
  for (const c of o.connects) c.id = `${c.id}-u${i}`;
  return s;
}

/// The workspace grown `n` along `dim`.
function workspaceOf(dim, n) {
  const stations = base();
  const maple = byId(stations, "maple");
  if (dim === "stations") {
    for (let i = 0; i < n; i++) stations.push(unrelated(i));
  } else if (dim === "entities") {
    const lone = maple.overview.profiles.find((p) => !p.share && p.id !== VIEWED.id);
    for (let i = 0; i < n; i++) {
      const p = clone(lone);
      p.id = `${lone.id}-e${i}`;
      p.email = `e${i}@acme.dev`;
      p.name = `${lone.name} ${i}`;
      maple.overview.profiles.push(p);
      const c = clone(maple.overview.connects[0]);
      c.id = `${c.id}-e${i}`;
      c.name = `${c.name} ${i}`;
      maple.overview.connects.push(c);
    }
  } else if (dim === "members") {
    const host = maple.overview.profiles.find((p) => p.id === VIEWED.id);
    for (let i = 0; i < n; i++) {
      const s = unrelated(1000 + i);
      const copy = clone(host);
      copy.id = `copy-${i}`;
      copy.share = { id: host.share.id, role: "user", host: "maple", reachable: true };
      copy.serves = true;
      copy.usedBy = [];
      s.overview.profiles = [copy];
      stations.push(s);
      host.share.users.push(s.id);
      if (Array.isArray(host.share.allow)) host.share.allow.push(s.id);
    }
  } else if (dim === "width") {
    maple.overview.agentEnv = [{ name: "WIDE", value: "x".repeat(n) }];
    const other = maple.overview.profiles.find((p) => !p.share && p.id !== VIEWED.id);
    other.notes = "y".repeat(n);
  }
  return stations;
}

let dir;
let bin;
let profBin;
/// Every dimension's measuring, begun once.
const measured = {};

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-scale-gate-"));
  bin = process.env.PION_PARITY_BIN ?? path.join(dir, "parity_cli");
  if (!process.env.PION_PARITY_BIN) execFileSync(pionc(), ["build", "--release", "-o", bin, "pion/client-core/packages/parity_cli"], { cwd: repoRoot, stdio: "inherit" });
  // (the same objects linked with the profiling runtime, counting what each allocation is: no other build)
  profBin = path.join(dir, "parity_cli_alloc");
  const env = { ...process.env };
  delete env.PION_RT_LIB;
  execFileSync(pionc(), ["build", "--release", "--profile=alloc", "-o", profBin, "pion/client-core/packages/parity_cli"], { cwd: repoRoot, stdio: "inherit", env });
  // (every dimension measured beside the tests that come first, each run a process of its own)
  allMeasured().catch(() => {});
});

after(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

function pionc() {
  const real = process.env.PION_CI_COMPILER ?? process.env.PIONC;
  if (real) return real;
  const pin = fs.readFileSync(path.join(repoRoot, "pion/app/TOOLCHAIN"), "utf8").trim();
  const pinned = path.join(os.homedir(), ".cache/pion-ui-toolchain", pin, "bin/pionc");
  return fs.existsSync(pinned) ? pinned : path.join(os.homedir(), ".pion/bin/pionc");
}

/// A raw `PIONPROF 1` profile's managed objects made and their bytes (`core-alloc-gate.test.mjs`' reading of it).
function totalsOf(raw) {
  let count = 0;
  let bytes = 0;
  if (!raw.startsWith("PIONPROF 1\n")) throw new Error(`not a whole PIONPROF 1 profile: ${raw.slice(0, 80)}`);
  for (const line of raw.split("\n")) {
    const f = line.split(" ");
    if (f[0] !== "TAG") continue;
    if (f.length < 14 || !/^\d+$/.test(f[2]) || !/^\d+$/.test(f[3])) throw new Error(`a TAG line cut or spoilt: ${line}`);
    count += Number(f[2]);
    bytes += Number(f[3]);
  }
  return { count, bytes };
}

/// A database the TypeScript core made, its overviews written as it writes them.
function dbOf(stations, name) {
  const file = path.join(dir, `${name}.sqlite`);
  fs.rmSync(file, { force: true });
  const db = nodeSql(file);
  migrate(db);
  for (const s of stations) db.run("INSERT INTO station (address, kind, json, confirmed) VALUES (?, 'overview', ?, 1)", [`${WS}/${s.id}`, JSON.stringify(s.overview)]);
  return { db, file };
}

/// The workspace's record, as the cloud says it.
const wsView = (stations) => ({ id: WS, name: "Acme", rev: 1, members: [{ sub: "s1", email: "me@x.com", role: "owner" }], stations: stations.map((s) => ({ id: s.id, name: s.name, online: s.online, joined: true })) });

/// This core on `db`: signed in, its workspace's stations linked (no sync begun: what is read is what is kept).
async function opened(pion, db, stations) {
  const call = (op, args) => pion.call(db, op, args, false);
  const me = { user: { sub: "s1", email: "me@x.com", name: "Me" }, workspaces: [{ id: WS, name: "Acme", role: "owner" }], relay_urls: [] };
  await call("viewwork.open", { workspace: WS, station: VIEWED.station, email: "me@x.com", sub: "s1", openAccount: true, startMs: fx.now, me });
  for (const s of stations) await call("viewwork.attachStation", { station: `${WS}/${s.id}`, workspace: WS, online: s.online });
  await call("viewwork.cloudWorkspace", { value: wsView(stations) });
}

/// What subscribing `topic` said: its values, by subscription, in order.
const valuesOf = (frames, id) => frames.filter((f) => f.id === id && "value" in f).map((f) => f.value);

let subId = 100;
/// `topic` subscribed and counted: its first value, every frame said meanwhile, what it asked of the database.
async function read(pion, db, topic) {
  const id = ++subId;
  pion.log = [];
  const r = await pion.call(db, "viewwork.wire", { msg: { id, subscribe: topic } });
  const log = pion.log;
  pion.log = null;
  return { id, frames: r.ok, values: valuesOf(r.ok, id), count: r.count, log };
}

/// The instructions SQLite runs for `log`'s statements, run again on a copy of `db` as it stands.
async function vmSteps(db, log) {
  const snap = path.join(dir, `snap-${process.pid}-${++snapId}.sqlite`);
  fs.writeFileSync(snap, db.raw.serialize());
  const run = promisify(execFile)("python3", ["-I", "-c", VM_STEPS, snap]);
  run.child.stdin.end(JSON.stringify(log.filter((l) => l.op === "sql.all").map((l) => [l.sql, l.params])));
  const { stdout } = await run;
  fs.rmSync(snap, { force: true });
  return JSON.parse(stdout);
}
let snapId = 0;

const VM_STEPS = String.raw`
import json, sqlite3, sys
db = sqlite3.connect(sys.argv[1])
n = [0]
def tick():
    n[0] += 1
    return 0
db.set_progress_handler(tick, 1)
steps = 0
for sql, params in json.load(sys.stdin):
    before = n[0]
    db.execute(sql, params).fetchall()
    steps += n[0] - before
print(json.dumps(steps))
`;

/// What one read cost, as judged: statements, rows and bytes read, instructions, bytes said, other frames, writes.
async function costOf(db, r) {
  return {
    statements: r.count.statements,
    rows: r.count.rows,
    bytes: r.count.bytes,
    writes: r.count.writes,
    vm: await vmSteps(db, r.log),
    wire: Buffer.byteLength(JSON.stringify(r.values[0] ?? null), "utf8"),
    others: r.frames.filter((f) => f.id !== r.id).length,
    values: r.values.length,
  };
}

/// The reads an account's page makes once its accounts are kept whole.
const READS = [
  ["detail", { topic: "profileDetail", scope: WS, station: VIEWED.station, id: VIEWED.id }],
  ["detailByKey", null],
  ["places", { topic: "profilePlaces", scope: WS, station: VIEWED.station, id: VIEWED.id, rows: 8 }],
  ["list", { topic: "profiles", scope: WS, rows: 8 }],
];

/// The workspace grown `n` along `dim`, its account's page read where its kept accounts are whole: what each read cost,
/// and what its reads allocated, counted by the profiled `parity_cli` from once its accounts are kept whole
/// (`viewwork.profReset`) to its exit, `ALLOC_READS` rounds of them.
async function measure(dim, n) {
  const stations = workspaceOf(dim, n);
  const { db } = dbOf(stations, `${dim}-${n}`);
  const out = path.join(dir, `${dim}-${n}.pionprof.raw`);
  const env = { ...process.env, PION_PROF_OUT: out, PION_PROF_MODES: "6", PION_PROF_SAMPLE_RATE: "1000000" };
  delete env.PION_PROF_INHERIT;
  const pion = new Pion(profBin, env);
  const costs = {};
  try {
    await opened(pion, db, stations);
    const cold = await read(pion, db, READS[0][1]);
    assert.equal(cold.values[0]?.state, "notReady", `${dim} ${n}: a database this core never kept accounts of: not ready first`);
    assert.equal(cold.values.at(-1)?.state, "fresh", `${dim} ${n}: made whole in the turns after it was asked`);
    const key = cold.values.at(-1).key;
    // (the window the viewed account's row is in, wherever the dimension puts it: found window by window first)
    let cursor;
    for (let pages = 0; ; pages++) {
      const w = (await read(pion, db, { topic: "profiles", scope: WS, rows: 8, ...(cursor ? { cursor } : {}) })).values[0];
      if (w.items.some((x) => x.key === key)) break;
      assert.ok(w.cursor && pages < 100, `${dim} ${n}: the viewed account's row is in a window of the list`);
      cursor = w.cursor;
    }
    const topicOf = (name, topic) => name === "detailByKey" ? { topic: "profileDetail", scope: WS, key } : name === "list" ? { ...topic, ...(cursor ? { cursor } : {}) } : topic;
    await pion.call(db, "viewwork.profReset", {}, false);
    for (let i = 0; i < ALLOC_READS; i++) {
      for (const [name, topic] of READS) {
        const r = await read(pion, db, topicOf(name, topic));
        if (i > 0) continue;
        if (name === "list") {
          assert.ok(r.values[0]?.items?.length > 0, `${dim} ${n} list: a window of it`);
          assert.ok(r.values[0].items.some((x) => x.key === key), `${dim} ${n} list: the window read has the viewed account's row`);
        } else assert.equal(r.values[0]?.state, "fresh", `${dim} ${n} ${name}: fresh`);
        costs[name] = await costOf(db, r);
      }
    }
  } finally {
    await pion.finished();
  }
  const alloc = totalsOf(fs.readFileSync(out, "utf8"));
  return { costs: { ...costs, alloc: { count: alloc.count / ALLOC_READS, bytes: alloc.bytes / ALLOC_READS } } };
}

/// Where the reads at ten times cost more than at one: what fails the gate.
export function faultsOf(dim, small, big) {
  const faults = [];
  for (const name of Object.keys(small)) {
    const a = small[name];
    const b = big[name];
    for (const k of Object.keys(a)) {
      // (a list's row says every station its account is usable on, `where`, as the whole list says it: what it says
      // grows with them, never what it reads; held to the topic's cap below instead)
      if (name === "list" && k === "wire") continue;
      const most = k === "statements" || k === "rows" || k === "writes" || k === "others" || k === "values" ? a[k] : Math.ceil(a[k] * (1 + SLACK));
      if (b[k] > most) faults.push(`${dim} ${name} ${k}: ${a[k]} → ${b[k]}`);
    }
    if (name !== "alloc") {
      if (b.writes !== 0) faults.push(`${dim} ${name}: read wrote ${b.writes}`);
      if (b.others !== 0) faults.push(`${dim} ${name}: said ${b.others} frames not asked`);
      if (b.values !== 1) faults.push(`${dim} ${name}: said ${b.values} values`);
      if (name !== "places" && name !== "list" && b.wire > DETAIL_BYTES) faults.push(`${dim} ${name}: says ${b.wire} bytes, more than ${DETAIL_BYTES}`);
      if (name === "list" && b.wire > TOPIC_BYTES) faults.push(`${dim} ${name}: says ${b.wire} bytes, more than a topic's ${TOPIC_BYTES}`);
    }
  }
  return faults;
}

/// Every dimension's two sizes measured at once (their runs of their own, side by side).
function allMeasured() {
  measured.all ??= Promise.all(Object.entries(DIMS).map(async ([dim, [small, big]]) => {
    const [a, b] = await Promise.all([measure(dim, small), measure(dim, big)]);
    if (process.env.PC_GATE_PRINT) console.log(JSON.stringify({ dim, small: a.costs, big: b.costs }, null, 1));
    return [dim, a.costs, b.costs];
  }));
  return measured.all;
}

test("the judging fails a scan slipped in, a page said that was not asked, and an allocation that grows", async () => {
  const stations = workspaceOf("width", DIMS.width[0]);
  const { db } = dbOf(stations, "self");
  const pion = new Pion(bin);
  try {
    await opened(pion, db, stations);
    await read(pion, db, READS[0][1]);
    const r = await read(pion, db, READS[0][1]);
    const fine = { detail: await costOf(db, r) };
    // (a statement that reads a table whole, run as the read's own: its instructions counted as they ran)
    const scan = { ...r, log: [...r.log, { op: "sql.all", sql: "SELECT count(*) FROM pc_profile WHERE raw LIKE '%x%'", params: [] }] };
    const scanned = { detail: { ...(await costOf(db, scan)), statements: fine.detail.statements } };
    assert.ok(faultsOf("self", fine, scanned).some((f) => / vm: /.test(f)), "a scan's instructions fail it");
    // (another page said while this one was read)
    const noisy = { detail: { ...fine.detail, others: 1 } };
    assert.ok(faultsOf("self", fine, noisy).some((f) => /frames not asked/.test(f)), "a page said that was not asked fails it");
    // (what is allocated growing with the workspace)
    const alloc = { count: 1000, bytes: 64000 };
    assert.ok(faultsOf("self", { alloc }, { alloc: { count: 10000, bytes: 640000 } }).some((f) => /alloc count/.test(f)), "a growing allocation fails it");
    assert.deepEqual(faultsOf("self", fine, fine), [], "the same passes");
  } finally {
    pion.close();
  }
});

// ── what is kept is what the workspace's accounts are ──

/// The list's windows of 5 from `cursor` on, one after another, each as first said.
async function windowsFrom(pion, db, cursor) {
  const out = [];
  for (let n = 0; cursor && n < 100; n++) {
    const page = (await read(pion, db, { topic: "profiles", scope: WS, rows: 5, cursor })).values[0];
    out.push(...page.items);
    cursor = page.cursor;
  }
  return out;
}

/// Each account of the workspace (those of `only`'s keys, where given) as this core made it whole before (`profile`),
/// and as it is kept: the same; and the list whole, its windows one after another.
async function sameAsWhole(pion, db, what, only) {
  const rows = (await read(pion, db, { topic: "profiles", scope: WS })).values[0];
  assert.ok(rows.items.length > 0, `${what}: accounts listed`);
  // (the list a window at a time, of what is kept by its own index: the same rows in the same order)
  const windowed = [];
  let cursor;
  for (let n = 0; n < 100; n++) {
    const page = (await read(pion, db, { topic: "profiles", scope: WS, rows: 5, ...(cursor ? { cursor } : {}) })).values.at(-1);
    assert.equal(page.total, rows.items.length, `${what}: its total`);
    assert.equal(page.attention, rows.attention, `${what}: how many need a look`);
    windowed.push(...page.items);
    cursor = page.cursor;
    if (!cursor) break;
  }
  assert.deepEqual(windowed, rows.items, `${what}: the list's windows, one after another, are the list`);
  for (const row of rows.items) {
    if (only && !only.includes(row.key)) continue;
    const whole = (await read(pion, db, { topic: "profile", scope: WS, key: row.key })).values[0];
    const kept = (await read(pion, db, { topic: "profileDetail", scope: WS, key: row.key })).values.at(-1);
    assert.equal(kept.state, "fresh", `${what} ${row.key}: fresh`);
    const a = kept.account;
    const members = whole.members;
    // (a host's words name the first 8 stations it lends to, a page's worth: the rest are its own page's to list)
    const lent = (m, k) => (m.about === k.about || (m.about.startsWith(k.about) && k.about.split("、").length >= 8) ? { ...m, about: k.about } : m);
    const shown = members.slice(0, 8).map((m, i) => (a.items[i] ? lent(m, a.items[i]) : m));
    const owners = members.filter((m) => m.role !== "user").length;
    assert.deepEqual(
      { key: a.key, group: a.group, title: a.title, members: a.members, owners: a.owners, several: a.several, items: a.items, station: kept.station.station, profile: kept.profile.id },
      { key: whole.key, group: whole.group, title: whole.title, members: members.length, owners, several: owners > 1, items: shown, station: whole.station, profile: whole.profile.id },
      `${what} ${row.key}: the account as made whole`,
    );
    const lender = members.find((m) => m.role === "host");
    assert.deepEqual(a.lender ?? null, lender && a.lender ? lent(lender, a.lender) : lender ?? null, `${what} ${row.key}: its host's member`);
    const places = (await read(pion, db, { topic: "profilePlaces", scope: WS, key: row.key, rows: 200 })).values.at(-1);
    assert.deepEqual(places.items.map(({ allowed, ...x }) => x), whole.stations, `${what} ${row.key}: the stations it may be used on`);
    // (each member's page of it, where it has few; else its first, one between and its last)
    const asked = members.length <= 3 ? members : [members[0], members[Math.floor(members.length / 2)], members.at(-1)];
    for (const m of asked) {
      const at = (await read(pion, db, { topic: "profileDetail", scope: WS, station: m.station, id: m.profileId })).values.at(-1);
      assert.equal(at.key, row.key, `${what} ${m.station}/${m.profileId}: of ${row.key}`);
    }
  }
}

test("what is kept of the workspace's accounts is what they are, as it changes", async () => {
  const stations = workspaceOf("members", 12);
  // (an account shared to follow the whitelist, with a station of no copy of it whose whitelist is turned on below)
  const maple = byId(stations, "maple");
  const auto = maple.overview.profiles.find((p) => p.id === "claude-maple-1");
  auto.share = { ...auto.share, allowAuto: true };
  delete auto.share.allow;
  const { db } = dbOf(stations, "same");
  let pion = new Pion(bin);
  try {
    await opened(pion, db, stations);
    // (a window read before its accounts were ever kept whole, made of the list whole; the next of what is kept:
    // one cursor, no row left out or said twice)
    const cold = (await read(pion, db, { topic: "profiles", scope: WS, rows: 5 })).values[0];
    assert.ok(cold.cursor && cold.items.length === 5, "not ready: a window of the list made whole");
    const madeNow = await read(pion, db, READS[0][1]);
    assert.equal(madeNow.values.at(-1).state, "fresh", "then kept whole");
    const whole = (await read(pion, db, { topic: "profiles", scope: WS })).values[0].items;
    assert.deepEqual([...cold.items, ...(await windowsFrom(pion, db, cold.cursor))], whole, "a window not ready, then the kept list's after it: the list");
    // (and the other way: a window of what is kept, then one of the list made whole again, its view let go of)
    const warm = (await read(pion, db, { topic: "profiles", scope: WS, rows: 5 })).values[0];
    db.exec("DELETE FROM pc_view_gen");
    const next = (await read(pion, db, { topic: "profiles", scope: WS, rows: 5, cursor: warm.cursor })).values[0];
    assert.deepEqual([...warm.items, ...next.items, ...(next.cursor ? await windowsFrom(pion, db, next.cursor) : [])], whole, "a window of what is kept, then the list made whole's after it: the list");
    await read(pion, db, READS[0][1]);
    await sameAsWhole(pion, db, "made");
    // (a station of no copy of it on the whitelist now: where the account may be used moves)
    const cedar = clone(byId(stations, "cedar").overview);
    cedar.autoChats = { ...cedar.autoChats, enabled: !cedar.autoChats?.enabled };
    await pion.call(db, "viewwork.stationEvent", { station: `${WS}/cedar`, event: "overview", body: cedar }, false);
    const after = (await read(pion, db, { topic: "profile", scope: WS, station: VIEWED.station, id: "claude-maple-1" })).values[0];
    const afterPlaces = (await read(pion, db, { topic: "profilePlaces", scope: WS, station: VIEWED.station, id: "claude-maple-1", rows: 200 })).values.at(-1);
    assert.deepEqual(afterPlaces.items.map(({ allowed, ...x }) => x), after.stations, "whitelisted: the stations it may be used on, as made whole");
    const follows = (await read(pion, db, { topic: "profilePlaces", scope: WS, station: VIEWED.station, id: "claude-maple-1", rows: 200 })).values.at(-1);
    assert.equal(follows.items.find((x) => x.id === "cedar").allowed, cedar.autoChats.enabled === true, "a station of no copy on the whitelist: allowed as it is on it");
    // (the other core wrote an overview while this one was not looking: stale till read again)
    const renamed = clone(maple.overview);
    renamed.profiles.find((p) => p.id === VIEWED.id).name = "Renamed";
    db.run("UPDATE station SET json = ? WHERE address = ? AND kind = 'overview'", [JSON.stringify(renamed), VIEWED.station]);
    const stale = await read(pion, db, READS[0][1]);
    assert.equal(stale.values[0].state, "stale", "written by the other core: stale first");
    assert.equal(stale.values.at(-1).state, "fresh", "then made whole");
    assert.equal(stale.values.at(-1).profile.name, "Renamed", "what it wrote");
    pion.close();
    // (a making cut short: its view not written whole, what it made left, every station marked)
    const cut = db.all("SELECT key FROM pc_account ORDER BY ws, key LIMIT 3").map((r) => r[0]);
    db.exec("DELETE FROM pc_view_gen; INSERT OR IGNORE INTO pc_dirty (address) SELECT address FROM station WHERE kind = 'overview'; DELETE FROM pc_account WHERE key IN (SELECT key FROM pc_account ORDER BY ws, key LIMIT 3)");
    pion = new Pion(bin);
    await opened(pion, db, stations);
    const again = await read(pion, db, READS[0][1]);
    assert.equal(again.values[0].state, "notReady", "a making cut short: not ready");
    assert.equal(again.values.at(-1).state, "fresh", "made whole again");
    // (the list whole, and the accounts the making left out made again: the rest are as the first making's above)
    await sameAsWhole(pion, db, "made again", cut);
    pion.close();
    // (a run after, what the run before kept whole: the viewed account's station goes down before anything is read)
    pion = new Pion(bin);
    await opened(pion, db, stations);
    await pion.call(db, "viewwork.link", { station: VIEWED.station, state: "offline" }, false);
    const down = await read(pion, db, READS[0][1]);
    assert.equal(down.values[0].state, "stale", "a station's link moved before the kept view was read: stale, never fresh");
    assert.equal(down.values.at(-1).state, "fresh", "then made whole of it");
    assert.equal(down.values.at(-1).station.online, false, "its station said down");
    await sameAsWhole(pion, db, "a station down as a run began", [down.values.at(-1).key]);
  } finally {
    pion.close();
  }
});

// (the dimensions measured as the tests above ran: begun in `before`)
for (const dim of Object.keys(DIMS)) {
  test(`an account's page reads as much at ten times the workspace's ${dim} as at one`, async () => {
    const [, a, b] = (await allMeasured()).find(([d]) => d === dim);
    assert.deepEqual(faultsOf(dim, a, b), []);
  });
}
