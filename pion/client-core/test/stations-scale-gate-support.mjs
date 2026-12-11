// What one station's event costs the stations' list and a new chat's page held open (`stations` and `newChat` both
// subscribed, as the app's sidebar and its new chat page hold them), at a workspace of `n` stations: the real-size
// workspace (`fixtures/pc-scale.json.br`) grown with stations none of whose profiles the page reads, a database the
// TypeScript core made, this core on it (`parity_cli` viewwork). For each kind of event (`EVENTS`), on a station that is
// not the one the page starts on (`other`) or on that one (`picked`): how often each page was made again, the
// statements asked of SQLite in all and those that wrote, the overviews' bytes read whole, and the stations' rows made.

import { Pion } from "./parity-b6d2-budgets-support.mjs";
import { WS, byId, clone, dbOf, fx, opened, vmStepsOf } from "./pc-scale-gate-support.mjs";

/// A station like `cedar` (`n`th of its kind), its profiles and connects its own.
function grown(i) {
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

/// The real-size workspace grown to `n` stations.
export function stationsOf(n) {
  const base = clone(fx.stations);
  const out = base.slice(0, Math.min(n, base.length));
  for (let i = out.length; i < n; i++) out.push(grown(i));
  return out;
}

/// A machine's reading as a station says one every ten seconds: its clock, uptime and resident size moved each time;
/// `busy` its CPU's, `jitter` a move of its load too small for what a row shows.
export function readingAt(t, busy, jitter = 0) {
  return {
    hostname: "studio", os: "macOS 26.1", arch: "arm64", cpus: 16, cpuModel: "Apple M4 Max", load: 0.2 + jitter, cpuBusy: busy + jitter,
    uptimeSec: 90_000 + t * 10, memory: { totalBytes: 68719476736, usedBytes: 34359738368, swapUsedBytes: 0 },
    disk: { path: "/", totalBytes: 1000000000000, freeBytes: 400000000000 }, stationRssBytes: 222298112 + t, checkedAt: 1_000 + t * 10_000,
  };
}

const counts = (o, edit) => { const x = clone(o); edit(x); return x; };

/// Each kind of event, whether it changes what either page shows (`moves`), whether it must write nothing to SQLite
/// (`noWrites`), and what it is told.
export const EVENTS = [
  ["host reading, its row the same", "other", false, true, (_o, t) => ["memoryTold", { event: "host", body: readingAt(t, 0.1, 0.0001) }]],
  ["overview-patch: readings only", "other", false, true, (o, t) => {
    const set = { processes: [{ pid: 900 + t, name: "node" }], machine: { ...(o.machine ?? {}), uptimeSec: 90_000 + t * 10 } };
    if (o.disk && typeof o.disk.freeBytes === "number") set.disk = { ...o.disk, freeBytes: Math.max(0, o.disk.freeBytes - 1024) };
    return ["stationEvent", { event: "overview-patch", body: { set, del: [] } }];
  }],
  ["overview: a tick no page reads", "other", false, false, (o) => ["stationEvent", { event: "overview", body: counts(o, (x) => { x.interrupted = (x.interrupted ?? 0) + 1; }) }]],
  ["overview: a profile's quota", "other", false, false, (o) => ["stationEvent", { event: "overview", body: counts(o, (x) => { const p = x.profiles.find((y) => y.quota?.windows?.length); if (p) p.quota.windows[0].usedPercent = (p.quota.windows[0].usedPercent ?? 0) + 1; }) }]],
  ["overview: a tick no page reads", "picked", false, false, (o) => ["stationEvent", { event: "overview", body: counts(o, (x) => { x.interrupted = (x.interrupted ?? 0) + 2; }) }]],
  ["host reading, its meters moved", "other", true, true, (_o, t) => ["memoryTold", { event: "host", body: readingAt(t, 0.47) }]],
  ["overview: agents at work", "other", true, false, (o) => ["stationEvent", { event: "overview", body: counts(o, (x) => { x.counts = { ...(x.counts ?? {}), running: 7 }; }) }]],
  ["overview: agents at work", "picked", true, false, (o) => ["stationEvent", { event: "overview", body: counts(o, (x) => { x.counts = { ...(x.counts ?? {}), running: 5 }; }) }]],
  ["non-overview station doc + host reading, its meters moved", "other", true, false, (_o, t) => ["steps", [["stationDocPut", { kind: "usage", body: { updatedAt: t } }], ["memoryTold", { event: "host", body: readingAt(t, 0.61) }]]]],
  ["host reading, its meters moved after all other stations ticked", "other", true, true, (_o, t) => ["afterAllOtherTicks", ["memoryTold", { event: "host", body: readingAt(t, 0.73) }]]],
];

const writes = (by) => Object.entries(by ?? {}).reduce((s, [q, k]) => s + (/^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(q) ? k : 0), 0);

/// Each event of `EVENTS` told once at `n` stations, both pages held: what each cost.
export async function eventsAt(bin, dir, n) {
  const stations = stationsOf(n);
  const { db } = dbOf(dir, stations, `stations-gate-${n}`);
  const pion = new Pion(bin);
  const out = [];
  try {
    await opened(pion, db, stations);
    await pion.call(db, "viewwork.settled", { workspace: WS }, false);
    const call = (op, args) => pion.call(db, op, args);
    let t = 0;
    // (each station's machine said, and its overview as its stream says it, once: as on a running app, where what an
    // overview said before is held to tell what the next moved; one written as the database has it already is not)
    const held = new Map();
    for (const s of stations) {
      const ov = counts(s.overview, (x) => { x.interrupted = (x.interrupted ?? 0) + 1000; });
      held.set(`${WS}/${s.id}`, ov);
      await call("viewwork.memoryTold", { station: `${WS}/${s.id}`, event: "host", body: readingAt(t, 0.1) });
      await call("viewwork.stationEvent", { station: `${WS}/${s.id}`, event: "overview", body: ov });
    }
    const sub = await call("viewwork.wireBatch", { msgs: [{ id: 900, subscribe: { topic: "newChat", scope: WS }, keyed: true }, { id: 901, subscribe: { topic: "stations", scope: WS }, keyed: true }] });
    await call("viewwork.counters", {});
    const picked = sub.ok.find((f) => f.id === 900 && "value" in f)?.value?.station?.station ?? `${WS}/${stations[0].id}`;
    const other = stations.map((s) => `${WS}/${s.id}`).find((a) => a !== picked);
    for (const [name, on, moves, noWrites, make] of EVENTS) {
      t += 1;
      const station = on === "picked" ? picked : other;
      const [op, args] = make(held.get(station), t);
      if (op === "afterAllOtherTicks") {
        // Send an irrelevant overview tick to every non-picked station first, then measure the single visible move.
        for (const s of stations) {
          const addr = `${WS}/${s.id}`;
          if (addr === picked) continue;
          const nextOv = counts(held.get(addr), (x) => { x.interrupted = (x.interrupted ?? 0) + 1; });
          held.set(addr, nextOv);
          await call("viewwork.stationEvent", { station: addr, event: "overview", body: nextOv });
        }
        await call("viewwork.advance", { ms: 0 });
        await call("viewwork.counters", {});
      }
      let steps = op === "steps" ? args : op === "afterAllOtherTicks" ? [args] : [[op, args]];
      let statements = 0;
      let writeCount = 0;
      const ncFrames = [];
      const stFrames = [];
      let by;
      pion.log = [];
      for (const [subOp, subArgs] of steps) {
        if (subOp === "stationEvent" && subArgs.event === "overview") held.set(station, subArgs.body);
        const r = await call(`viewwork.${subOp}`, { station, ...subArgs });
        statements += r.count.statements;
        writeCount += writes(r.count.by);
        for (const f of r.ok) {
          if (f.id === 900) ncFrames.push(f);
          if (f.id === 901) stFrames.push(f);
        }
        if (process.env.STATIONS_GATE_BY) by = { ...(by ?? {}), ...r.count.by };
      }
      // (a page said on a later turn too)
      const r2 = await call("viewwork.advance", { ms: 0 });
      for (const f of r2.ok) {
        if (f.id === 900) ncFrames.push(f);
        if (f.id === 901) stFrames.push(f);
      }
      const log = pion.log;
      pion.log = null;
      const [vm] = await vmStepsOf(dir, db, [log]);
      const c = (await call("viewwork.counters", {})).ok;
      if (typeof c.stationRowsUnaccounted !== "number") {
        throw new Error(`viewwork.counters missing numeric stationRowsUnaccounted: ${JSON.stringify(c)}`);
      }
      const hasTarget = (f) => ("value" in f || "delta" in f) && JSON.stringify(f).includes(station);
      const payloadOk = !moves || (ncFrames.some(hasTarget) && stFrames.some(hasTarget));
      out.push({
        event: `${name} (${on})`, moves, noWrites, newChatRuns: c.newChatRuns, stationsRuns: c.stationsRuns, rowsMade: c.stationRowsMade,
        unaccounted: c.stationRowsUnaccounted,
        statements: statements + r2.count.statements, writes: writeCount + writes(r2.count.by),
        vm,
        overviewBytes: c.overviewBytesRead,
        saidNewChat: ncFrames.length,
        saidStations: stFrames.length,
        payloadOk,
        by,
      });
    }
  } finally {
    await pion.finished();
    db.close();
  }
  out.push(...await degradedScenarioAt(bin, dir, n, "offline"));
  out.push(...await degradedScenarioAt(bin, dir, n, "missing-overview"));
  return out;
}

/// Measure moving events at `n` stations when most stations are offline & never contacted (`offline`, both host
/// reading and online overview write) or when half the stations have no overview in SQLite (`missing-overview`).
async function degradedScenarioAt(bin, dir, n, mode) {
  const stations = stationsOf(n);
  if (mode === "offline") {
    for (let i = 2; i < stations.length; i++) stations[i].online = false;
  }
  const { db } = dbOf(dir, stations, `stations-gate-${mode}-${n}`);
  if (mode === "missing-overview") {
    for (let i = 2; i < stations.length; i += 2) {
      const addr = `${WS}/${stations[i].id}`;
      db.raw.prepare("DELETE FROM station WHERE address = ? AND kind = 'overview'").run(addr);
    }
  }
  const pion = new Pion(bin);
  try {
    await opened(pion, db, stations);
    await pion.call(db, "viewwork.settled", { workspace: WS }, false);
    const call = (op, args) => pion.call(db, op, args);
    const held = new Map();
    for (let i = 0; i < stations.length; i++) {
      if (mode === "offline" && i >= 2) continue;
      if (mode === "missing-overview" && i >= 2 && i % 2 === 0) continue;
      const s = stations[i];
      const addr = `${WS}/${s.id}`;
      const ov = counts(s.overview, (x) => { x.interrupted = (x.interrupted ?? 0) + 1000; });
      held.set(addr, ov);
      await call("viewwork.memoryTold", { station: addr, event: "host", body: readingAt(0, 0.1) });
      await call("viewwork.stationEvent", { station: addr, event: "overview", body: ov });
    }
    const sub = await call("viewwork.wireBatch", { msgs: [{ id: 900, subscribe: { topic: "newChat", scope: WS }, keyed: true }, { id: 901, subscribe: { topic: "stations", scope: WS }, keyed: true }] });
    await call("viewwork.counters", {});
    const picked = sub.ok.find((f) => f.id === 900 && "value" in f)?.value?.station?.station ?? `${WS}/${stations[0].id}`;
    const other = [0, 1].map((i) => `${WS}/${stations[i].id}`).find((a) => a !== picked) ?? `${WS}/${stations[1].id}`;
    const measureSteps = async (label, noWrites, targetStation, stepList) => {
      let statements = 0;
      let writeCount = 0;
      const ncFrames = [];
      const stFrames = [];
      pion.log = [];
      for (const [op, args] of stepList) {
        const r = await call(op, args);
        statements += r.count.statements;
        writeCount += writes(r.count.by);
        for (const f of r.ok) {
          if (f.id === 900) ncFrames.push(f);
          if (f.id === 901) stFrames.push(f);
        }
      }
      const r2 = await call("viewwork.advance", { ms: 0 });
      for (const f of r2.ok) {
        if (f.id === 900) ncFrames.push(f);
        if (f.id === 901) stFrames.push(f);
      }
      const log = pion.log;
      pion.log = null;
      const [vm] = await vmStepsOf(dir, db, [log]);
      const c = (await call("viewwork.counters", {})).ok;
      if (typeof c.stationRowsUnaccounted !== "number") {
        throw new Error(`viewwork.counters missing numeric stationRowsUnaccounted: ${JSON.stringify(c)}`);
      }
      const hasTarget = (f) => ("value" in f || "delta" in f) && JSON.stringify(f).includes(targetStation);
      return {
        event: label, moves: true, noWrites, newChatRuns: c.newChatRuns, stationsRuns: c.stationsRuns, rowsMade: c.stationRowsMade,
        unaccounted: c.stationRowsUnaccounted,
        statements: statements + r2.count.statements, writes: writeCount + writes(r2.count.by),
        vm,
        overviewBytes: c.overviewBytesRead,
        saidNewChat: ncFrames.length,
        saidStations: stFrames.length,
        payloadOk: ncFrames.some(hasTarget) && stFrames.some(hasTarget),
      };
    };
    const results = [];
    const label = mode === "offline"
      ? "host reading, its meters moved with most stations offline (other)"
      : "host reading, its meters moved with half stations missing overview (other)";
    results.push(await measureSteps(label, true, other, [["viewwork.memoryTold", { station: other, event: "host", body: readingAt(1, 0.53) }]]));
    if (mode === "offline") {
      const ovNext = counts(held.get(other), (x) => { x.counts = { ...(x.counts ?? {}), running: 9 }; });
      results.push(await measureSteps("overview: agents at work with most stations offline (other)", false, other, [["viewwork.stationEvent", { station: other, event: "overview", body: ovNext }]]));
      results.push(await measureSteps("stationContact + host reading, its meters moved with most stations offline (other)", false, other, [
        ["viewwork.stationContact", { station: other }],
        ["viewwork.memoryTold", { station: other, event: "host", body: readingAt(2, 0.67) }],
      ]));
    }
    return results;
  } finally {
    await pion.finished();
    db.close();
  }
}

/// The two sizes the gate holds each event to.
export const SIZES = [12, 120];
/// How far a count at the larger size may come over the smaller's.
export const RATIO = 1.05;

/// Where an event at the larger size costs more than at the smaller, or one that changes neither page made one again.
export function stationsFaults(small, big) {
  const faults = [];
  for (let i = 0; i < small.length; i++) {
    const a = small[i];
    const b = big[i];
    for (const k of ["statements", "writes", "vm", "overviewBytes", "rowsMade"]) {
      if (b[k] > Math.max(a[k] * RATIO, a[k])) faults.push(`${a.event} ${k}: ${a[k]} at ${SIZES[0]} → ${b[k]} at ${SIZES[1]}`);
    }
    for (const r of [a, b]) {
      if (typeof r.unaccounted !== "number" || r.unaccounted !== 0) faults.push(`${r.event}: unaccounted=${r.unaccounted}, expected 0`);
      if (typeof r.saidNewChat !== "number" || typeof r.saidStations !== "number") faults.push(`${r.event}: missing numeric saidNewChat/saidStations`);
      if (r.noWrites && r.writes !== 0) faults.push(`${r.event}: wrote ${r.writes} times, where it must write nothing`);
      if (!r.moves && (r.newChatRuns !== 0 || r.stationsRuns !== 0)) faults.push(`${r.event}: made newChat ${r.newChatRuns}, stations ${r.stationsRuns} times, changing neither`);
      if (!r.moves && r.rowsMade !== 0) faults.push(`${r.event}: made ${r.rowsMade} stations' rows, changing none`);
      if (!r.moves && (r.saidNewChat !== 0 || r.saidStations !== 0)) faults.push(`${r.event}: said newChat=${r.saidNewChat} stations=${r.saidStations}, changing neither`);
      if (r.moves && (r.newChatRuns !== 1 || r.stationsRuns !== 1)) faults.push(`${r.event}: runs newChat=${r.newChatRuns} stations=${r.stationsRuns}, expected 1/1`);
      if (r.moves && (r.saidNewChat !== 1 || r.saidStations !== 1)) faults.push(`${r.event}: said newChat=${r.saidNewChat} stations=${r.saidStations}, expected 1/1`);
      if (r.moves && r.payloadOk !== true) faults.push(`${r.event}: payloadOk=${r.payloadOk}, expected true`);
      if (r.moves && (r.rowsMade < 1 || r.rowsMade > 2)) faults.push(`${r.event}: made ${r.rowsMade} stations' rows for one station's`);
    }
  }
  return faults;
}
