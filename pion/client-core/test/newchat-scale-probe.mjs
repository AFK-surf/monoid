// Probe (not a gate yet): what one `newChat` refresh costs as the workspace's stations grow, and which station events
// make it again. The real-size workspace (`fixtures/pc-scale.json.br`) grown to N stations, a database the TypeScript
// core made, this core on it (`parity_cli` viewwork), `newChat` subscribed; then one event of each kind on a station
// that is not the one the page starts on (and on the one it does), each counted: whether `newChat` was made again
// (`newChatRuns`), the statements/rows/bytes it asked of SQLite, overviews read whole and their bytes, station rows
// made, the frame said for it and its size.
//
//   PION_PARITY_BIN=<parity_cli> node pion/client-core/test/newchat-scale-probe.mjs [1,12,120]
//
// `PROBE_MINUTE=1` replays one minute instead (`PROBE_METERS=all|half|none`: how many readings move what a row shows);
// `PROBE_NOAUTO=1` leaves every station off the automatic assignment's allowlist; `PROBE_OUT=<dir>` writes the
// figures there as JSON.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Pion } from "./parity-b6d2-budgets-support.mjs";
import { WS, byId, clone, dbOf, fx, opened } from "./pc-scale-gate-support.mjs";

const sizes = (process.argv[2] ?? "1,12,120").split(",").map(Number);
const bin = process.env.PION_PARITY_BIN;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "newchat-probe-"));

function unrelated(i) {
  const s = clone(byId(fx.stations, "cedar"));
  const id = `cedar-u${i}`;
  s.id = id;
  s.name = `Cedar ${i}`;
  s.online = true;
  for (const p of s.overview.profiles) {
    p.id = `${p.id}-u${i}`;
    if (p.email) p.email = `u${i}.${p.email}`;
    if (p.share) p.share = { id: `${p.share.id}-u${i}`, role: "host", host: id, users: [] };
    p.usedBy = (p.usedBy ?? []).map((c) => `${c}-u${i}`);
  }
  for (const c of s.overview.connects) c.id = `${c.id}-u${i}`;
  return s;
}

function workspace(n) {
  const base = clone(fx.stations);
  // (no station on the automatic assignment's allowlist: every station up is asked whether the policy is in force)
  if (process.env.PROBE_NOAUTO) for (const s of base) delete s.overview.autoChats;
  if (n === 1) return [byId(base, "maple")];
  const out = base.slice(0, Math.min(n, base.length));
  for (let i = out.length; i < n; i++) out.push(unrelated(i));
  return out;
}

// (a station says its machine every 10 s: its clock, uptime and resident size always move; `busy` its CPU, `jitter`
// a move of its load too small for what a row shows)
let clock = 1_000;
const reading = (busy, jitter = 0) => {
  clock += 10_000;
  return {
    hostname: "studio", os: "macOS 26.1", arch: "arm64", cpus: 16, cpuModel: "Apple M4 Max", load: 0.2 + jitter, cpuBusy: busy + jitter,
    uptimeSec: 90_000 + clock / 1000, memory: { totalBytes: 68719476736, usedBytes: 34359738368, swapUsedBytes: 0 },
    disk: { path: "/", totalBytes: 1000000000000, freeBytes: 400000000000 }, stationRssBytes: 222298112 + clock, checkedAt: clock,
  };
};

async function probe(n) {
  const stations = workspace(n);
  const { db } = dbOf(dir, stations, `ws-${n}`);
  const pion = new Pion(bin);
  const rows = [];
  try {
    await opened(pion, db, stations);
    await pion.call(db, "viewwork.settled", { workspace: WS }, false);
    const call = (op, args) => pion.call(db, op, args);
    // every station's machine said once (as on a running app)
    for (const s of stations) await call("viewwork.memoryTold", { station: `${WS}/${s.id}`, event: "host", body: reading(0.1) });
    await call("viewwork.counters", {});
    const t0 = performance.now();
    const sub = await call("viewwork.wire", { msg: { id: 900, subscribe: { topic: "newChat", scope: WS }, keyed: true } });
    const c0 = (await call("viewwork.counters", {})).ok;
    const first = sub.ok.filter((f) => f.id === 900);
    const v = first.find((f) => "value" in f)?.value;
    const picked = v?.station?.station ?? "";
    rows.push({ event: "subscribe (first value)", runs: c0.newChatRuns, ...sqlOf(sub.count), ov: c0.overviewsRead, ovKB: kb(c0.overviewBytesRead), rowsMade: c0.stationRowsMade, frameB: bytes(first), stations: v?.stations?.length, picked, ms: Math.round((performance.now() - t0) * 10) / 10 });
    const other = stations.map((s) => `${WS}/${s.id}`).find((a) => a !== picked && stations.find((s) => `${WS}/${s.id}` === a)?.online) ?? picked;
    const ovOf = (addr) => clone(stations.find((s) => `${WS}/${s.id}` === addr).overview);
    const events = [
      ["host reading changed (other station)", "memoryTold", { station: other, event: "host", body: reading(0.37) }],
      ["host reading, its row the same (other station)", "memoryTold", { station: other, event: "host", body: reading(0.37, 0.0001) }],
      ["overview counts.running (other)", "stationEvent", { station: other, event: "overview", body: (() => { const o = ovOf(other); o.counts = { ...(o.counts ?? {}), running: 7 }; return o; })() }],
      ["overview interrupted/slackUsers (other)", "stationEvent", { station: other, event: "overview", body: (() => { const o = ovOf(other); o.counts = { ...(o.counts ?? {}), running: 7 }; o.interrupted = (o.interrupted ?? 0) + 1; return o; })() }],
      ["overview quota tick (other)", "stationEvent", { station: other, event: "overview", body: (() => { const o = ovOf(other); o.counts = { ...(o.counts ?? {}), running: 7 }; o.interrupted = (o.interrupted ?? 0) + 1; const p = o.profiles.find((x) => x.quota?.windows?.length); if (p) p.quota.windows[0].usedPercent = (p.quota.windows[0].usedPercent ?? 0) + 1; return o; })() }],
      ["overview same again (other)", "stationEvent", { station: other, event: "overview", body: null }],
      ["overview counts.running (picked)", "stationEvent", { station: picked, event: "overview", body: (() => { const o = ovOf(picked); o.counts = { ...(o.counts ?? {}), running: 5 }; return o; })() }],
      ["overview interrupted (picked)", "stationEvent", { station: picked, event: "overview", body: (() => { const o = ovOf(picked); o.counts = { ...(o.counts ?? {}), running: 5 }; o.interrupted = (o.interrupted ?? 0) + 3; return o; })() }],
      ["overview quota tick (other), after it", "stationEvent", { station: other, event: "overview", body: (() => { const o = ovOf(other); o.counts = { ...(o.counts ?? {}), running: 7 }; o.interrupted = (o.interrupted ?? 0) + 1; const p = o.profiles.find((x) => x.quota?.windows?.length); if (p) p.quota.windows[0].usedPercent = (p.quota.windows[0].usedPercent ?? 0) + 2; return o; })() }],
    ];
    let last = null;
    for (const [name, op, args] of events) {
      const a = args.body === null ? { ...args, body: last } : args;
      if (op === "stationEvent") last = a.body;
      const t0 = performance.now();
      const r = await call(`viewwork.${op}`, a);
      const ms = Math.round((performance.now() - t0) * 10) / 10;
      // (a refresh said on a later turn too)
      const r2 = await call("viewwork.advance", { ms: 0 });
      const c = (await call("viewwork.counters", {})).ok;
      const frames = [...r.ok, ...r2.ok].filter((f) => f.id === 900);
      rows.push({ event: name, runs: c.newChatRuns, ...sqlOf(sum(r.count, r2.count)), ov: c.overviewsRead, ovKB: kb(c.overviewBytesRead), rowsMade: c.stationRowsMade, frameB: bytes(frames), frames: frames.length, ms, said: JSON.stringify(frames).slice(0, 600) });
    }
  } finally {
    await pion.finished();
    db.close();
  }
  return rows;
}

const kb = (b) => Math.round(b / 102.4) / 10;
const bytes = (frames) => frames.reduce((s, f) => s + Buffer.byteLength(JSON.stringify(f)), 0);
const sum = (a, b) => ({ statements: a.statements + b.statements, rows: a.rows + b.rows, bytes: a.bytes + b.bytes, by: a.by });
const sqlOf = (c) => ({ stmts: c.statements, sqlRows: c.rows, sqlKB: kb(c.bytes), by: c.by });

/// One minute as a running app sees it with 12 stations: each says its machine every 10 s (72 readings: the CPU meter
/// moving in each (`all`), every other one (`half`) or none (`none`), its clock always), `newChat` and the sidebar's
/// `stations` held; then each host-touched topic alone, per reading.
async function minute(n) {
  const stations = workspace(n);
  const { db } = dbOf(dir, stations, `minute-${n}`);
  const pion = new Pion(bin);
  const out = {};
  try {
    await opened(pion, db, stations);
    await pion.call(db, "viewwork.settled", { workspace: WS }, false);
    const call = (op, args) => pion.call(db, op, args);
    for (const s of stations) await call("viewwork.memoryTold", { station: `${WS}/${s.id}`, event: "host", body: reading(0.1) });
    await call("viewwork.wireBatch", { msgs: [{ id: 900, subscribe: { topic: "newChat", scope: WS }, keyed: true }, { id: 901, subscribe: { topic: "stations", scope: WS }, keyed: true }] });
    await call("viewwork.counters", {});
    const tot = { statements: 0, rows: 0, bytes: 0 };
    let frames = 0;
    let frameBytes = 0;
    for (let round = 0; round < 6; round++) {
      for (let i = 0; i < stations.length; i++) {
        const meters = process.env.PROBE_METERS ?? "all";
        const moves = meters === "all" || (meters === "half" && (round + i) % 2 === 0);
        const r = await call("viewwork.memoryTold", { station: `${WS}/${stations[i].id}`, event: "host", body: moves ? reading(((round * 7 + i * 3) % 60) / 100 + 0.05) : reading(0.1, ((round + i) % 3) / 10_000) });
        const r2 = await call("viewwork.advance", { ms: 0 });
        for (const c of [r.count, r2.count]) { tot.statements += c.statements; tot.rows += c.rows; tot.bytes += c.bytes; }
        const fs2 = [...r.ok, ...r2.ok].filter((f) => f.id === 900 || f.id === 901);
        frames += fs2.length;
        frameBytes += bytes(fs2);
      }
    }
    const c = (await call("viewwork.counters", {})).ok;
    out.minute = { readings: 6 * stations.length, newChatRuns: c.newChatRuns, stationsRuns: c.stationsRuns, rowsMade: c.stationRowsMade, stmts: tot.statements, sqlRows: tot.rows, sqlKB: kb(tot.bytes), ovReads: c.overviewsRead, ovKB: kb(c.overviewBytesRead), frames, frameKB: kb(frameBytes) };
  } finally {
    await pion.finished();
    db.close();
  }
  // each topic a host reading tells again (`host_touched_refresh`), held alone, one reading of another station
  out.topics = {};
  const st0 = `${WS}/${stations[0].id}`;
  const st1 = `${WS}/${stations[1]?.id ?? stations[0].id}`;
  for (const [name, topic] of [["host", { topic: "host", station: st0 }], ["way", { topic: "way", station: st0 }], ["station", { topic: "station", scope: WS, station: st0 }], ["stations", { topic: "stations", scope: WS }], ["newChat", { topic: "newChat", scope: WS }]]) {
    const { db: db2 } = dbOf(dir, stations, `topic-${n}-${name}`);
    const p2 = new Pion(bin);
    try {
      await opened(p2, db2, stations);
      await p2.call(db2, "viewwork.settled", { workspace: WS }, false);
      const call = (op, args) => p2.call(db2, op, args);
      for (const s of stations) await call("viewwork.memoryTold", { station: `${WS}/${s.id}`, event: "host", body: reading(0.1) });
      await call("viewwork.wire", { msg: { id: 900, subscribe: topic, keyed: true } });
      await call("viewwork.counters", {});
      const r = await call("viewwork.memoryTold", { station: st1, event: "host", body: reading(0.42) });
      const r2 = await call("viewwork.advance", { ms: 0 });
      out.topics[name] = { stmts: r.count.statements + r2.count.statements, sqlKB: kb(r.count.bytes + r2.count.bytes), frames: [...r.ok, ...r2.ok].filter((f) => f.id === 900).length };
    } finally {
      await p2.finished();
      db2.close();
    }
  }
  return out;
}

const all = {};
if (process.env.PROBE_MINUTE) {
  for (const n of sizes) {
    all[n] = await minute(n);
    console.log(`\n== minute, ${n} stations ==`);
    console.log(JSON.stringify(all[n], null, 1));
  }
  if (process.env.PROBE_OUT) fs.writeFileSync(path.join(process.env.PROBE_OUT, `newchat-minute-${process.env.PROBE_METERS ?? "all"}${process.env.PROBE_NOAUTO ? "-noauto" : ""}.json`), JSON.stringify(all, null, 1));
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(0);
}
for (const n of sizes) {
  all[n] = await probe(n);
  console.log(`\n== ${n} stations ==`);
  console.table(all[n].map(({ said, by, ...r }) => r));
}
if (process.env.PROBE_OUT) fs.writeFileSync(path.join(process.env.PROBE_OUT, `newchat-probe${process.env.PROBE_NOAUTO ? "-noauto" : ""}.json`), JSON.stringify(all, null, 1));
fs.rmSync(dir, { recursive: true, force: true });
