// A burst of the store's changes exported while a head is large: the next pass waits for what is left of
// EXPORT_BURST_MIN_MS since the last whole one (keepers are sent it at most once a PEER_LEVEL_MIN_MS anyway), where a
// deletion, a first change after a quiet, a small head, `settle()` and a pass with `more` go as before. Pion holds the
// same in `host_upkeep`'s `copies_burst_test.pion`.

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { Effect, Exit, Scope, type Clock } from "effect";
import { TestClock } from "effect/testing";
import { Fibers } from "../src/ops/fibers.ts";
import { Copies, EXPORT_BURST_MIN_MS, GATHER_MS, PEER_LEVEL_COALESCE_BYTES, PEER_LEVEL_MIN_MS, estimatedPeerHeadBytes } from "../src/replica/copies.ts";
import type { Told } from "../src/replica/export.ts";
import type { Head } from "../src/replica/format.ts";
import type { StoreChange } from "../src/store/store.ts";
import { HOME, dataDir } from "./replica-fakes.ts";

const scopes: Scope.Closeable[] = [];
const closing: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const c of closing.splice(0).reverse()) await c().catch(() => {});
  for (const s of scopes.splice(0)) await Effect.runPromise(Scope.close(s, Exit.void));
});

function testClock(): Clock.Clock & { move: (ms: number) => Promise<void> } {
  const scope = Effect.runSync(Scope.make());
  scopes.push(scope);
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  return Object.assign(clock, { move: (ms: number) => Effect.runPromise(clock.adjust(`${ms} millis`)) });
}

const sid = (c: string) => c.repeat(64);

/// A head of `files` files, none of its batches (so no keeper is brought level with it).
function headOf(files: number): Head {
  const f: Record<string, number> = {};
  for (let i = 0; i < files; i++) f[i.toString(16).padStart(64, "0")] = 1;
  return { v: 1, origin: sid("a"), workspace: HOME, gen: "g", name: "a", dataDir: "/d", made: 0, to: 0, batches: [], files: f, partial: false, chats: 0, messages: 0, bytes: 0, runs: [] } as unknown as Head;
}

const LARGE = headOf(300);
const SMALL = headOf(2);
const read: StoreChange = { type: "read", viewer: "lin@example.com", thread: 1 } as StoreChange;
const removed: StoreChange = { type: "threadRemoved", id: 7, ws: null } as StoreChange;

type Made = { copies: Copies; clock: ReturnType<typeof testClock>; fibers: Fibers; passes: { at: number; told: Told }[]; setHead: (h: Head) => void; setMore: (m: boolean) => void; hold: () => () => void };

function made(tag: string, head: Head): Made {
  const clock = testClock();
  const fibers = new Fibers(`copies-burst-${tag}`, clock);
  closing.push(async () => fibers.close());
  let current = head;
  let more = false;
  let held: Promise<void> | null = null;
  const passes: { at: number; told: Told }[] = [];
  const runner = {
    places: async () => {},
    pass: async (told: Told) => {
      passes.push({ at: fibers.now(), told: structuredClone(told) });
      if (held !== null) await held;
      const m = more;
      more = false;
      return { heads: { [HOME]: current }, more: m, wrote: 1, read: 0, empty: false };
    },
    newGenerations: async () => {},
    sources: async () => ({}),
    close: async () => {},
  };
  const copies = new Copies({
    data: dataDir(`burst-${tag}`),
    here: () => sid("a"),
    places: () => ({ home: HOME, workspaces: [{ workspace: HOME, name: "a" }] }),
    roster: () => [{ id: sid("a"), name: "a" }],
    ask: async () => { throw new Error("offline"); },
    runner,
    fibers,
    changed: () => {},
    restart: async () => null,
  });
  closing.push(async () => copies.close());
  return {
    copies, clock, fibers, passes,
    setHead: (h) => { current = h; },
    setMore: (m) => { more = m; },
    hold: () => {
      let release = () => {};
      held = new Promise<void>((r) => { release = () => { held = null; r(); }; });
      return release;
    },
  };
}

/// A change each second for `seconds` seconds from now, the clock moved a second after each.
async function everySecond(m: Made, seconds: number, change: StoreChange = read): Promise<void> {
  for (let i = 0; i < seconds; i++) {
    m.copies.told(change);
    await m.clock.move(1_000);
  }
}

test("the heads: estimated as keepers are, the burst's wait the keepers' least", () => {
  assert.equal(EXPORT_BURST_MIN_MS, PEER_LEVEL_MIN_MS);
  assert.ok(estimatedPeerHeadBytes(LARGE) >= PEER_LEVEL_COALESCE_BYTES, "large");
  assert.ok(estimatedPeerHeadBytes(SMALL) < PEER_LEVEL_COALESCE_BYTES, "small");
});

test("a large head: a change a second for 60 s is exported 5 times, the first after GATHER_MS", async () => {
  const m = made("large", LARGE);
  m.copies.told(read);
  await m.clock.move(GATHER_MS);
  assert.deepEqual(m.passes.map((p) => p.at), [GATHER_MS], "the first change of the run: GATHER_MS");
  await everySecond(m, 60);
  const at = m.passes.map((p) => p.at);
  assert.deepEqual(at, [1_000, 16_000, 31_000, 46_000, 61_000], "a pass each EXPORT_BURST_MIN_MS");
  // Every change told went with a pass (none lost while waiting).
  assert.equal(m.passes.reduce((n, p) => n + p.told.marks.length, 0), 61, "every change exported");
});

test("a small head: a change a second for 60 s is exported a second after each, as before", async () => {
  const m = made("small", SMALL);
  await everySecond(m, 60);
  assert.equal(m.passes.length, 60);
});

test("a large head: the first change after EXPORT_BURST_MIN_MS of quiet goes after GATHER_MS", async () => {
  const m = made("quiet", LARGE);
  m.copies.told(read);
  await m.clock.move(GATHER_MS);
  await m.clock.move(EXPORT_BURST_MIN_MS);
  m.copies.told(read);
  await m.clock.move(GATHER_MS);
  assert.deepEqual(m.passes.map((p) => p.at), [GATHER_MS, 2 * GATHER_MS + EXPORT_BURST_MIN_MS]);
  // Less quiet: what is left of it, never less than GATHER_MS.
  await m.clock.move(EXPORT_BURST_MIN_MS - 3_000);
  m.copies.told(read);
  await m.clock.move(GATHER_MS);
  assert.equal(m.passes.length, 2, "not yet");
  await m.clock.move(2_000);
  assert.equal(m.passes.length, 3, "EXPORT_BURST_MIN_MS after the last");
  assert.equal(m.passes[2]!.at - m.passes[1]!.at, EXPORT_BURST_MIN_MS);
});

test("a burst waiting as the clock goes back is exported GATHER_MS after the next change", async () => {
  const m = made("clock-back", LARGE);
  m.copies.told(read);
  await m.clock.move(GATHER_MS);
  m.copies.told(read);
  await m.clock.move(1_000);
  assert.equal(m.passes.length, 1, "the burst waits");
  // The station's clock goes back a minute (the timers keep their own).
  const back = m.fibers.now.bind(m.fibers);
  m.fibers.now = () => back() - 60_000;
  m.copies.told(read);
  await m.clock.move(GATHER_MS);
  assert.equal(m.passes.length, 2, "GATHER_MS after the change, not what was left of the burst");
  assert.equal(m.passes[1]!.told.marks.length, 2);
});

test("a deletion told while a burst waits is exported GATHER_MS after, and is never held", async () => {
  const m = made("removal", LARGE);
  m.copies.told(read);
  await m.clock.move(GATHER_MS);
  m.copies.told(read);
  await m.clock.move(1_000);
  assert.equal(m.passes.length, 1, "the burst waits");
  m.copies.told(removed);
  await m.clock.move(GATHER_MS);
  assert.equal(m.passes.length, 2, "the deletion goes at once");
  assert.equal(m.passes[1]!.at, 3_000);
  assert.deepEqual(m.passes[1]!.told.removedThreads, [{ id: 7, ws: null }]);
  assert.equal(m.passes[1]!.told.marks.length, 1, "the change waiting goes with it");
  // A deletion told just after a pass: GATHER_MS too.
  m.copies.told(removed);
  await m.clock.move(GATHER_MS);
  assert.equal(m.passes.length, 3);
});

test("a pass answering more goes on at once, the burst's wait counted from the whole one", async () => {
  const m = made("more", LARGE);
  m.copies.told(read);
  m.setMore(true);
  await m.clock.move(GATHER_MS);
  assert.equal(m.passes.length, 2, "more: on at once");
  m.copies.told(read);
  await m.clock.move(GATHER_MS);
  assert.equal(m.passes.length, 2, "then the burst waits");
  await m.clock.move(EXPORT_BURST_MIN_MS - 2 * GATHER_MS);
  assert.equal(m.passes.length, 2, "not yet");
  await m.clock.move(GATHER_MS);
  assert.equal(m.passes.length, 3, "EXPORT_BURST_MIN_MS after the whole one");
  assert.equal(m.passes[2]!.at - m.passes[1]!.at, EXPORT_BURST_MIN_MS);
});

test("a change told during a pass waits what is left of the burst from its end, not GATHER_MS", async () => {
  const m = made("during", LARGE);
  m.copies.told(read);
  await m.clock.move(GATHER_MS);
  await m.clock.move(EXPORT_BURST_MIN_MS);
  // A slow pass: the change told during it is gathered while the last whole pass is long ago.
  const release = m.hold();
  m.copies.told(read);
  await m.clock.move(GATHER_MS);
  assert.equal(m.passes.length, 2, "the slow pass begun");
  m.copies.told(read);
  await m.clock.move(5_000);
  assert.equal(m.passes.length, 2, "nothing while it runs");
  release();
  await new Promise<void>((r) => setImmediate(r));
  const ended = m.passes[1]!.at + 5_000;
  await m.clock.move(GATHER_MS);
  assert.equal(m.passes.length, 2, "not GATHER_MS after the pass under way ends");
  await m.clock.move(EXPORT_BURST_MIN_MS - GATHER_MS);
  assert.equal(m.passes.length, 3, "EXPORT_BURST_MIN_MS after it ended");
  assert.equal(m.passes[2]!.at, ended + EXPORT_BURST_MIN_MS);
});

/// A large head's slow pass under way as a change told during it is gathered: the gathering waits for the pass to end.
async function deferredDuringSlowPass(m: Made): Promise<() => void> {
  m.copies.told(read);
  await m.clock.move(GATHER_MS);
  await m.clock.move(EXPORT_BURST_MIN_MS);
  const release = m.hold();
  m.copies.told(read);
  await m.clock.move(GATHER_MS);
  assert.equal(m.passes.length, 2, "the slow pass begun");
  m.copies.told(read);
  await m.clock.move(GATHER_MS);
  assert.equal(m.passes.length, 2, "the gathering waits for it");
  return release;
}

const settled = () => new Promise<void>((r) => setImmediate(r));

test("settle() while a gathering waits for a slow pass leaves no pass after it", async () => {
  const m = made("defer-settle", LARGE);
  const release = await deferredDuringSlowPass(m);
  const settling = m.copies.settle();
  release();
  await settling;
  assert.equal(m.passes.length, 3, "settle() took what was told");
  assert.equal(m.passes[2]!.told.marks.length, 1);
  await settled();
  await m.clock.move(2 * EXPORT_BURST_MIN_MS);
  assert.equal(m.passes.length, 3, "no empty pass after");
});

test("a slow pass answering more while a gathering waits for it: the next takes what was told, no pass after", async () => {
  const m = made("defer-more", LARGE);
  const release = await deferredDuringSlowPass(m);
  m.setMore(true);
  release();
  await settled();
  await m.clock.move(0);
  assert.equal(m.passes.length, 3, "more: on at once");
  assert.equal(m.passes[2]!.told.marks.length, 1, "with what was told");
  await settled();
  await m.clock.move(2 * EXPORT_BURST_MIN_MS);
  assert.equal(m.passes.length, 3, "no empty pass after");
});

test("a deletion told while a gathering waits for a slow pass goes GATHER_MS after, no pass after it", async () => {
  const m = made("defer-removal", LARGE);
  const release = await deferredDuringSlowPass(m);
  m.copies.told(removed);
  release();
  await settled();
  const toldAt = m.passes[1]!.at + GATHER_MS;
  await m.clock.move(GATHER_MS);
  assert.equal(m.passes.length, 3, "the deletion at once");
  assert.equal(m.passes[2]!.at, toldAt + GATHER_MS);
  assert.deepEqual(m.passes[2]!.told.removedThreads, [{ id: 7, ws: null }]);
  assert.equal(m.passes[2]!.told.marks.length, 1, "with the change that waited");
  await settled();
  await m.clock.move(2 * EXPORT_BURST_MIN_MS);
  assert.equal(m.passes.length, 3, "no empty pass after");
});

test("settle() exports what a burst waits for at once", async () => {
  const m = made("settle", LARGE);
  m.copies.told(read);
  await m.clock.move(GATHER_MS);
  m.copies.told(read);
  await m.copies.settle();
  assert.equal(m.passes.length, 2);
  assert.equal(m.passes[1]!.at, GATHER_MS);
  // Nothing left waiting.
  await m.clock.move(EXPORT_BURST_MIN_MS);
  assert.equal(m.passes.length, 2);
});
