// What each station last said of a person's own lock (views/lock.ts `personalStations` `words`, which decides
// `replaced` in personal-lock.ts `#seenBeside`) is its latest word by when it was asked: an answer to a read begun
// before another of the same station's, landing after it, never overwrites the newer one. A refusal is its word as it
// lands, and a station of two workspaces says one word, its latest at either address.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Deferred, Effect } from "effect";
import { type Entry as StationEntry } from "../../../shared/lock.ts";
import { key, signed } from "../../../station/test/lock-world-sim.ts";
import type { Core } from "../src/core.ts";
import { hooks } from "../src/core/execute.ts";
import { CoreError } from "../src/error.ts";
import { type Entry, entryHash } from "../src/lock.ts";
import type { FakeHost } from "../src/testing.ts";
import { personalStations } from "../src/views/lock.ts";
import { ME, withoutMesh } from "./lock-rig.ts";
import { base, started } from "./station-fixture.ts";

const SUB = "s1";
const T = Date.UTC(2026, 9, 6, 9, 0, 0) / 1000;
const MINE = 7001;
const seedOf = (n: number) => {
  const s = new Uint8Array(32);
  new DataView(s.buffer).setUint32(28, n);
  return s;
};
/// A lock of SUB's own begun by the device of key `n` (id `id`): its genesis alone.
const lockOf = (n: number, id: string): Entry[] => {
  const k = key(n);
  return [signed({ v: 1, ws: `person:${SUB}`, seq: 0, prev: null, at: T, kind: "genesis", body: { sub: SUB, device: { key: k.id, id, label: "app" } } } as Omit<StationEntry, "sig">, k) as unknown as Entry];
};
/// B: the lock this device is on and pinned; C: one begun elsewhere (as after `stillfail lock reset`).
const B = lockOf(MINE, ME);
const C = lockOf(6111, key(6112).hex);
const roots = (said: readonly Entry[][] | undefined) => (said ?? []).map((c) => entryHash(c[0]!));

/// This device, its lock B pinned and its key in hand, kept on the host as a start finds them.
function pinned(host: FakeHost): void {
  host.appKeys = true;
  host.storage.set(`personal-lock-${Buffer.from(SUB).toString("hex")}`, new TextEncoder().encode(JSON.stringify(B)));
  host.storage.set("personal-signer-id", new TextEncoder().encode(key(MINE).id));
  host.secure.set("personal-signer", { value: seedOf(MINE), user: true });
}

/// The person's stations st (of ws) and st2 (of ws and w2), seen lately: each read of the person's own lock answered by
/// `answer` (by the station and how many reads of it at that address came before), each brought chain taken.
function stationsOf(core: Core, answer: (id: string, nth: number) => Effect.Effect<Entry[][], CoreError>): void {
  const inner = core.inner;
  inner.mesh = () => withoutMesh(ME);
  const reads = new Map<string, number>();
  const original = inner.stations.requests.call.bind(inner.stations.requests);
  inner.stations.requests.call = ((addr: { toString(): string }, method: string, path: string, body: unknown, ...rest: unknown[]) => {
    const id = addr.toString().split("/")[1]!;
    if (path === "/lock/person") {
      if (method !== "GET") return Effect.succeed({ genesis: null, length: (body as { chain?: Entry[] }).chain?.length ?? 0 });
      const nth = reads.get(addr.toString()) ?? 0;
      reads.set(addr.toString(), nth + 1);
      return Effect.map(answer(id, nth), (chains) => ({ chains: chains.map((c) => ({ genesis: null, entries: c })) }));
    }
    return (original as (...x: unknown[]) => unknown)(addr, method, path, body, ...rest);
  }) as typeof inner.stations.requests.call;
}

test("a station's older answer landing after its newer one leaves the newer its word: the pinned lock it keeps is not taken for replaced", async () => {
  const s = await started(base(), 0, undefined, (x) => {
    const at = Math.floor(x.host.nowMs() / 1000);
    x.cloud.also = { name: "Acme", stations: [{ id: "st", name: "studio", online: true, last_seen: at }, { id: "st2", name: "lab", online: true, last_seen: at }] };
    x.cloud.more = [{ id: "w2", name: "Beta", stations: [{ id: "st2", name: "lab", online: true, last_seen: at }] }];
    pinned(x.host);
  });
  try {
    await s.host.time.pass(500, 10);
    const inner = s.core.inner;
    assert.equal(inner.workspaces.owner("ws"), SUB);
    const personal = inner.adb.personal();
    // st keeps only C. st2's first read is held, and answers C (from before it took B); its second answers B at once.
    const held = Deferred.makeUnsafe<void>();
    stationsOf(s.core, (id, nth) => (id === "st" ? Effect.succeed([C]) : nth === 0 ? Effect.as(Deferred.await(held), [C]) : Effect.succeed([B])));
    const stations = personalStations(inner);
    const first = { done: false };
    inner.runner.fork(Effect.ensuring(Effect.ignore(stations.read(SUB)), Effect.sync(() => void (first.done = true))));
    await s.host.time.pass(100, 10);
    const second = { done: false };
    inner.runner.fork(Effect.ensuring(Effect.ignore(stations.read(SUB)), Effect.sync(() => void (second.done = true))));
    await s.host.time.passUntil(5_000, () => second.done);
    assert.ok(second.done && !first.done, "the second read ended while the first waits on st2");
    assert.deepEqual(roots(stations.words!(SUB).said.get("st2")), [entryHash(B[0]!)], "st2's word: B");
    // The first read's answer from st2 lands now: older than what st2 said since.
    Deferred.doneUnsafe(held, Effect.succeed(undefined));
    await s.host.time.passUntil(5_000, () => first.done);
    assert.deepEqual(roots(stations.words!(SUB).said.get("st2")), [entryHash(B[0]!)], "st2's word is still B");
    // A read of st alone, which keeps C: st2 still keeps B, so the device is not `replaced`.
    let done = false;
    inner.runner.fork(Effect.ensuring(Effect.ignore(personal.refresh(SUB, "ws/st")), Effect.sync(() => void (done = true))));
    await s.host.time.passUntil(5_000, () => done);
    assert.equal(personal.standing(SUB), "member", "st2's latest word keeps the pinned lock");
    // A refusal landing now, telling C: st2's word as of now (it refuses as its link opens), newer than every read.
    hooks.lockRefused!(inner, "ws", "st2", null, { person: [{ genesis: null, entries: C }] });
    assert.deepEqual(roots(stations.words!(SUB).said.get("st2")), [entryHash(C[0]!)], "a refusal landing now is st2's word");
    // st2 is of two workspaces: its word is the latest at either address, not both together.
    hooks.lockRefused!(inner, "w2", "st2", null, { person: [{ genesis: null, entries: B }] });
    assert.deepEqual(roots(stations.words!(SUB).said.get("st2")), [entryHash(B[0]!)], "the latest, at w2: B alone");
    hooks.lockRefused!(inner, "ws", "st2", null, { person: [{ genesis: null, entries: C }] });
    assert.deepEqual(roots(stations.words!(SUB).said.get("st2")), [entryHash(C[0]!)], "the latest, at ws: C alone");
  } finally {
    s.core.close();
  }
});
