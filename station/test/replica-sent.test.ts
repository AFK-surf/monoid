// What a backup sends to each keeper, said a minute at a time (src/replica/sent.ts; Pion host_upkeep
// copies_keeper_transcripts_test.pion holds its mirror to the same lines).
import assert from "node:assert/strict";
import { test } from "node:test";
import { METER, type Meter, bytesOf, withBytes } from "../src/mesh/bus.ts";
import type { Stream } from "../src/mesh/native.ts";
import { metered } from "../src/mesh/peer.ts";
import { type SentLine, SentMinutes, countedAsk, sentKind } from "../src/replica/sent.ts";

const PEER = "2".repeat(64);

/// Minutes on a clock the test moves, with the one deadline they set.
function minutes() {
  let now = 1000;
  const said: SentLine[] = [];
  let armed: { at: number; f: () => void } | null = null;
  const m = new SentMinutes(() => now, (l) => said.push(l), (ms, f) => {
    armed = { at: now + ms, f };
    return () => { armed = null; };
  });
  const move = (to: number) => {
    now = to;
    const a = armed as { at: number; f: () => void } | null;
    if (a !== null && a.at <= now) { armed = null; a.f(); }
  };
  return { m, said, move, armed: () => armed };
}

/// A stream the transport takes `takes` writes of, then fails.
function stream(takes: number, answer: Buffer[]): Stream {
  let n = 0;
  return {
    read: async () => answer.shift() ?? null,
    write: async () => { if (n++ >= takes) throw new Error("stream reset"); },
    finish: async () => {},
    stopped: async () => null,
    reset: async () => {},
  };
}

test("a request counts what its stream took and what came back, a failed one what went before, one refused before a stream nothing", async () => {
  const { m, said, move } = minutes();
  // (taken: its head and two pieces; its answer's head came back)
  await countedAsk(m, PEER, "put:batch", "sync", { method: "replica.put" }, async (r) => {
    const meter = (r as any)[METER] as Meter;
    meter.path = "relay";
    const s = metered(stream(3, [Buffer.alloc(12)]), meter);
    for (const n of [40, 64, 36]) await s.write(Buffer.alloc(n));
    await s.read();
    return { ok: true };
  });
  // (its second piece not taken: the stream reset)
  await assert.rejects(countedAsk(m, PEER, "put:batch", "sync", { method: "replica.put" }, async (r) => {
    const meter = (r as any)[METER] as Meter;
    meter.path = "relay";
    const s = metered(stream(2, []), meter);
    for (const n of [40, 30, 20]) await s.write(Buffer.alloc(n));
  }));
  // (refused before any stream: the transport busy)
  await assert.rejects(countedAsk(m, PEER, "put:file", "sync", { method: "replica.put" }, async () => { throw new Error("peer transport busy"); }));
  // (a holding's answer read as it comes, cut short)
  const got = await countedAsk(m, PEER, "held", "handover", { method: "replica.held" }, async (r) => {
    const meter = (r as any)[METER] as Meter;
    const s = metered(stream(1, [Buffer.alloc(20), Buffer.alloc(100)]), meter);
    await s.write(Buffer.alloc(30));
    await s.read();
    return withBytes({}, { async *[Symbol.asyncIterator]() { const b = await s.read(); if (b !== null) yield b; throw new Error("cut"); } });
  });
  await assert.rejects(async () => { for await (const _ of bytesOf(got)!) {} });
  assert.equal(said.length, 0, "nothing said within the minute");
  move(61_000);
  assert.equal(said.length, 1, "said at its deadline, no request after it");
  assert.deepEqual(said[0], {
    place: PEER, secs: 60, n: 4, sent: 140 + 70 + 0 + 30, recv: 12 + 120,
    "held.handover.unknown.n": 1, "held.handover.unknown.sent": 30, "held.handover.unknown.recv": 120,
    "put:batch.sync.relay.n": 2, "put:batch.sync.relay.sent": 210, "put:batch.sync.relay.recv": 12,
    "put:file.sync.unknown.n": 1, "put:file.sync.unknown.sent": 0, "put:file.sync.unknown.recv": 0,
  });
});

test("a minute begins with its first request; a quiet place sets no deadline; what is left is said as the station stops", () => {
  const { m, said, move, armed } = minutes();
  assert.equal(armed(), null, "no deadline with nothing counted");
  move(500_000);
  m.add(PEER, "drop.sync.direct", 1, 80, 11);
  move(530_000);
  m.add(PEER, "drop.sync.direct", 1, 80, 11);
  move(559_999);
  assert.equal(said.length, 0);
  move(560_000);
  assert.equal(said.length, 1);
  assert.equal(said[0]!.secs, 60);
  assert.equal(said[0]!["drop.sync.direct.n"], 2);
  assert.equal(armed(), null, "none after it with nothing left");
  m.add(PEER, "list.sync.direct", 1, 50, 900);
  m.flush(true);
  assert.equal(said.length, 2);
  assert.equal(said[1]!["list.sync.direct.recv"], 900);
});

test("only a backup's puts, drops, holdings, listings and reads are counted", () => {
  for (const kind of ["head", "file", "batch", "head-patch", "head-on"]) assert.equal(sentKind({ method: "replica.put", kind }), `put:${kind}`);
  assert.equal(sentKind({ method: "replica.put", kind: "other" }), null);
  assert.equal(sentKind({ method: "replica.drop" }), "drop");
  assert.equal(sentKind({ method: "replica.held" }), "held");
  assert.equal(sentKind({ method: "replica.list" }), "list");
  assert.equal(sentKind({ method: "replica.get" }), "get");
  for (const method of ["replica.hello", "replica.chat"]) assert.equal(sentKind({ method }), null);
});

import { RelayBudget, RelayQuota } from "../src/replica/sent.ts";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("relay budget serializes streams, charges failed writes and survives restart for 24 hours", async t => {
  const dir = await mkdtemp(join(tmpdir(), "relay-budget-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let now = 100;
  const open = () => new RelayBudget(dir, () => now, 10);
  const budget = open();
  const meter: Meter = { sent: 3, recv: 8, path: "relay", tier: "relay" };
  const first = budget.run(meter, async () => { throw new Error("interrupted"); });
  const second = budget.run(meter, async () => assert.fail("over quota"));
  await assert.rejects(first, /interrupted/);
  await assert.rejects(second, RelayQuota);
  now += 86_399_999;
  await assert.rejects(open().run(meter, async () => 0), RelayQuota);
  now++;
  assert.equal(await open().run(meter, async () => 1), 1);
});

test("relay budget retries failed settlement before admitting another stream", async t => {
  const dir = await mkdtemp(join(tmpdir(), "relay-budget-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const blocked = join(dir, "replica", "relay-budget.json.tmp");
  await mkdir(blocked, { recursive: true });
  const budget = new RelayBudget(dir, () => 100, 10);
  const meter: Meter = { sent: 0, recv: 6, path: "relay", tier: "relay" };
  await assert.rejects(budget.run(meter, async () => 1), { code: "EISDIR" });
  await assert.rejects(budget.run(meter, async () => assert.fail()), { code: "EISDIR" });
  await rm(blocked, { recursive: true });
  assert.equal(await budget.run(meter, async () => 2), 2);
  await assert.rejects(budget.run(meter, async () => 3), RelayQuota);
});
