// A person's own lock kept by their stations beside the one a device pinned, of another genesis (src/personal-lock.ts
// `elsewhere`): the device is told of it and nothing else changes (its standing, its grants, whom it asks to approve);
// it joins it only by the code a device on it shows (`joined`'s `by`), which leaves the one pinned in the same step.
// A chain anyone signed (a genesis of their own naming a device) never becomes one this device takes a lock from.
import assert from "node:assert/strict";
import { test } from "node:test";
import { countRules, since, snapshot } from "./rules-counted.ts";
// (still.fail's words over the base's, loaded with this file: scripts/base.ts; they call no rules)
import "../src/i18n.ts";

await countRules();
const { Effect } = await import("effect");
const { CoreError } = await import("../src/error.ts");
const { entryHash } = await import("../src/lock.ts");
const { PersonalLock, grantHolds } = await import("../src/personal-lock.ts");
const { Runner } = await import("../src/runtime.ts");
const { FakeHost } = await import("../src/testing.ts");
const { hex, utf8 } = await import("../src/util.ts");
const { Adb } = await import("../src/adb.ts");
const { Store } = await import("../src/store.ts");
const { personalStub } = await import("./adb-personal-stub.ts");
type Entry = import("../src/lock.ts").Entry;
type CoreErrorT = import("../src/error.ts").CoreError;

const SUB = "s1";
const STATION = "ws/st";
const NOW = 1_800_000_000;

/// A cloud that keeps one chain, as cloud/src/personal-lock.ts does.
function cloud() {
  const kept = { entries: [] as Entry[] };
  return {
    kept,
    call: (_sub: string, method: string, _path: string, body: unknown) =>
      Effect.sync(() => {
        if (method === "GET") return { entries: kept.entries };
        const adding = (body as { entries: Entry[] }).entries;
        kept.entries = adding[0]!.seq === 0 ? adding : [...kept.entries.slice(0, adding[0]!.seq), ...adding];
        return { entries: kept.entries };
      }) as import("effect").Effect.Effect<unknown, CoreErrorT>,
  };
}

/// The person's stations, by name: what each keeps (`kept`, any chains, as a station that took them), all answering.
/// Each read gives every chain anew (as JSON over the wire does), and each station's word is what it said at the last
/// read (`words`, views/lock.ts `personalStations`: every one of them one that may keep the lock). `late`: the answer
/// of an older read landing now, after newer words, given by the read and put in no station's word (views/lock.ts
/// `said` drops it), once.
function stations() {
  const kept = new Map<string, Entry[][]>();
  let said = new Map<string, Entry[][]>();
  const say = { read: 0, late: null as Entry[][] | null, off: new Set<string>() };
  return {
    kept,
    say,
    env: {
      read: (_sub: string, _at?: string) =>
        Effect.sync(() => {
          say.read++;
          if (say.late !== null) {
            const late = say.late;
            say.late = null;
            return late;
          }
          // (one taken off the lists, `off`, is asked no more: its last word stays, as views/lock.ts keeps every address heard)
          const now = new Map([...kept].filter(([name]) => !say.off.has(name)).map(([name, cs]) => [name, cs.map((c) => JSON.parse(JSON.stringify(c)) as Entry[])] as const));
          said = new Map([...said].filter(([name]) => say.off.has(name)).concat([...now]));
          return [...now.values()].flat();
        }),
      answered: () => true,
      words: () => ({ required: [...kept.keys()].filter((n) => !say.off.has(n)), said: said as ReadonlyMap<string, readonly Entry[][]>, listed: [...kept.keys()].filter((n) => !say.off.has(n)) }),
      bring: (_sub: string, _chain: Entry[]) => Effect.succeed(1),
    },
  };
}

/// A device with a guaranteed-unique 64-hex ID and deterministic unique key seed per `idx` (avoids `charCodeAt(0)` collisions).
function uniqueDevice(idx: number, at?: ReturnType<typeof stations>, asked?: () => import("../src/views/lock.ts").Asked) {
  const n = idx + 1;
  const hi = ((n >> 8) & 0xff).toString(16).padStart(2, "0");
  const lo = (n & 0xff).toString(16).padStart(2, "0");
  const id = `${hi}${lo}`.repeat(16);
  const host = new FakeHost();
  host.appKeys = true;
  host.randomBytes = (b: Uint8Array) => {
    for (let i = 0; i < b.length; i++) b[i] = (n * 37 + i * 17 + (n >> 8) * 13) & 0xff;
  };
  const sealed = new Map<string, Uint8Array>();
  host.secureSet = (key: string, value: Uint8Array) => Effect.sync(() => void sealed.set(key, value));
  host.secureGet = (key: string) => Effect.succeed(sealed.get(key) ?? null);
  host.secureAsk = () => Effect.void;
  const runner = new Runner(host.time.clock);
  const told = { n: 0 };
  const c = cloud();
  const lock = new PersonalLock({ host, runner, cloud: c.call, device: () => Effect.succeed(id), label: () => `dev-${idx}`, changed: () => void told.n++, ...(at ? { stations: at.env } : {}), ...(asked ? { asked } : {}) });
  return { host, runner, lock, id, told, cloud: c };
}

/// A device: its host keeps what is sealed apart; `at`, its person's stations (none: the cloud alone).
function device(name: string, at?: ReturnType<typeof stations>, asked?: () => import("../src/views/lock.ts").Asked) {
  const id = name.charCodeAt(0).toString(16).repeat(32);
  const host = new FakeHost();
  host.appKeys = true;
  host.randomBytes = (b: Uint8Array) => void b.fill(name.charCodeAt(0));
  const sealed = new Map<string, Uint8Array>();
  host.secureSet = (key: string, value: Uint8Array) => Effect.sync(() => void sealed.set(key, value));
  host.secureGet = (key: string) => Effect.succeed(sealed.get(key) ?? null);
  host.secureAsk = () => Effect.void;
  const runner = new Runner(host.time.clock);
  const told = { n: 0 };
  const c = cloud();
  const lock = new PersonalLock({ host, runner, cloud: c.call, device: () => Effect.succeed(id), label: () => name, changed: () => void told.n++, ...(at ? { stations: at.env } : {}), ...(asked ? { asked } : {}) });
  return { host, runner, lock, id, told, cloud: c };
}

const body = (over: Record<string, unknown> = {}) => ({ station: STATION, request: "p1", session: "sess", chat: "chat", scope: "hour" as const, exp: 2_000_000_000, ...over });
const grantOf = (signed: unknown) => ({ id: "p1", session: "sess", chat: "chat", scope: "hour", status: "granted", exp: 2_000_000_000, at: 1, signed });
const leftOf = async (d: ReturnType<typeof device>) => {
  const kept = await d.runner.run(Effect.orElseSucceed(d.host.storageGet(`personal-lock-left-${hex(utf8(SUB))}`), () => null));
  return kept === null ? [] : (JSON.parse(new TextDecoder().decode(kept)) as string[]);
};

/// The case: the stations go by lock A (begun by device x, kept by "st1" and "st2"), while device d began lock B (kept
/// by "st2" too) and is on it with device e. What d pinned, and A's chain.
async function twoLocks() {
  const st = stations();
  const d = device("d", st);
  await d.runner.run(d.lock.refresh(SUB));
  await d.runner.run(d.lock.signGrant(SUB, body(), "why"));
  const e = device("e");
  const eKey = await e.runner.run(e.lock.makeKey());
  const b = await d.runner.run(d.lock.addDevice(SUB, { key: eKey, id: e.id, label: "e" }, "why"));
  const x = device("x");
  await x.runner.run(x.lock.signGrant(SUB, body(), "why"));
  const a = x.lock.pinnedOf(SUB) as Entry[];
  st.kept.set("st1", [a]);
  st.kept.set("st2", [a, b]);
  return { st, d, e, x, a, b, rootA: entryHash(a[0]!), rootB: entryHash(b[0]!) };
}

/// Device x of lock A lets d in (the code shown on x typed on d): the chain it brings back, d on it.
async function letIn(w: Awaited<ReturnType<typeof twoLocks>>) {
  const dKey = w.d.lock.keyId(SUB)!;
  const a2 = await w.x.runner.run(w.x.lock.addDevice(SUB, { key: dKey, id: w.d.id, label: "d" }, "why"));
  // (x brings it to the stations, as it does)
  w.st.kept.set("st1", [a2]);
  w.st.kept.set("st2", [a2, w.b]);
  return a2;
}

// A device pinned on its person's lock, started again where both its stations refuse it and tell of a lock begun anew
// elsewhere (their refusals' `person`, views/lock.ts `heardRefused`; the locks' side run, locks-moved: A of alice's old
// log): the refusals come as its links open, before what it keeps is read, and no read of the stations answers it
// after (they refuse it). What they told is taken once it is read (`heardFrom`): `replaced`, never `member` for good.
test("pinned, started again, both stations refusing it and telling of a lock begun anew before its own is read: replaced", async () => {
  const w = await twoLocks();
  const { d, x } = w;
  try {
    await d.runner.run(d.lock.refresh(SUB));
    assert.equal(d.lock.standing(SUB), "member");
    // (both stations, as their refusals say: A alone, the chain d is on said by neither)
    const said = new Map<string, Entry[][]>([["st1", [w.a]], ["st2", [w.a]]]);
    const env = {
      read: () => Effect.succeed(null),
      answered: () => true,
      words: () => ({ required: ["st1", "st2"], said: said as ReadonlyMap<string, readonly Entry[][]>, listed: ["st1", "st2"] }),
      bring: () => Effect.succeed(1),
    };
    // (started again on what d's host keeps)
    const again = new PersonalLock({ host: d.host, runner: d.runner, cloud: d.cloud.call, device: () => Effect.succeed(d.id), label: () => "d", changed: () => {}, stations: env as never });
    let told = false;
    d.runner.fork(Effect.ensuring(Effect.ignore(again.heardFrom(SUB, [w.a])), Effect.sync(() => void (told = true))));
    await d.runner.run(again.refresh(SUB));
    await d.host.time.passUntil(1_000, () => told);
    assert.equal(again.root(SUB), w.rootB);
    assert.equal(again.standing(SUB), "replaced");
  } finally {
    d.runner.shutdown();
    x.runner.shutdown();
  }
});

test("a lock of another genesis the stations keep beside the one pinned is told of: the standing, grants and whom it asks to approve stay as they were", async () => {
  const w = await twoLocks();
  const { d } = w;
  try {
    const approvers = d.lock.approvers(SUB).map((x) => x.id);
    assert.deepEqual(approvers, [w.e.id]);
    const told = d.told.n;
    await d.runner.run(d.lock.refresh(SUB));
    assert.equal(d.lock.standing(SUB), "member");
    assert.equal(d.lock.root(SUB), w.rootB);
    assert.deepEqual(d.lock.elsewhere(SUB)?.map((c) => entryHash(c[0]!)), [w.rootA]);
    assert.deepEqual(d.lock.elsewhereDevices(SUB).map((x) => x.id), [w.x.id]);
    assert.ok(d.told.n > told, "told, so the vaults' page says so");
    // (who approves: still the devices of the lock pinned, never those of the one told of)
    assert.deepEqual(d.lock.approvers(SUB).map((x) => x.id), approvers);
    const signed = await d.runner.run(d.lock.signGrant(SUB, body(), "why"));
    assert.equal(grantHolds(grantOf(signed), STATION, SUB, d.lock.chain(SUB)!.devices, NOW), 2_000_000_000);
    // A read of the same chains again tells nothing anew.
    const again = d.told.n;
    await d.runner.run(d.lock.refresh(SUB));
    assert.equal(d.told.n, again);
  } finally {
    d.runner.shutdown();
  }
});

test("the same chains read again: the lock told of is not checked nor folded again, no rules called", async () => {
  const w = await twoLocks();
  const { d } = w;
  // (no station's word kept: the read's chains, fresh arrays each read as over the wire, are what is told of; and
  // `#seenBeside`, which checks each station's word on every read, is not what this counts)
  (w.st.env as { words?: unknown }).words = undefined;
  try {
    await d.runner.run(d.lock.refresh(SUB));
    assert.notEqual(d.lock.elsewhere(SUB), null);
    const s = snapshot();
    await d.runner.run(d.lock.refresh(SUB));
    assert.deepEqual(since(s).calls, {});
    assert.notEqual(d.lock.elsewhere(SUB), null);
  } finally {
    d.runner.shutdown();
  }
});

test("joining the lock told of, by the code its device shows: pinned, and the lock pinned before left in the same step", async () => {
  const w = await twoLocks();
  const { d } = w;
  try {
    await d.runner.run(d.lock.refresh(SUB));
    const a2 = await letIn(w);
    await d.runner.run(d.lock.joined(SUB, a2, new Set([w.x.id])));
    assert.equal(d.lock.root(SUB), w.rootA);
    assert.equal(d.lock.standing(SUB), "member");
    assert.deepEqual(await leftOf(d), [w.rootB]);
    // (read again, B still kept there: no lock told of now, and A stays pinned)
    await d.runner.run(d.lock.refresh(SUB));
    assert.equal(d.lock.elsewhere(SUB), null);
    assert.equal(d.lock.root(SUB), w.rootA);
    assert.deepEqual(d.lock.approvers(SUB).map((x) => x.id), [w.x.id]);
  } finally {
    d.runner.shutdown();
  }
});

test("its answer lost on the way back, the lock joined is found among those told of (the cloud keeping none of it), and the one before left", async () => {
  const w = await twoLocks();
  const { d } = w;
  try {
    await d.runner.run(d.lock.refresh(SUB));
    await letIn(w);
    assert.equal(d.cloud.kept.entries.length > 0 && entryHash(d.cloud.kept.entries[0]!) === w.rootB, true, "the cloud keeps B alone");
    // (not one this try asked to join: none taken in place of the one this device is on)
    assert.equal(await d.runner.run(d.lock.recoverJoined(SUB, new Set([w.rootA]))), null);
    assert.equal(d.lock.root(SUB), w.rootB);
    const found = await d.runner.run(d.lock.recoverJoined(SUB, new Set([w.rootA]), undefined, new Set([w.x.id])));
    assert.equal(found === null ? null : entryHash(found[0]!), w.rootA);
    assert.equal(d.lock.root(SUB), w.rootA);
    assert.deepEqual(await leftOf(d), [w.rootB]);
  } finally {
    d.runner.shutdown();
  }
});

test("a self-signed genesis naming this device: not pinned by an unasked approval, nor by a join whose code a device not on it showed", async () => {
  const w = await twoLocks();
  const { d } = w;
  try {
    // (anyone may begin a lock for the person and put this device's key on it, naming a device they please)
    const f = device("f");
    await f.runner.run(f.lock.signGrant(SUB, body(), "why"));
    const forged = await f.runner.run(f.lock.addDevice(SUB, { key: d.lock.keyId(SUB)!, id: d.id, label: "d" }, "why"));
    w.st.kept.set("st3", [forged]);
    await d.runner.run(d.lock.refresh(SUB));
    // Told of, as any other: whom it would dial, never whom a lock is taken from.
    assert.equal(d.lock.elsewhere(SUB)?.length, 2);
    const approvers = d.lock.approvers(SUB).map((x) => x.id);
    // A workspace's approver bringing it unasked: the lock pinned stays, nothing left.
    await d.runner.run(d.lock.joined(SUB, forged));
    assert.equal(d.lock.root(SUB), w.rootB);
    // A join the person began, the code typed shown on x, which is not on it: refused.
    const r = await d.runner.run(Effect.result(d.lock.joined(SUB, forged, new Set([w.x.id]))));
    assert.equal(r._tag === "Failure" ? r.failure.code : "taken", "personal_outside");
    assert.equal(d.lock.root(SUB), w.rootB);
    assert.equal(d.lock.standing(SUB), "member");
    assert.deepEqual(d.lock.approvers(SUB).map((x) => x.id), approvers);
    assert.deepEqual(await leftOf(d), []);
    assert.ok(r._tag === "Failure" && r.failure instanceof CoreError);
  } finally {
    d.runner.shutdown();
  }
});

test("one station saying many geneses of its own does not push out the lock another station keeps", async () => {
  const w = await twoLocks();
  const { d } = w;
  try {
    // (40 roots, none that holds, each said twice: as many as fit and more)
    const g = w.a[0]!;
    const junk = Array.from({ length: 40 }, (_, i) => [{ ...g, body: { ...(g.body as object), salt: `x${i}` } } as Entry]);
    w.st.kept.set("st0", [...junk, ...junk]);
    w.st.kept.set("st2", [w.b]);
    // (st1 alone keeps A, answering after the one that says the 40)
    const st1 = w.st.kept.get("st1")!;
    w.st.kept.delete("st1");
    w.st.kept.set("st1", st1);
    await d.runner.run(d.lock.refresh(SUB));
    assert.deepEqual(d.lock.elsewhere(SUB)?.map((c) => entryHash(c[0]!)), [w.rootA]);
  } finally {
    d.runner.shutdown();
  }
});

test("a station behind on the lock told of (from before a device was taken off it): folded by fork choice, the device taken off is not dialled", async () => {
  const w = await twoLocks();
  const { d } = w;
  try {
    const y = device("y");
    const yKey = await y.runner.run(y.lock.makeKey());
    const withY = await w.x.runner.run(w.x.lock.addDevice(SUB, { key: yKey, id: y.id, label: "y" }, "why"));
    await w.x.runner.run(w.x.lock.removeDevice(SUB, yKey, "why"));
    const without = w.x.lock.pinnedOf(SUB) as Entry[];
    assert.ok(without.length > withY.length);
    w.st.kept.set("st1", [withY]);
    w.st.kept.set("st2", [without, w.b]);
    await d.runner.run(d.lock.refresh(SUB));
    assert.deepEqual(d.lock.elsewhere(SUB)?.map((c) => c.length), [without.length]);
    assert.deepEqual(d.lock.elsewhereDevices(SUB).map((x) => x.id), [w.x.id]);
  } finally {
    d.runner.shutdown();
  }
});

test("asking to be approved on a device on its person's own lock, a lock told of: it asks into that one alone (`personalJoin`); none told any more, it says so and asks nobody", async () => {
  const w = await twoLocks();
  const { d } = w;
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const store = new Store(host, runner);
  const mesh = { deviceId: () => "phone", link: () => Effect.fail(new CoreError("mesh", "none")) } as never;
  const begun: [string[], string[] | undefined][] = [];
  const adb = new Adb({
    ...personalStub(), host, runner, store, mesh: () => Effect.succeed(mesh), credentials: () => (() => Effect.succeed({} as never)), relays: () => [], lends: () => true,
    personal: d.lock, subOf: () => SUB, subs: () => [{ sub: SUB, email: "s@x" }],
    pair: { begin: (subs: string[], elsewhere?: readonly { id: string }[]) => Effect.sync(() => (begun.push([subs, elsewhere?.map((x) => x.id)]), null)), code: () => Effect.succeed(null), cancel: () => {}, state: () => null },
  });
  try {
    await runner.run(adb.run({ kind: "personalJoin", sub: SUB }));
    assert.deepEqual(begun, [[[SUB], [w.x.id]]]);
    assert.equal(d.lock.root(SUB), w.rootB, "nothing changed by asking");
    // (none told of any more: it says so and what to do, never asking its own lock's devices to let it in again)
    w.st.kept.set("st1", [w.b]);
    w.st.kept.set("st2", [w.b]);
    const none = await runner.run(Effect.result(adb.run({ kind: "personalJoin", sub: SUB, elsewhere: true })));
    assert.equal(none._tag === "Failure" ? none.failure.code : "begun", "personal_elsewhere_unknown");
    assert.equal(begun.length, 1);
  } finally {
    runner.shutdown();
    d.runner.shutdown();
  }
});

/// An Adb on device `d`'s lock: what `personalJoin` begins, by whom it dials.
function adbOn(d: ReturnType<typeof device>) {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const store = new Store(host, runner);
  const mesh = { deviceId: () => "phone", link: () => Effect.fail(new CoreError("mesh", "none")) } as never;
  const begun: [string[], string[] | undefined][] = [];
  const adb = new Adb({
    ...personalStub(), host, runner, store, mesh: () => Effect.succeed(mesh), credentials: () => (() => Effect.succeed({} as never)), relays: () => [], lends: () => true,
    personal: d.lock, subOf: () => SUB, subs: () => [{ sub: SUB, email: "s@x" }],
    pair: { begin: (subs: string[], elsewhere?: readonly { id: string }[]) => Effect.sync(() => (begun.push([subs, elsewhere?.map((x) => x.id)]), null)), code: () => Effect.succeed(null), cancel: () => {}, state: () => null },
  });
  return { adb, runner, begun };
}

test("the call's own read past its wait (a slow station): the join goes by the latest read, dialling those it told of, never the lock this device is on", async () => {
  const st = stations();
  // (a call's wait that its read never makes: the station is slow)
  const late = (): import("../src/views/lock.ts").Asked => ({ first: (work) => Effect.succeed({ later: work }), wait: () => Effect.succeed(undefined), begin: () => Effect.void });
  const d = device("d", st, late);
  const w = await twoLocks();
  try {
    await d.runner.run(d.lock.refresh(SUB));
    await d.runner.run(d.lock.signGrant(SUB, body(), "why"));
    st.kept.set("st1", [w.a]);
    st.kept.set("st2", [w.a, d.lock.pinnedOf(SUB) as Entry[]]);
    await d.runner.run(d.lock.refresh(SUB));
    assert.notEqual(d.lock.elsewhere(SUB), null);
    const reads = st.say.read;
    const a = adbOn(d);
    await a.runner.run(a.adb.run({ kind: "personalJoin", sub: SUB }));
    assert.equal(st.say.read, reads, "its own read made nothing by the wait");
    assert.deepEqual(a.begun, [[[SUB], [w.x.id]]]);
    a.runner.shutdown();
  } finally {
    d.runner.shutdown();
    w.d.runner.shutdown();
  }
});

test("这不是我的: the devices told of are never told again on this device, kept as it starts again; nothing else changes", async () => {
  const w = await twoLocks();
  const { d } = w;
  try {
    await d.runner.run(d.lock.refresh(SUB));
    assert.notEqual(d.lock.elsewhere(SUB), null);
    const a = adbOn(d);
    await a.runner.run(a.adb.run({ kind: "personalNotMine", sub: SUB, roots: d.lock.elsewhereRoots(SUB) }));
    a.runner.shutdown();
    assert.equal(d.lock.elsewhere(SUB), null);
    await d.runner.run(d.lock.refresh(SUB));
    assert.equal(d.lock.elsewhere(SUB), null, "read again: still none told");
    assert.equal(d.lock.root(SUB), w.rootB);
    assert.equal(d.lock.standing(SUB), "member");
    // (kept on the device: a lock made anew on the same host reads it)
    const again = new PersonalLock({ host: d.host, runner: d.runner, cloud: d.cloud.call, device: () => Effect.succeed(d.id), label: () => "d", changed: () => {}, stations: w.st.env });
    await d.runner.run(again.refresh(SUB));
    assert.equal(again.elsewhere(SUB), null);
  } finally {
    d.runner.shutdown();
  }
});

/// A lock of the person's that someone began with a genesis of their own (device `i` of many, each its own keys).
async function forged(i: number): Promise<Entry[]> {
  const f = device(String.fromCharCode(0x80 + i));
  try {
    await f.runner.run(f.lock.signGrant(SUB, body(), "why"));
    return f.lock.pinnedOf(SUB) as Entry[];
  } finally {
    f.runner.shutdown();
  }
}

/// Device d on its own lock B alone, which station "st0" keeps; what its stations keep besides is the test's.
async function onB() {
  const st = stations();
  const d = device("d", st);
  await d.runner.run(d.lock.refresh(SUB));
  await d.runner.run(d.lock.signGrant(SUB, body(), "why"));
  const b = d.lock.pinnedOf(SUB) as Entry[];
  st.kept.set("st0", [b]);
  return { st, d, b };
}

const rejectedTofuOf = async (d: ReturnType<typeof device>) =>
  await d.runner.run(Effect.orElseSucceed(d.host.storageGet(`personal-tofu-rejected-${hex(utf8(SUB))}`), () => null));

test("这不是我的 on 32 self-signed geneses, then 32 more: none dismissed comes back, and no genesis turned down at a vault's setup is let go", async () => {
  const { st, d } = await onB();
  try {
    const all = await Promise.all(Array.from({ length: 64 }, (_, i) => forged(i)));
    // (one turned down at a first vault's setup, kept apart)
    const tofu = entryHash(all[63]![0]!);
    await d.runner.run(d.lock.rejectTofu(SUB, tofu));
    const tofuKept = await rejectedTofuOf(d);
    st.kept.set("st9", all.slice(0, 32));
    await d.runner.run(d.lock.refresh(SUB));
    const first = d.lock.elsewhereRoots(SUB);
    assert.equal(first.length, 32);
    await d.runner.run(d.lock.rejectElsewhere(SUB, first));
    st.kept.set("st9", all.slice(0, 63));
    await d.runner.run(d.lock.refresh(SUB));
    const second = d.lock.elsewhereRoots(SUB);
    assert.equal(second.length, 31, "the 31 new ones (the 64th turned down at setup)");
    assert.ok(second.every((r) => !first.includes(r)));
    await d.runner.run(d.lock.rejectElsewhere(SUB, second));
    await d.runner.run(d.lock.refresh(SUB));
    assert.equal(d.lock.elsewhere(SUB), null, "none of the 63 told again");
    assert.deepEqual(await rejectedTofuOf(d), tofuKept, "the one turned down at setup kept as it was");
  } finally {
    d.runner.shutdown();
  }
});

test("这不是我的 turns down only what the card showed: a lock told of since, not on it, is told still; refused off the lock", async () => {
  const { st, d } = await onB();
  try {
    const fake = await forged(1);
    const x = device("x");
    await x.runner.run(x.lock.signGrant(SUB, body(), "why"));
    const a = x.lock.pinnedOf(SUB) as Entry[];
    st.kept.set("st9", [fake]);
    await d.runner.run(d.lock.refresh(SUB));
    const shown = d.lock.elsewhereRoots(SUB);
    assert.deepEqual(shown, [entryHash(fake[0]!)]);
    // (the real one told of after the card was drawn)
    st.kept.set("st1", [a]);
    await d.runner.run(d.lock.refresh(SUB));
    await d.runner.run(d.lock.rejectElsewhere(SUB, shown));
    assert.deepEqual(d.lock.elsewhereRoots(SUB), [entryHash(a[0]!)]);
    // (a root never told is not taken either)
    await d.runner.run(d.lock.rejectElsewhere(SUB, ["ab".repeat(32)]));
    assert.deepEqual(d.lock.elsewhereRoots(SUB), [entryHash(a[0]!)]);
    // Off its person's own lock (none pinned): refused.
    const n = device("n", st);
    await n.runner.run(n.lock.refresh(SUB));
    const r = await n.runner.run(Effect.result(n.lock.rejectElsewhere(SUB, [entryHash(a[0]!)])));
    assert.equal(r._tag, "Failure");
    n.runner.shutdown();
    x.runner.shutdown();
  } finally {
    d.runner.shutdown();
  }
});

test("a station saying a new genesis after one was said not to be theirs: told again, and 开启 offered beside it (`dismissedElsewhere`)", async () => {
  const { st, d } = await onB();
  try {
    st.kept.set("st9", [await forged(1)]);
    await d.runner.run(d.lock.refresh(SUB));
    assert.equal(d.lock.dismissedElsewhere(SUB), false, "nothing said yet: the notice alone");
    await d.runner.run(d.lock.rejectElsewhere(SUB, d.lock.elsewhereRoots(SUB)));
    st.kept.set("st9", [await forged(2)]);
    await d.runner.run(d.lock.refresh(SUB));
    assert.equal(d.lock.elsewhereRoots(SUB).length, 1, "the new one told");
    assert.equal(d.lock.dismissedElsewhere(SUB), true, "and a first vault offered beside it");
  } finally {
    d.runner.shutdown();
  }
});

test("the stations keeping only a lock this device said is not theirs: `replaced` as they say, but none of its devices asked to approve", async () => {
  const w = await twoLocks();
  const { d } = w;
  try {
    await d.runner.run(d.lock.refresh(SUB));
    const mine = d.lock.approvers(SUB).map((x) => x.id);
    await d.runner.run(d.lock.rejectElsewhere(SUB, d.lock.elsewhereRoots(SUB)));
    // (every station now keeps A alone)
    w.st.kept.set("st2", [w.a]);
    await d.runner.run(d.lock.refresh(SUB));
    assert.equal(d.lock.standing(SUB), "replaced", "what the stations say is kept as evidence");
    assert.deepEqual(d.lock.approvers(SUB).map((x) => x.id), mine, "whom it dials: the lock pinned's devices, never the dismissed one's");
  } finally {
    d.runner.shutdown();
  }
});

test("撤销 of 这不是我的: exactly the roots that press added are told again, one dismissed before stays dismissed, and 发送批准请求 dials them", async () => {
  const { st, d } = await onB();
  try {
    const before = await forged(1);
    st.kept.set("st9", [before]);
    await d.runner.run(d.lock.refresh(SUB));
    await d.runner.run(d.lock.rejectElsewhere(SUB, d.lock.elsewhereRoots(SUB)));
    // (a second press, of what is told after: the one to undo)
    const x = device("x");
    await x.runner.run(x.lock.signGrant(SUB, body(), "why"));
    const a = x.lock.pinnedOf(SUB) as Entry[];
    st.kept.set("st1", [a]);
    await d.runner.run(d.lock.refresh(SUB));
    assert.deepEqual(d.lock.elsewhereRoots(SUB), [entryHash(a[0]!)]);
    await d.runner.run(d.lock.rejectElsewhere(SUB, d.lock.elsewhereRoots(SUB)));
    assert.equal(d.lock.elsewhere(SUB), null);
    const batch = d.lock.elsewhereUndoable(SUB);
    assert.notEqual(batch, null);
    await d.runner.run(d.lock.undoElsewhere(SUB, batch!));
    await d.runner.run(d.lock.refresh(SUB));
    assert.deepEqual(d.lock.elsewhereRoots(SUB), [entryHash(a[0]!)], "A told again; the one dismissed before not");
    assert.equal(d.lock.elsewhereUndoable(SUB), null, "nothing more to undo");
    const j = adbOn(d);
    await j.runner.run(j.adb.run({ kind: "personalJoin", sub: SUB, elsewhere: true }));
    assert.deepEqual(j.begun, [[[SUB], [x.id]]], "its request dials A's devices again");
    j.runner.shutdown();
    // (through the call too, and kept on the device: a lock made anew reads the list without A)
    const again = new PersonalLock({ host: d.host, runner: d.runner, cloud: d.cloud.call, device: () => Effect.succeed(d.id), label: () => "d", changed: () => {}, stations: st.env });
    await d.runner.run(again.refresh(SUB));
    assert.deepEqual(again.elsewhereRoots(SUB), [entryHash(a[0]!)]);
    x.runner.shutdown();
  } finally {
    d.runner.shutdown();
  }
});

test("the card's request with this device no longer on its own lock as the press reads it: it ends, saying to look again, and nothing is dialled", async () => {
  const w = await twoLocks();
  const { d } = w;
  try {
    await d.runner.run(d.lock.refresh(SUB));
    assert.notEqual(d.lock.elsewhere(SUB), null);
    // (every station keeping A alone by the press: the read on it finds this device `replaced`)
    w.st.kept.set("st2", [w.a]);
    const j = adbOn(d);
    const r = await j.runner.run(Effect.result(j.adb.run({ kind: "personalJoin", sub: SUB, elsewhere: true })));
    assert.equal(d.lock.standing(SUB), "replaced");
    assert.equal(r._tag === "Failure" ? r.failure.code : "begun", "personal_elsewhere_changed");
    assert.deepEqual(j.begun, [], "no hello at all, ordinary or not");
    j.runner.shutdown();
  } finally {
    d.runner.shutdown();
  }
});

const notMineOf = async (d: ReturnType<typeof device>) => {
  const kept = await d.runner.run(Effect.orElseSucceed(d.host.storageGet(`personal-elsewhere-not-mine-${hex(utf8(SUB))}`), () => null));
  return kept === null ? null : (JSON.parse(new TextDecoder().decode(kept)) as { roots: string[]; last: { n: number; added: string[]; evicted: string[] } | null });
};

test("dismissed by mistake, then every station keeping that lock alone (`replaced`): 撤销 still offered and works", async () => {
  const w = await twoLocks();
  const { d } = w;
  try {
    await d.runner.run(d.lock.refresh(SUB));
    await d.runner.run(d.lock.rejectElsewhere(SUB, d.lock.elsewhereRoots(SUB)));
    w.st.kept.set("st2", [w.a]);
    await d.runner.run(d.lock.refresh(SUB));
    assert.equal(d.lock.standing(SUB), "replaced");
    const batch = d.lock.elsewhereUndoable(SUB);
    assert.notEqual(batch, null, "the way back offered on that page too");
    await d.runner.run(d.lock.undoElsewhere(SUB, batch!));
    assert.equal(d.lock.dismissedElsewhere(SUB), false);
    // (A no longer dismissed: the devices that may let this one in are A's again)
    assert.deepEqual(d.lock.approvers(SUB).map((x) => x.id), [w.x.id]);
  } finally {
    d.runner.shutdown();
  }
});

test("an old 撤销 card after a newer press undoes nothing: refused, both presses stay; each press is kept with the list in one record, across a restart", async () => {
  const { st, d } = await onB();
  try {
    const f1 = await forged(1), f2 = await forged(2);
    st.kept.set("st9", [f1]);
    await d.runner.run(d.lock.refresh(SUB));
    await d.runner.run(d.lock.rejectElsewhere(SUB, d.lock.elsewhereRoots(SUB)));
    const first = d.lock.elsewhereUndoable(SUB)!;
    st.kept.set("st9", [f1, f2]);
    await d.runner.run(d.lock.refresh(SUB));
    await d.runner.run(d.lock.rejectElsewhere(SUB, d.lock.elsewhereRoots(SUB)));
    const second = d.lock.elsewhereUndoable(SUB)!;
    assert.notEqual(first, second);
    const kept = await notMineOf(d);
    assert.deepEqual([kept?.roots, kept?.last?.n, kept?.last?.added], [[entryHash(f1[0]!), entryHash(f2[0]!)], second, [entryHash(f2[0]!)]], "the list and the press, one record");
    // (the first press's card, still shown somewhere: refused)
    const r = await d.runner.run(Effect.result(d.lock.undoElsewhere(SUB, first)));
    assert.equal(r._tag === "Failure" ? r.failure.code : "undone", "personal_elsewhere_changed");
    assert.equal(d.lock.elsewhere(SUB), null, "neither told again");
    // (after a restart the newer press is what 撤销 undoes)
    const again = new PersonalLock({ host: d.host, runner: d.runner, cloud: d.cloud.call, device: () => Effect.succeed(d.id), label: () => "d", changed: () => {}, stations: st.env });
    await d.runner.run(again.refresh(SUB));
    assert.equal(again.elsewhereUndoable(SUB), second);
    await d.runner.run(again.undoElsewhere(SUB, second));
    await d.runner.run(again.refresh(SUB));
    assert.deepEqual(again.elsewhereRoots(SUB), [entryHash(f2[0]!)], "the second press's root told again, the first's not");
  } finally {
    d.runner.shutdown();
  }
});

test("a press at the list's cap, undone at once: what it let go is put back, the list as it was", async () => {
  const st = stations();
  const d = device("d", st);
  try {
    // (1024 dismissed before, kept on the device)
    const full = Array.from({ length: 1024 }, (_, i) => i.toString(16).padStart(64, "0"));
    await d.runner.run(d.host.storageSet(`personal-elsewhere-not-mine-${hex(utf8(SUB))}`, utf8(JSON.stringify({ roots: full, last: null }))));
    await d.runner.run(d.lock.refresh(SUB));
    await d.runner.run(d.lock.signGrant(SUB, body(), "why"));
    st.kept.set("st0", [d.lock.pinnedOf(SUB) as Entry[]]);
    st.kept.set("st9", [await forged(1)]);
    await d.runner.run(d.lock.refresh(SUB));
    await d.runner.run(d.lock.rejectElsewhere(SUB, d.lock.elsewhereRoots(SUB)));
    assert.deepEqual((await notMineOf(d))?.last?.evicted, [full[0]]);
    await d.runner.run(d.lock.undoElsewhere(SUB, d.lock.elsewhereUndoable(SUB)!));
    assert.deepEqual(new Set((await notMineOf(d))?.roots), new Set(full), "as before the press");
  } finally {
    d.runner.shutdown();
  }
});

test("press, undo, press again: the old card's 撤销 never matches the new press (numbers are never given twice), and B stays dismissed", async () => {
  const { st, d } = await onB();
  try {
    const fa = await forged(1), fb = await forged(2);
    st.kept.set("st9", [fa]);
    await d.runner.run(d.lock.refresh(SUB));
    await d.runner.run(d.lock.rejectElsewhere(SUB, d.lock.elsewhereRoots(SUB)));
    const first = d.lock.elsewhereUndoable(SUB)!;
    await d.runner.run(d.lock.undoElsewhere(SUB, first));
    st.kept.set("st9", [fb]);
    await d.runner.run(d.lock.refresh(SUB));
    await d.runner.run(d.lock.rejectElsewhere(SUB, d.lock.elsewhereRoots(SUB)));
    const second = d.lock.elsewhereUndoable(SUB)!;
    assert.notEqual(second, first);
    // (the first card's undo, late or stale)
    const r = await d.runner.run(Effect.result(d.lock.undoElsewhere(SUB, first)));
    assert.equal(r._tag === "Failure" ? r.failure.code : "undone", "personal_elsewhere_changed");
    assert.equal(d.lock.elsewhere(SUB), null, "B stays dismissed");
    // (nor across a restart: the number kept with the list)
    const again = new PersonalLock({ host: d.host, runner: d.runner, cloud: d.cloud.call, device: () => Effect.succeed(d.id), label: () => "d", changed: () => {}, stations: st.env });
    await d.runner.run(again.refresh(SUB));
    await d.runner.run(again.undoElsewhere(SUB, second));
    st.kept.set("st9", [fa]);
    await d.runner.run(again.refresh(SUB));
    await d.runner.run(again.rejectElsewhere(SUB, again.elsewhereRoots(SUB)));
    assert.ok(again.elsewhereUndoable(SUB)! > second, "a third press numbered past both");
  } finally {
    d.runner.shutdown();
  }
});

test("an older full read landing after a newer word: what the card tells of goes by each station's latest word, never the late answer", async () => {
  const { st, d } = await onB();
  try {
    const fake = await forged(1);
    const x = device("x");
    await x.runner.run(x.lock.signGrant(SUB, body(), "why"));
    const a = x.lock.pinnedOf(SUB) as Entry[];
    // (a full read begun when st9 still kept the forged one, its answer late)
    const late = [...st.kept.values()].flat().concat([fake]);
    st.kept.set("st1", [a]);
    await d.runner.run(d.lock.refresh(SUB));
    assert.deepEqual(d.lock.elsewhereRoots(SUB), [entryHash(a[0]!)]);
    st.say.late = late.map((c) => JSON.parse(JSON.stringify(c)) as Entry[]);
    await d.runner.run(d.lock.refresh(SUB));
    assert.deepEqual(d.lock.elsewhereRoots(SUB), [entryHash(a[0]!)], "the forged one in the late answer is not told");
    x.runner.shutdown();
  } finally {
    d.runner.shutdown();
  }
});

test("a station telling A in one workspace and C in another: both told, that station counted once for each", async () => {
  const { st, d } = await onB();
  try {
    const x = device("x");
    await x.runner.run(x.lock.signGrant(SUB, body(), "why"));
    const a = x.lock.pinnedOf(SUB) as Entry[];
    const c = await forged(3);
    // (its word: all its addresses' together, views/lock.ts `personalStations` `words`)
    st.kept.set("st1", [a, c]);
    await d.runner.run(d.lock.refresh(SUB));
    assert.deepEqual(new Set(d.lock.elsewhereRoots(SUB)), new Set([entryHash(a[0]!), entryHash(c[0]!)]));
    assert.ok(d.lock.elsewhereDevices(SUB).some((dev) => dev.id === x.id), "A's devices among whom it dials");
    x.runner.shutdown();
  } finally {
    d.runner.shutdown();
  }
});

test("a station taken off the lists: its last word kept, but the lock only it told of is no longer on the card", async () => {
  const { st, d } = await onB();
  try {
    st.kept.set("st9", [await forged(1)]);
    await d.runner.run(d.lock.refresh(SUB));
    assert.equal(d.lock.elsewhereRoots(SUB).length, 1);
    st.say.off.add("st9");
    await d.runner.run(d.lock.refresh(SUB));
    assert.ok(st.env.words().said.has("st9"), "its word still kept");
    assert.deepEqual(d.lock.elsewhereRoots(SUB), [], "nothing told of it");
  } finally {
    d.runner.shutdown();
  }
});

/// Device n, nothing pinned, its stations keeping lock A (device x alone) and lock B (devices y and z), B kept before
/// A as on the station of issue #9639 (read order picks A by itself).
async function newDeviceBeside() {
  const st = stations();
  const x = device("x");
  await x.runner.run(x.lock.signGrant(SUB, body(), "why"));
  const a = x.lock.pinnedOf(SUB) as Entry[];
  const y = device("y");
  await y.runner.run(y.lock.signGrant(SUB, body(), "why"));
  const z = device("z");
  const zKey = await z.runner.run(z.lock.makeKey());
  const b = await y.runner.run(y.lock.addDevice(SUB, { key: zKey, id: z.id, label: "z" }, "why"));
  st.kept.set("st1", [b, a]);
  const n = device("n", st);
  await n.runner.run(n.lock.makeKey());
  return { st, n, x, y, z, a, b, done: () => [x, y, z, n].forEach((d) => d.runner.shutdown()) };
}

test("nothing pinned, the stations keeping two geneses: none picked by read order; the devices of both asked, said to be unverified", async () => {
  const w = await newDeviceBeside();
  try {
    await w.n.runner.run(w.n.lock.refresh(SUB));
    assert.equal(w.n.lock.standing(SUB), "outside");
    assert.equal(w.n.lock.root(SUB), null);
    assert.deepEqual(new Set(w.n.lock.approvers(SUB).map((d) => d.id)), new Set([w.x.id, w.y.id, w.z.id]));
    assert.equal(w.n.lock.approversUnverified(SUB), true);
    // (one genesis alone: its devices, as before, nothing said unverified)
    w.st.kept.set("st1", [w.b]);
    await w.n.runner.run(w.n.lock.refresh(SUB));
    assert.deepEqual(new Set(w.n.lock.approvers(SUB).map((d) => d.id)), new Set([w.y.id, w.z.id]));
    assert.equal(w.n.lock.approversUnverified(SUB), false);
  } finally {
    w.done();
  }
});

test("nothing pinned, several geneses: the one whose device's code was typed is pinned, only with that device on it; a self-signed one is not", async () => {
  const w = await newDeviceBeside();
  try {
    const f = device("f");
    await f.runner.run(f.lock.signGrant(SUB, body(), "why"));
    const nKey = w.n.lock.keyId(SUB)!;
    const forged = await f.runner.run(f.lock.addDevice(SUB, { key: nKey, id: w.n.id, label: "n" }, "why"));
    w.st.kept.set("st9", [forged]);
    await w.n.runner.run(w.n.lock.refresh(SUB));
    assert.equal(w.n.lock.root(SUB), null, "no read pins any of them");
    // (the code shown on y typed: y brings B with n on it; a forged chain y is not on is refused)
    const bad = await w.n.runner.run(Effect.result(w.n.lock.joined(SUB, forged, new Set([w.y.id]))));
    assert.equal(bad._tag === "Failure" ? bad.failure.code : "taken", "personal_outside");
    const b2 = await w.y.runner.run(w.y.lock.addDevice(SUB, { key: nKey, id: w.n.id, label: "n" }, "why"));
    await w.n.runner.run(w.n.lock.joined(SUB, b2, new Set([w.y.id])));
    assert.equal(w.n.lock.root(SUB), entryHash(w.b[0]!));
    assert.equal(w.n.lock.standing(SUB), "member");
    f.runner.shutdown();
  } finally {
    w.done();
  }
});

// The phone (y, on B) approved n, its answer lost on the way back (views/pair.ts `signedAnyway`): B with n on it is
// found among every genesis this read heard, though neither pinned, nor the chain read order goes by, nor the cloud's.
test("nothing pinned, several geneses, the approval's answer lost: the lock of the device whose code was typed is found in what this read heard", async () => {
  const w = await newDeviceBeside();
  try {
    const nKey = w.n.lock.keyId(SUB)!;
    const b2 = await w.y.runner.run(w.y.lock.addDevice(SUB, { key: nKey, id: w.n.id, label: "n" }, "why"));
    // (A read after B: what read order alone would go by)
    w.st.kept.set("st1", [b2, w.a]);
    await w.n.runner.run(w.n.lock.refresh(SUB));
    assert.equal(w.n.lock.root(SUB), null);
    assert.equal(w.n.cloud.kept.entries.length, 0, "the cloud keeps none of it");
    const rootB = entryHash(w.b[0]!);
    // (a root no device whose code was typed said, or a device not on it: nothing)
    assert.equal(await w.n.runner.run(w.n.lock.recoverJoined(SUB, new Set([entryHash(w.a[0]!)]), undefined, new Set([w.y.id]))), null);
    assert.equal(await w.n.runner.run(w.n.lock.recoverJoined(SUB, new Set([rootB]), undefined, new Set([w.x.id]))), null);
    const found = await w.n.runner.run(w.n.lock.recoverJoined(SUB, new Set([rootB]), undefined, new Set([w.y.id])));
    assert.equal(found === null ? null : entryHash(found[0]!), rootB);
    assert.equal(w.n.lock.root(SUB), rootB);
    assert.equal(w.n.lock.standing(SUB), "member");
  } finally {
    w.done();
  }
});

test("restart writes directed supersedes in genesis; joined + attestSupersede hides superseded chain from elsewhere and unpinned devices without extra rule calls", async () => {
  const st = stations();
  const x = device("x", st);
  const y = device("y", st);
  const n = device("n", st);
  try {
    // 1. Fresh begin omits supersedes; restart includes the left genesis root.
    await x.runner.run(x.lock.signGrant(SUB, body(), "why"));
    const chainA = x.lock.pinnedOf(SUB) as Entry[];
    const rootA = entryHash(chainA[0]!);
    assert.equal((chainA[0]!.body as { device: { supersedes?: unknown } }).device.supersedes, undefined);

    await x.runner.run(x.lock.restart(SUB, "start fresh"));
    const chainR = x.lock.pinnedOf(SUB) as Entry[];
    const rootR = entryHash(chainR[0]!);
    assert.notEqual(rootR, rootA);
    assert.deepEqual((chainR[0]!.body as { device: { supersedes?: string[] } }).device.supersedes, [rootA]);

    // 2. Chain B begun on y; x joins B leaving chainR, then attests supersession of chainR (and rootA).
    await y.runner.run(y.lock.signGrant(SUB, body(), "why"));
    const xKey = x.lock.keyId(SUB)!;
    const chainB1 = await y.runner.run(y.lock.addDevice(SUB, { key: xKey, id: x.id, label: "x" }, "add x"));
    const rootB = entryHash(chainB1[0]!);
    st.kept.set("st1", [chainB1, chainR, chainA]);
    await x.runner.run(x.lock.joined(SUB, chainB1, new Set([y.id])));
    assert.deepEqual(new Set(x.lock.supersedeUnsaid(SUB)), new Set([rootA, rootR]));

    await x.runner.run(x.lock.attestSupersede(SUB, "attest left chains"));
    assert.deepEqual(x.lock.supersedeUnsaid(SUB), []);
    const chainB2 = x.lock.pinnedOf(SUB) as Entry[];
    assert.equal(chainB2.length, chainB1.length + 1);
    st.kept.set("st1", [chainB2, chainR, chainA]);

    // 3. A device pinned to B (y) no longer sees superseded chainA or chainR in elsewhere, and re-reading adds 0 rule calls.
    await y.runner.run(y.lock.refresh(SUB));
    assert.equal(y.lock.elsewhere(SUB), null);
    const snap = snapshot();
    assert.equal(y.lock.elsewhere(SUB), null);
    assert.deepEqual(since(snap).calls, {});

    // 4. An unpinned device n seeing multiple distinct geneses keeps approversUnverified = true even when one
    //    claims supersession, so an attacker can never suppress the verification warning on a fresh device.
    await n.runner.run(n.lock.makeKey());
    await n.runner.run(n.lock.refresh(SUB));
    assert.equal(n.lock.approversUnverified(SUB), true);
    assert.deepEqual(new Set(n.lock.approvers(SUB).map((d) => d.id)), new Set([y.id, x.id]));
  } finally {
    x.runner.shutdown();
    y.runner.shutdown();
    n.runner.shutdown();
  }
});

test("selectMemberChain & updateMemberChains: pure directed supersession, persisted conflict across swaps/drops, station conflicts, and supersession convergence", async () => {
  const { selectMemberChain, updateMemberChains } = await import("../src/views/vault.ts");
  const { ed25519 } = await import("@noble/curves/ed25519.js");

  const mkSigner = () => {
    const priv = ed25519.utils.randomSecretKey();
    const pub = ed25519.getPublicKey(priv);
    const id = `ed25519:${hex(pub)}`;
    return {
      id,
      hex: hex(pub),
      sign: (msg: Uint8Array) => hex(ed25519.sign(msg, priv)),
    };
  };
  const mkEntry = (signer: ReturnType<typeof mkSigner>, seq: number, prev: string | null, at: number, kind: string, body: unknown): Entry => {
    const e = { v: 1, ws: `person:${SUB}`, seq, prev, at, kind, body } as Omit<Entry, "sig">;
    const h = entryHash(e as Entry);
    const msg = new Uint8Array([...utf8("stillfail-lock/1 sig\0"), ...Buffer.from(h, "hex")]);
    return { ...e, sig: { key: signer.id, alg: "Ed25519" as const, sig: signer.sign(msg) } } as Entry;
  };

  const alice1 = mkSigner(), alice2 = mkSigner(), eveLog = mkSigner();
  const a0 = mkEntry(alice1, 0, null, 1000, "genesis", {
    sub: SUB,
    device: { key: alice1.id, id: alice1.hex, label: "a1", sign_key: alice1.id },
  });
  const rootA = entryHash(a0);
  const chainA: Entry[] = [a0];

  const e0 = mkEntry(eveLog, 0, null, 9000, "genesis", {
    sub: SUB,
    device: { key: eveLog.id, id: eveLog.hex, label: "eve", sign_key: eveLog.id },
  });
  const rootE = entryHash(e0);
  const e1Forged = mkEntry(eveLog, 1, rootE, 9001, "device", {
    key: alice1.id, id: alice1.hex, label: "a1", sign_key: alice1.id, supersedes: [rootA],
  });
  const chainEve: Entry[] = [e0, e1Forged];

  // 1. Unattested conflict and forged supersession both fail closed (`null`) regardless of order.
  assert.equal(selectMemberChain([chainA, chainEve], SUB), null);
  assert.equal(selectMemberChain([chainEve, chainA], SUB), null);

  // 2. Authorized supersession (alice1 joins chainB begun by alice2 and self-signs `supersedes: [rootA]`) wins regardless of order.
  const b0 = mkEntry(alice2, 0, null, 2000, "genesis", {
    sub: SUB,
    device: { key: alice2.id, id: alice2.hex, label: "a2", sign_key: alice2.id },
  });
  const rootB = entryHash(b0);
  const b1 = mkEntry(alice2, 1, rootB, 2001, "device", {
    key: alice1.id, id: alice1.hex, label: "a1", sign_key: alice1.id,
  });
  const b2 = mkEntry(alice1, 2, entryHash(b1), 2002, "device", {
    key: alice1.id, id: alice1.hex, label: "a1", sign_key: alice1.id, supersedes: [rootA],
  });
  const chainB: Entry[] = [b0, b1, b2];
  assert.equal(entryHash(selectMemberChain([chainA, chainB], SUB)![0]!), rootB);
  assert.equal(entryHash(selectMemberChain([chainB, chainA], SUB)![0]!), rootB);

  // 3. Mutual cycle fails closed (`null`).
  const c1 = mkEntry(alice1, 0, null, 3000, "genesis", { sub: SUB, device: { key: alice1.id, id: alice1.hex, label: "a1" } });
  const rootC1 = entryHash(c1);
  const c2 = mkEntry(alice1, 0, null, 3100, "genesis", { sub: SUB, device: { key: alice1.id, id: alice1.hex, label: "a1", supersedes: [rootC1] } });
  const rootC2 = entryHash(c2);
  const c1Back = mkEntry(alice1, 1, rootC1, 3050, "device", { key: alice1.id, id: alice1.hex, label: "a1", supersedes: [rootC2] });
  assert.equal(selectMemberChain([[c1, c1Back], [c2]], SUB), null);

  // 4. `updateMemberChains`: single-station swap `A -> unattested Eve`, drop-then-swap `A -> empty -> Eve`,
  //    explicit station `conflicts`, and automatic convergence once superseding `B` arrives.
  const mkHeld = () => ({ vaults: {}, boxes: {}, items: {}, requests: {}, askSeq: 0, memberChains: undefined, memberChainsByStation: undefined, memberRoots: undefined, memberConflictsByStation: undefined, memberConflicts: undefined }) as unknown as Parameters<typeof updateMemberChains>[0];

  // 4a. Multi-station conflict (`st1` has A, `st2` has Eve) fails closed.
  const h1 = mkHeld();
  updateMemberChains(h1, "st1", { [SUB]: chainA }, [], () => true);
  assert.equal(entryHash(h1.memberChains![SUB]![0]!), rootA);
  assert.equal(h1.memberConflicts, undefined);
  updateMemberChains(h1, "st2", { [SUB]: chainEve }, [], () => true);
  assert.equal(h1.memberChains?.[SUB], undefined, "conflicting member must be excluded from memberChains");
  assert.deepEqual(new Set(h1.memberConflicts![SUB]!.roots), new Set([rootA, rootE]));
  assert.deepEqual(new Set(h1.memberConflicts![SUB]!.stations), new Set(["st1", "st2"]));

  // 4b. Single-station silent root swap (`st1` reports A, then swaps to unattested Eve) STILL fails closed via persisted memberRoots!
  const h2 = mkHeld();
  updateMemberChains(h2, "st1", { [SUB]: chainA }, [], () => true);
  updateMemberChains(h2, "st1", { [SUB]: chainEve }, [], () => true);
  assert.equal(h2.memberChains?.[SUB], undefined, "silent root swap on one station must fail closed");
  assert.deepEqual(new Set(h2.memberConflicts![SUB]!.roots), new Set([rootA, rootE]));

  // 4c. Drop-then-swap (`st1` reports A, then empty {}, then unattested Eve): stale station copy cleared on empty,
  //     memberRoots remembers A, so Eve still conflicts and fails closed!
  const h3 = mkHeld();
  updateMemberChains(h3, "st1", { [SUB]: chainA }, [], () => true);
  updateMemberChains(h3, "st1", {}, [], () => true);
  assert.equal(h3.memberChainsByStation?.[SUB]?.st1, undefined, "empty response clears stale station entry");
  assert.equal(h3.memberChains?.[SUB], undefined);
  updateMemberChains(h3, "st1", { [SUB]: chainEve }, [], () => true);
  assert.equal(h3.memberChains?.[SUB], undefined, "drop-then-swap must still conflict against remembered root A");
  assert.deepEqual(new Set(h3.memberConflicts![SUB]!.roots), new Set([rootA, rootE]));

  // 4d. Station reports explicit `conflicts: [SUB]` (with empty chains): clears memberChains and records conflict.
  const h4 = mkHeld();
  updateMemberChains(h4, "st1", { [SUB]: chainA }, [], () => true);
  updateMemberChains(h4, "st1", {}, [SUB], () => true);
  assert.equal(h4.memberChains?.[SUB], undefined);
  assert.deepEqual(h4.memberConflicts![SUB]!.stations, ["st1"]);

  // 4e. Upgraded station's explicit resolution (`chains[SUB]=chainB` + `superseded[SUB]=[chainA]`) verifies `A -> B`
  //     and converges without local candidate-inference cache.
  const h5 = mkHeld();
  updateMemberChains(h5, "st1", { [SUB]: chainA }, {}, () => true, { legacy: false });
  updateMemberChains(h5, "st1", { [SUB]: chainB }, {}, () => true, { legacy: false, superseded: { [SUB]: [chainA] } });
  assert.equal(h5.memberConflicts, undefined);
  assert.equal(entryHash(h5.memberChains![SUB]![0]!), rootB);
  assert.deepEqual(h5.memberPinnedRoots![SUB], [rootB]);
});

test("supersedeDue persists across reload, confirmSigner clears it, and unauthored restart while outside does not trigger supersedeUnsaid", async () => {
  const st = stations();
  const x = device("x", st);
  const y = device("y", st);
  const z = device("z", st);
  try {
    // 1. x starts A, y starts B and adds x's key, x joins B leaving A -> supersedeUnsaid has [rootA].
    await x.runner.run(x.lock.signGrant(SUB, body(), "why"));
    const chainA = x.lock.pinnedOf(SUB) as Entry[];
    const rootA = entryHash(chainA[0]!);
    await y.runner.run(y.lock.signGrant(SUB, body(), "why"));
    const chainB = await y.runner.run(y.lock.addDevice(SUB, { key: x.lock.keyId(SUB)!, id: x.id, label: "x" }, "add x"));
    st.kept.set("st1", [chainA, chainB]);
    await x.runner.run(x.lock.joined(SUB, chainB, new Set([y.id])));
    assert.deepEqual(x.lock.supersedeUnsaid(SUB), [rootA]);

    // 2. Reload a fresh PersonalLock on x's same host storage/keychain (simulating app restart after cancelled biometric):
    //    `supersedeUnsaid` must still be `[rootA]`!
    const xReloaded = new PersonalLock({
      host: x.host,
      runner: x.runner,
      cloud: x.cloud.call,
      device: () => Effect.succeed(x.id),
      label: () => "x",
      changed: () => {},
      stations: st.env,
    });
    await x.runner.run(xReloaded.refresh(SUB));
    assert.deepEqual(xReloaded.supersedeUnsaid(SUB), [rootA], "supersedeDue must survive app reload");

    // 3. Biometric failure during confirmSigner leaves supersedeUnsaid intact; subsequent confirmSigner clears it.
    const origGet = x.host.secureGet;
    x.host.secureGet = () => Effect.fail(new CoreError("cancelled", "cancelled", 400) as never);
    await assert.rejects(x.runner.run(xReloaded.confirmSigner(SUB, "confirm")));
    assert.deepEqual(xReloaded.supersedeUnsaid(SUB), [rootA], "failed confirmSigner keeps supersedeUnsaid pending");

    x.host.secureGet = origGet;
    await x.runner.run(xReloaded.confirmSigner(SUB, "confirm"));
    assert.deepEqual(xReloaded.supersedeUnsaid(SUB), [], "successful confirmSigner attests supersession and clears supersedeUnsaid");
    const chainBAfter = xReloaded.pinnedOf(SUB) as Entry[];
    assert.equal(chainBAfter.length, chainB.length + 1);

    // 4. Device z is `outside` (never a member on A), sees A, and calls `restart` while outside:
    //    `left` records rootA so elsewhere stays quiet, but `supersedeUnsaid` MUST be empty (not authorized on A).
    st.kept.set("st1", [chainA]);
    await z.runner.run(z.lock.refresh(SUB));
    assert.equal(z.lock.standing(SUB), "outside");
    await z.runner.run(z.lock.restart(SUB, "fresh start"));
    assert.deepEqual(await leftOf(z), [rootA]);
    assert.deepEqual(z.lock.supersedeUnsaid(SUB), [], "unauthored restart while outside must not create supersedeUnsaid");
  } finally {
    x.runner.shutdown();
    y.runner.shutdown();
    z.runner.shutdown();
  }
});

test("when B supersedes A, a device still pinned to A still sees B in elsewhere", async () => {
  const st = stations();
  const x = device("x", st);
  const y = device("y", st);
  try {
    // Chain A has [x]. x restarts to B (which supersedes A). A separate view pinned to A still sees B in elsewhere.
    await x.runner.run(x.lock.signGrant(SUB, body(), "why"));
    const chainA = x.lock.pinnedOf(SUB) as Entry[];
    const rootA = entryHash(chainA[0]!);
    await y.runner.run(y.lock.makeKey());
    const chainA2 = await x.runner.run(x.lock.addDevice(SUB, { key: y.lock.keyId(SUB)!, id: y.id, label: "y" }, "add y"));
    await y.runner.run(y.lock.joined(SUB, chainA2, new Set([x.id])));

    // B has [x, y] and both attest superseding A; pin a clone on A to observe elsewhere from A's side.
    await x.runner.run(x.lock.restart(SUB, "new root"));
    const chainB1 = await x.runner.run(x.lock.addDevice(SUB, { key: y.lock.keyId(SUB)!, id: y.id, label: "y" }, "add y to B"));
    const rootB = entryHash(chainB1[0]!);
    st.kept.set("st1", [chainB1, chainA2]);
    // Even if only x attested so far, y on A sees B; and after y also attests on a separate copy, A's view still sees B.
    await y.runner.run(y.lock.refresh(SUB));
    assert.deepEqual(y.lock.elsewhereRoots(SUB), [rootB]);
    assert.notEqual(rootB, rootA);
  } finally {
    x.runner.shutdown();
    y.runner.shutdown();
  }
});

// The same refusal, the stations saying only chains that do not hold by their signatures (or one alone that does):
// what holds is what this device goes by, at once; where nothing they say holds, the cloud's copy, if it holds.
for (const said of ["broken", "one"] as const) {
  test(`a genesis refused by the cloud's copy, the stations saying ${said === "broken" ? "only a chain that does not hold: the cloud's copy, verified, gives whom to ask" : "one lock that holds: its devices asked at once"}`, async () => {
    const st = stations();
    const x = device("x");
    await x.runner.run(x.lock.signGrant(SUB, body(), "why"));
    const a = x.lock.pinnedOf(SUB) as Entry[];
    const y = device("y");
    await y.runner.run(y.lock.signGrant(SUB, body(), "why"));
    const b = y.lock.pinnedOf(SUB) as Entry[];
    const broken = [{ ...b[0]!, sig: { ...b[0]!.sig!, sig: "00".repeat(64) } }] as Entry[];
    const host = new FakeHost();
    host.appKeys = true;
    host.randomBytes = (u: Uint8Array) => void u.fill(0x6e);
    const sealed = new Map<string, Uint8Array>();
    host.secureSet = (key: string, value: Uint8Array) => Effect.sync(() => void sealed.set(key, value));
    host.secureGet = (key: string) => Effect.succeed(sealed.get(key) ?? null);
    host.secureAsk = () => Effect.void;
    const runner = new Runner(host.time.clock);
    const cloudCall = (_s: string, method: string, _p: string, sent: unknown) =>
      Effect.suspend(() => {
        if (method === "GET") return Effect.succeed({ entries: a });
        if ((sent as { cas?: boolean })?.cas === true) {
          st.kept.set("st1", said === "broken" ? [broken] : [b]);
          return Effect.andThen(st.env.read(SUB), Effect.fail(new CoreError("lock_exists", "a lock exists", 409)));
        }
        return Effect.succeed({});
      }) as import("effect").Effect.Effect<unknown, CoreErrorT>;
    const n = new PersonalLock({ host, runner, cloud: cloudCall, device: () => Effect.succeed("6e".repeat(32)), label: () => "n", changed: () => {}, stations: st.env });
    try {
      await runner.run(n.refresh(SUB));
      const r = await runner.run(Effect.result(n.open(SUB, "why")));
      assert.equal(r._tag, "Failure");
      assert.deepEqual(n.approvers(SUB).map((d) => d.id), [said === "broken" ? x.id : y.id]);
      assert.equal(n.approversUnverified(SUB), false);
      assert.equal(n.standing(SUB), "outside", "outside the lock that holds: the page offers to ask, or 我的其它设备都不在了");
    } finally {
      runner.shutdown();
      x.runner.shutdown();
      y.runner.shutdown();
    }
  });
}

// The same refusal with nothing anywhere that holds (a station's and the cloud's chain both broken), or the cloud then
// saying none: the refusal says so with the step, and this device stands `outside` with nobody to ask, so the page
// offers to ask, then 我的其它设备都不在了 (`restart`), which replaces the cloud's genesis: never 开启 into the same
// refusal again.
for (const cloudSays of ["broken", "none"] as const) {
  test(`a genesis refused with nothing that holds (the cloud saying ${cloudSays === "broken" ? "a broken chain" : "none"}): outside with nobody to ask, and 我的其它设备都不在了 begins theirs anew`, async () => {
    const st = stations();
    const y = device("y");
    await y.runner.run(y.lock.signGrant(SUB, body(), "why"));
    const b = y.lock.pinnedOf(SUB) as Entry[];
    const broken = [{ ...b[0]!, sig: { ...b[0]!.sig!, sig: "00".repeat(64) } }] as Entry[];
    const host = new FakeHost();
    host.appKeys = true;
    host.randomBytes = (u: Uint8Array) => void u.fill(0x6e);
    const sealed = new Map<string, Uint8Array>();
    host.secureSet = (key: string, value: Uint8Array) => Effect.sync(() => void sealed.set(key, value));
    host.secureGet = (key: string) => Effect.succeed(sealed.get(key) ?? null);
    host.secureAsk = () => Effect.void;
    const runner = new Runner(host.time.clock);
    let gets = 0;
    const cloudCall = (_s: string, method: string, _p: string, sent: unknown) =>
      Effect.suspend(() => {
        if (method === "GET") return Effect.succeed({ entries: cloudSays === "none" && gets++ === 0 ? [] : broken });
        const said = sent as { cas?: boolean; replace?: string; entries: Entry[] };
        if (said.cas === true && said.replace !== entryHash(broken[0]!)) {
          st.kept.set("st1", [broken]);
          return Effect.andThen(st.env.read(SUB), Effect.fail(new CoreError("lock_exists", "a lock exists", 409)));
        }
        return Effect.succeed({ entries: said.entries });
      }) as import("effect").Effect.Effect<unknown, CoreErrorT>;
    const n = new PersonalLock({ host, runner, cloud: cloudCall, device: () => Effect.succeed("6e".repeat(32)), label: () => "n", changed: () => {}, stations: st.env });
    try {
      await runner.run(n.refresh(SUB));
      assert.equal(n.standing(SUB), "none");
      const r = await runner.run(Effect.result(n.open(SUB, "why")));
      assert.equal(r._tag === "Failure" ? r.failure.code : "opened", "personal_unheld");
      assert.equal(n.standing(SUB), "outside", "outside: the page offers to ask, then to begin anew");
      assert.deepEqual(n.approvers(SUB), []);
      await runner.run(n.restart(SUB, "why"));
      assert.equal(n.standing(SUB), "member");
      assert.notEqual(n.root(SUB), null);
    } finally {
      runner.shutdown();
      y.runner.shutdown();
    }
  });
}

test("a genesis refused by the cloud's copy while the stations keep chains: the cloud's chain is not what this device goes by", async () => {
  const st = stations();
  const x = device("x");
  await x.runner.run(x.lock.signGrant(SUB, body(), "why"));
  const a = x.lock.pinnedOf(SUB) as Entry[];
  const y = device("y");
  await y.runner.run(y.lock.signGrant(SUB, body(), "why"));
  const b = y.lock.pinnedOf(SUB) as Entry[];
  const host = new FakeHost();
  host.appKeys = true;
  host.randomBytes = (u: Uint8Array) => void u.fill(0x6e);
  const sealed = new Map<string, Uint8Array>();
  host.secureSet = (key: string, value: Uint8Array) => Effect.sync(() => void sealed.set(key, value));
  host.secureGet = (key: string) => Effect.succeed(sealed.get(key) ?? null);
  host.secureAsk = () => Effect.void;
  const runner = new Runner(host.time.clock);
  // (the cloud keeping A: it refuses the genesis; meanwhile the stations came to say A and B)
  const cloudCall = (_s: string, method: string, _p: string, sent: unknown) =>
    Effect.suspend(() => {
      if (method === "GET") return Effect.succeed({ entries: a });
      if ((sent as { cas?: boolean })?.cas === true) {
        st.kept.set("st1", [b, a]);
        return Effect.andThen(st.env.read(SUB), Effect.fail(new CoreError("lock_exists", "a lock exists", 409)));
      }
      return Effect.succeed({});
    }) as import("effect").Effect.Effect<unknown, CoreErrorT>;
  const n = new PersonalLock({ host, runner, cloud: cloudCall, device: () => Effect.succeed("6e".repeat(32)), label: () => "n", changed: () => {}, stations: st.env });
  try {
    await runner.run(n.refresh(SUB));
    assert.equal(n.heardNone(SUB), true);
    const r = await runner.run(Effect.result(n.open(SUB, "why")));
    assert.equal(r._tag, "Failure");
    // (the stations' word, verified, put in place at once: both geneses asked, said unverified, with no read more)
    assert.deepEqual(new Set(n.approvers(SUB).map((d) => d.id)), new Set([x.id, y.id]));
    assert.equal(n.approversUnverified(SUB), true);
    assert.equal(n.root(SUB), null);
  } finally {
    runner.shutdown();
    x.runner.shutdown();
  }
});

test("Round 4 & 5: sticky opaque conflicts, malformed conflicts, legacy guard, 9 honest roots, 33-root linear overflow fail-closed, obsolete override sanitization, and pruneMemberState", async () => {
  const { updateMemberChains, memberAutoGrantAllowed, pruneMemberState, selectMemberChain, parseBoxesMetadata, sanitizeObsoleteMemberOverrides } = await import("../src/views/vault.ts");
  let devSeq = 10;
  const created: ReturnType<typeof uniqueDevice>[] = [];
  const nextDev = () => {
    const d = uniqueDevice(devSeq++);
    created.push(d);
    return d;
  };
  const mkDevChain = async (): Promise<{ d: ReturnType<typeof uniqueDevice>; chain: Entry[]; root: string; keyId: string }> => {
    const d = nextDev();
    await d.runner.run(d.lock.signGrant(SUB, body(), "why"));
    const chain = d.lock.pinnedOf(SUB) as Entry[];
    return { d, chain, root: entryHash(chain[0]!), keyId: d.lock.keyId(SUB)! };
  };
  /// Extends `prev` with a brand-new root whose chain has `prev.d` join and attest `supersedes: [prev.root]`.
  const mkSuperseder = async (prev: { d: ReturnType<typeof uniqueDevice>; root: string; keyId: string }) => {
    const nxt = nextDev();
    await nxt.runner.run(nxt.lock.signGrant(SUB, body(), "why"));
    const nxtWithPrev = await nxt.runner.run(nxt.lock.addDevice(SUB, { key: prev.keyId, id: prev.d.id, label: `p-${devSeq}` }, "add prev"));
    await prev.d.runner.run(prev.d.lock.joined(SUB, nxtWithPrev, new Set([nxt.id])));
    await prev.d.runner.run(prev.d.lock.attestSupersede(SUB, "sup prev"));
    const chain = prev.d.lock.pinnedOf(SUB) as Entry[];
    return { d: nxt, chain, root: entryHash(chain[0]!), keyId: nxt.lock.keyId(SUB)! };
  };
  try {
    // Build a 33-root linear supersession chain `R0 -> R1 -> ... -> R32` where every device has a unique ID & Ed25519 key!
    const linear: { d: ReturnType<typeof uniqueDevice>; chain: Entry[]; root: string; keyId: string }[] = [];
    linear.push(await mkDevChain());
    for (let i = 1; i < 33; i++) {
      linear.push(await mkSuperseder(linear[i - 1]!));
    }
    const uniqueRoots = new Set(linear.map((x) => x.root));
    assert.equal(uniqueRoots.size, 33, "fixture must produce 33 genuinely distinct roots");

    const chainA0 = linear[0]!.chain;
    const chainA = linear[1]!.chain;
    const chainB = linear[2]!.chain;
    const chainC = linear[3]!.chain;
    const rootA0 = linear[0]!.root;
    const rootA = linear[1]!.root;
    const rootB = linear[2]!.root;
    const rootC = linear[3]!.root;

    const mkHeld = () => ({
      vaults: {}, boxes: {}, items: {}, requests: {}, askSeq: 0,
      memberChains: undefined, memberChainsByStation: undefined,
      memberRoots: undefined, memberConflictsByStation: undefined,
      memberOpaqueConflicts: undefined, memberOverflowed: undefined,
      memberConflicts: undefined, memberLegacyStations: undefined,
    }) as unknown as Parameters<typeof updateMemberChains>[0];
    const emptyLock = { entries: [], ok: true, devices: new Map(), signers: new Map(), genesis: "", head: null, seq: -1 } as unknown as Parameters<typeof memberAutoGrantAllowed>[1];

    // 1. Legacy station alone marks memberLegacyStations and blocks memberAutoGrantAllowed.
    const hLeg = mkHeld();
    updateMemberChains(hLeg, "st-old", { [SUB]: chainA }, {}, () => true, { legacy: true });
    assert.equal(entryHash(hLeg.memberChains![SUB]![0]!), rootA);
    assert.equal(memberAutoGrantAllowed(hLeg, emptyLock, "owner", SUB), false, "legacy-only chain must block automatic key wrapping");
    updateMemberChains(hLeg, "st-new", { [SUB]: chainA }, {}, () => true, { legacy: false });
    assert.equal(memberAutoGrantAllowed(hLeg, emptyLock, "owner", SUB), true, "upgraded station attestation unlocks automatic wrapping");

    // 2. Round 5 P1 #1: Malformed `conflicts[SUB]` (non-array value) becomes an opaque conflict; non-object/non-array `conflicts` stays legacy.
    const parsedMalformed = parseBoxesMetadata({ chains: { [SUB]: chainA }, conflicts: { [SUB]: "not-an-array" } }, null);
    assert.equal(parsedMalformed.hasConflictsField, true);
    assert.deepEqual(parsedMalformed.incomingConflicts[SUB], [], "non-array conflicts[sub] must fail closed as opaque conflict");
    const parsedScalar = parseBoxesMetadata({ chains: { [SUB]: chainA }, conflicts: "bad" }, null);
    assert.equal(parsedScalar.hasConflictsField, false, "scalar conflicts field must not claim upgraded attestation");

    // 3. Round 5 P1 #1: Opaque conflict hardening:
    //    3a. 1-candidate opaque conflict (no prior root) CANNOT be cleared by a single chain (even one carrying an unverified supersedes claim).
    const hOpSingle = mkHeld();
    updateMemberChains(hOpSingle, "st1", {}, [SUB], () => true, { legacy: false });
    assert.ok(hOpSingle.memberConflicts?.[SUB]);
    updateMemberChains(hOpSingle, "st1", { [SUB]: chainB }, {}, () => true, { legacy: false });
    assert.ok(hOpSingle.memberConflicts?.[SUB], "1-candidate chain without prior root chain must NOT clear opaque conflict");
    assert.equal(hOpSingle.memberChains?.[SUB], undefined);

    //    3b. Replayed historical edge (`A0 -> A` already verified before opaque conflict) CANNOT clear opaque conflict!
    const hOpReplay = mkHeld();
    updateMemberChains(hOpReplay, "st1", { [SUB]: chainA0 }, {}, () => true, { legacy: false });
    updateMemberChains(hOpReplay, "st1", { [SUB]: chainA }, {}, () => true, { legacy: false, superseded: { [SUB]: [chainA0] } });
    assert.equal(entryHash(hOpReplay.memberChains![SUB]![0]!), rootA);
    // Now opaque conflict arrives (baseline records roots={rootA}, edges={rootA->rootA0} plus replayed A0).
    updateMemberChains(hOpReplay, "st1", {}, [SUB], () => true, { legacy: false });
    assert.ok(hOpReplay.memberConflicts?.[SUB]);
    // Compromised station drops conflict and replays `chainA` + historical `superseded: [chainA0]` -> MUST stay conflicted!
    updateMemberChains(hOpReplay, "st1", { [SUB]: chainA }, {}, () => true, { legacy: false, superseded: { [SUB]: [chainA0] } });
    assert.ok(hOpReplay.memberConflicts?.[SUB], "replayed historical A0->A edge must NOT clear opaque conflict");
    assert.equal(hOpReplay.memberChains?.[SUB], undefined);

    //    3c. Resolution solely between two ALREADY-KNOWN baseline roots (`known1` and `known2` both known before opaque conflict,
    //        which could hide an unseen 3rd rival `Y`) MUST NOT clear opaque conflict!
    const known1 = await mkDevChain();
    const known2 = await mkDevChain();
    const hOpKnown = mkHeld();
    updateMemberChains(hOpKnown, "st1", { [SUB]: known1.chain }, {}, () => true, { legacy: false });
    updateMemberChains(hOpKnown, "st2", { [SUB]: known2.chain }, {}, () => true, { legacy: false });
    // Now opaque conflict arrives while client already knows {known1.root, known2.root}.
    updateMemberChains(hOpKnown, "st1", {}, [SUB], () => true, { legacy: false });
    assert.ok(hOpKnown.memberConflicts?.[SUB]);
    // Build an active-signer supersession edge between already-known `known1` and `known2` — BOTH roots were already in baseline.roots!
    const k1WithK2 = await known1.d.runner.run(known1.d.lock.addDevice(SUB, { key: known2.keyId, id: known2.d.id, label: "k2" }, "add k2"));
    await known2.d.runner.run(known2.d.lock.joined(SUB, k1WithK2, new Set([known1.d.id])));
    await known2.d.runner.run(known2.d.lock.attestSupersede(SUB, "sup k2"));
    const chainK1SupK2 = known2.d.lock.pinnedOf(SUB) as Entry[];
    assert.equal(entryHash(chainK1SupK2[0]!), known1.root);
    updateMemberChains(hOpKnown, "st1", { [SUB]: chainK1SupK2 }, {}, () => true, { legacy: false });
    updateMemberChains(hOpKnown, "st2", { [SUB]: chainK1SupK2 }, {}, () => true, { legacy: false });
    assert.ok(hOpKnown.memberConflicts?.[SUB], "resolving only already-known baseline roots must NOT clear opaque conflict that may hide an unseen 3rd rival");

    //    3d. Round 6 P1 #1: Opaque conflict stays STRICTLY fail-closed even if an unrelated `chainA -> chainB` rotation
    //        arrives after the station stops reporting the opaque conflict (an unseen rival Y may still exist).
    const hOpStay = mkHeld();
    updateMemberChains(hOpStay, "st1", { [SUB]: chainA }, {}, () => true, { legacy: false });
    updateMemberChains(hOpStay, "st1", {}, [SUB], () => true, { legacy: false });
    assert.ok(hOpStay.memberConflicts?.[SUB]);
    assert.equal(hOpStay.memberOpaqueConflicts?.[SUB], true);
    updateMemberChains(hOpStay, "st1", { [SUB]: chainB }, {}, () => true, { legacy: false, superseded: { [SUB]: [chainA] } });
    assert.ok(hOpStay.memberConflicts?.[SUB], "unrelated A->B rotation must NEVER auto-clear a sticky opaque conflict");
    assert.equal(hOpStay.memberOpaqueConflicts?.[SUB], true);
    assert.equal(hOpStay.memberChains?.[SUB], undefined);

    //    3e. Round 6 P1 #3: Station reporting `incomplete: [SUB]` OR a truncated `conflicts[SUB]` prefix whose visible
    //        chains happen to have a linear winner (`[chainA, chainB]` where B supersedes A) MUST fail closed unconditionally!
    const hInc = mkHeld();
    const parsedInc = parseBoxesMetadata({ chains: {}, conflicts: {}, incomplete: [SUB] }, null);
    assert.deepEqual(parsedInc.incomingIncomplete, [SUB]);
    assert.equal(parsedInc.malformedIncomplete, false);
    updateMemberChains(hInc, "st1", { [SUB]: chainB }, {}, () => true, {
      legacy: false,
      superseded: { [SUB]: [chainA] },
      incomplete: parsedInc.incomingIncomplete,
    });
    assert.ok(hInc.memberConflicts?.[SUB], "explicit incomplete marker must fail closed even when chains[SUB] is present");
    assert.equal(hInc.memberOpaqueConflicts?.[SUB], true);
    assert.equal(hInc.memberChains?.[SUB], undefined);

    const hPrefixWinner = mkHeld();
    updateMemberChains(hPrefixWinner, "st1", {}, { [SUB]: [chainA, chainB] }, () => true, { legacy: false });
    assert.ok(hPrefixWinner.memberConflicts?.[SUB], "truncated conflict prefix with internal winner must NEVER be locally solved");
    assert.equal(hPrefixWinner.memberOpaqueConflicts?.[SUB], true, "conflict with <2 unsuperseded visible roots marks sticky opaque conflict");
    assert.equal(hPrefixWinner.memberChains?.[SUB], undefined);

    //    3f. Transparent non-opaque conflict (`conflicts: { [SUB]: [known1, known2] }` with 2 genuinely unsuperseded roots)
    //        clears ONLY when zero stations report conflict/incomplete AND an upgraded station delivers explicit resolution.
    const hTransConflict = mkHeld();
    updateMemberChains(hTransConflict, "st1", {}, { [SUB]: [known1.chain, known2.chain] }, () => true, { legacy: false });
    assert.ok(hTransConflict.memberConflicts?.[SUB]);
    assert.equal(hTransConflict.memberOpaqueConflicts, undefined, "transparent 2-root conflict is not opaque");
    updateMemberChains(hTransConflict, "st1", { [SUB]: chainK1SupK2 }, {}, () => true, {
      legacy: false,
      superseded: { [SUB]: [known2.chain] },
    });
    assert.equal(hTransConflict.memberConflicts, undefined, "upgraded station explicit resolution clears transparent conflict");
    assert.equal(entryHash(hTransConflict.memberChains![SUB]![0]!), known1.root);

    // 4. Transitive witness chain `A -> B -> C` via upgraded station's `superseded` (even with lagging st2 still on A).
    const hTrans = mkHeld();
    updateMemberChains(hTrans, "st1", { [SUB]: chainA }, {}, () => true, { legacy: false });
    updateMemberChains(hTrans, "st2", { [SUB]: chainA }, {}, () => true, { legacy: false });
    updateMemberChains(hTrans, "st1", { [SUB]: chainC }, {}, () => true, {
      legacy: false,
      superseded: { [SUB]: [chainA, chainB] },
    });
    assert.equal(hTrans.memberConflicts?.[SUB], undefined, "upgraded station explicit witnesses resolve transitive A -> B -> C");
    assert.equal(entryHash(hTrans.memberChains![SUB]![0]!), rootC);

    // 5. 9 honest successive roots (`R0 -> R1 -> ... -> R8`) via upgraded station explicit `superseded` converge cleanly!
    const hHonest9 = mkHeld();
    updateMemberChains(hHonest9, "st1", { [SUB]: linear[0]!.chain }, {}, () => true, { legacy: false });
    for (let i = 1; i < 9; i++) {
      updateMemberChains(hHonest9, "st1", { [SUB]: linear[i]!.chain }, {}, () => true, {
        legacy: false,
        superseded: { [SUB]: [linear[i - 1]!.chain] },
      });
    }
    assert.equal(hHonest9.memberOpaqueConflicts, undefined, "9 honest successive roots must not trip opaque conflict");
    assert.equal(hHonest9.memberConflicts, undefined, "9 honest successive roots must converge conflict-free");
    assert.deepEqual(hHonest9.memberPinnedRoots![SUB], [linear[8]!.root], "resolved pinned roots stay bounded to the active root");
    assert.equal(entryHash(hHonest9.memberChains![SUB]![0]!), linear[8]!.root);

    // 6. 33 distinct unsuperseded roots across stations exceed the 32-root cap and fail closed as opaque conflict;
    //    AND `selectMemberChain` on a 33-root LINEAR supersession chain returns `null` (never truncates to R31),
    //    while 32 linear roots returns `R31`.
    const hCap = mkHeld();
    const independent33: Entry[][] = [];
    for (let i = 0; i < 33; i++) {
      independent33.push((await mkDevChain()).chain);
    }
    for (let i = 0; i < 32; i++) {
      updateMemberChains(hCap, `st${i}`, { [SUB]: independent33[i]! }, {}, () => true, { legacy: false });
    }
    assert.equal(hCap.memberPinnedRoots![SUB]!.length, 32);
    assert.equal(hCap.memberOpaqueConflicts, undefined);
    const root33 = entryHash(independent33[32]![0]!);
    updateMemberChains(hCap, "st32", { [SUB]: independent33[32]! }, {}, () => true, { legacy: false });
    assert.equal(hCap.memberPinnedRoots![SUB]!.length, 32, "cap must not evict existing pinned roots");
    assert.equal(hCap.memberPinnedRoots![SUB]!.includes(root33), false);
    assert.equal(hCap.memberOpaqueConflicts?.[SUB], true, "33rd distinct root must set sticky fail-closed opaque conflict");
    assert.equal(hCap.memberChains?.[SUB], undefined, "overflowed member must never select a singleton");
    assert.ok(hCap.memberConflicts?.[SUB], "overflowed member stays in memberConflicts");

    // 32-root linear chain succeeds (`R31`), 33-root linear chain fails closed (`null`)!
    const linear32 = linear.slice(0, 32).map((x) => x.chain);
    const linear33 = linear.map((x) => x.chain);
    const sel32 = selectMemberChain(linear32, SUB);
    assert.ok(sel32 !== null && entryHash(sel32[0]!) === linear[31]!.root, "32-root linear supersession chain must select R31");
    assert.equal(selectMemberChain(linear33, SUB), null, "33-root linear supersession chain must fail closed (never truncate to R31)");

    // Legacy persisted `memberOverflowed` from an earlier build migrates to sticky `memberOpaqueConflicts` and stays fail-closed!
    const hOverMigrated = {
      ...mkHeld(),
      memberChains: { [SUB]: chainA },
      memberOverflowed: { [SUB]: true },
    } as unknown as Parameters<typeof updateMemberChains>[0];
    updateMemberChains(hOverMigrated, "st1", { [SUB]: chainB }, {}, () => true, {
      legacy: false,
      superseded: { [SUB]: [chainA] },
    });
    assert.equal(hOverMigrated.memberOpaqueConflicts?.[SUB], true, "migrated memberOverflowed must remain sticky fail-closed");
    assert.ok(hOverMigrated.memberConflicts?.[SUB]);
    assert.equal(hOverMigrated.memberChains?.[SUB], undefined);

    // 7. Round 5 P2 #3: Obsolete `memberAcceptedRoots` / `memberRejectedRoots` from earlier review builds are stripped on load and fail closed!
    const legacyRecord = {
      ...mkHeld(),
      memberChains: { [SUB]: chainA },
      memberChainsByStation: { st1: { [SUB]: chainA } },
      memberRoots: { [SUB]: { [rootA]: chainA } },
      memberAcceptedRoots: { [SUB]: rootA },
      memberRejectedRoots: { [SUB]: [rootB] },
    } as unknown as Parameters<typeof sanitizeObsoleteMemberOverrides>[0];
    const sanitized = sanitizeObsoleteMemberOverrides(legacyRecord);
    assert.equal("memberAcceptedRoots" in sanitized, false, "obsolete memberAcceptedRoots must be stripped");
    assert.equal("memberRejectedRoots" in sanitized, false, "obsolete memberRejectedRoots must be stripped");
    assert.equal(sanitized.memberChains?.[SUB], undefined, "affected member chain must be evicted until verified supersession");
    assert.equal(sanitized.memberOpaqueConflicts?.[SUB], true, "affected member must fail closed as opaque conflict");
    assert.ok(sanitized.memberConflicts?.[SUB], "affected member must surface in memberConflicts");

    // 8. Round 7 P1 #6: pruneMemberState drops active station/chain state for removed members while PRESERVING
    //    `memberPinnedRoots`, `memberVerifiedRoots`, and `memberOpaqueConflicts` so a removed-and-re-added member
    //    cannot bypass a prior opaque conflict or pinned-root history!
    pruneMemberState(hCap, () => false);
    assert.deepEqual(hCap.memberChains, {});
    assert.deepEqual(hCap.memberChainsByStation, {});
    assert.equal(hCap.memberSupersededByStation, undefined);
    assert.ok(hCap.memberPinnedRoots?.[SUB]?.length, "memberPinnedRoots must survive roster pruning");
    assert.deepEqual(hCap.memberConflictsByStation, {});
    assert.equal(hCap.memberOpaqueConflicts?.[SUB], true, "memberOpaqueConflicts must survive roster pruning");
    assert.equal(hCap.memberConflicts, undefined);
  } finally {
    for (const d of created) d.runner.shutdown();
  }
});

test("Round 7 unit: P1 #2 lagging witness vetoed by local history, P1 #3 removed station excluded, P1 #6 opaque conflict recovery", async () => {
  const { updateMemberChains, memberAutoGrantAllowed, convergedMemberCandidate, confirmMemberLockState, pruneMemberState } = await import("../src/views/vault.ts");
  let devSeq = 90;
  const created: ReturnType<typeof uniqueDevice>[] = [];
  const nextDev = () => {
    const d = uniqueDevice(devSeq++);
    created.push(d);
    return d;
  };
  const mkHeld = () => ({ at: 0, vaults: {}, later: {}, items: {}, boxes: {}, on: {}, requests: {}, asked: {}, refused: {}, memberRoles: {}, memberChains: {} } as unknown as Parameters<typeof updateMemberChains>[0]);
  const nonSafeLock = { genesis: "" } as unknown as Parameters<typeof memberAutoGrantAllowed>[1];
  try {
    // 1. P1 #2: Lagging witness vetoed by locally verified chain history.
    //    `a2Owner` starts root A2, adds `eveFresh` (seq 1), then removes `eveFresh` (seq 2).
    //    `eveFresh` was pinned to seq 1 of A2, joins B2, and attests `supersedes: [rootA2]`.
    const eveFresh = nextDev();
    await eveFresh.runner.run(eveFresh.lock.signGrant(SUB, body(), "eveFresh"));
    const eveFreshKey = eveFresh.lock.keyId(SUB)!;
    const a2Owner = nextDev();
    await a2Owner.runner.run(a2Owner.lock.signGrant(SUB, body(), "start A2"));
    const a2WithEve = await a2Owner.runner.run(a2Owner.lock.addDevice(SUB, { key: eveFreshKey, id: eveFresh.id, label: "ef" }, "add ef"));
    const rootA2 = entryHash(a2WithEve[0]!);
    await eveFresh.runner.run(eveFresh.lock.joined(SUB, a2WithEve, new Set([a2Owner.id])));
    await a2Owner.runner.run(a2Owner.lock.removeDevice(SUB, eveFreshKey, "revoke ef"));
    const a2Revoked = a2Owner.lock.pinnedOf(SUB) as Entry[];
    assert.equal(a2Revoked.length, 3);
    // Now eveFresh joins B2 and attests `supersedes: [rootA2]`!
    const b2Owner = nextDev();
    await b2Owner.runner.run(b2Owner.lock.signGrant(SUB, body(), "start B2"));
    const b2WithEve = await b2Owner.runner.run(b2Owner.lock.addDevice(SUB, { key: eveFreshKey, id: eveFresh.id, label: "ef" }, "add ef to B2"));
    await eveFresh.runner.run(eveFresh.lock.joined(SUB, b2WithEve, new Set([b2Owner.id])));
    await eveFresh.runner.run(eveFresh.lock.attestSupersede(SUB, "eve bogus supersede"));
    const b2Chain = eveFresh.lock.pinnedOf(SUB) as Entry[];
    assert.ok(b2Chain.length >= 3);

    // Client first verifies the full 3-entry `a2Revoked` (recording `eveFresh` revocation in `memberVerifiedRoots`):
    const hLag = mkHeld();
    updateMemberChains(hLag, "st1", { [SUB]: a2Revoked }, {}, () => true);
    assert.equal(entryHash(hLag.memberChains![SUB]![0]!), rootA2);

    // Malicious station serves `b2Chain` with a LAGGING 2-entry witness `a2WithEve` (before `eveFresh` was revoked!):
    updateMemberChains(hLag, "st1", { [SUB]: b2Chain }, {}, () => true, {
      superseded: { [SUB]: [a2WithEve] },
    });
    assert.ok(hLag.memberConflicts?.[SUB], "local verified revocation MUST veto lagging witness supersession!");
    assert.equal(hLag.memberChains?.[SUB], undefined, "forged supersession via revoked device MUST fail closed");

    // Positive check: honest `a2Owner` (still active at seq 2 of `a2Revoked`) joins `c2Owner` and attests supersession;
    // even if station sends the lagging 2-entry `a2WithEve`, merging `a2Revoked` still validates `a2Owner`'s edge!
    const c2Owner = nextDev();
    await c2Owner.runner.run(c2Owner.lock.signGrant(SUB, body(), "start C2"));
    const a2OwnerKey = a2Owner.lock.keyId(SUB)!;
    const c2WithA2 = await c2Owner.runner.run(c2Owner.lock.addDevice(SUB, { key: a2OwnerKey, id: a2Owner.id, label: "a2" }, "add a2 to C2"));
    await a2Owner.runner.run(a2Owner.lock.joined(SUB, c2WithA2, new Set([c2Owner.id])));
    await a2Owner.runner.run(a2Owner.lock.attestSupersede(SUB, "honest supersede"));
    const c2Chain = a2Owner.lock.pinnedOf(SUB) as Entry[];
    const rootC2 = entryHash(c2Chain[0]!);
    const hHonest = mkHeld();
    updateMemberChains(hHonest, "st1", { [SUB]: a2Revoked }, {}, () => true);
    updateMemberChains(hHonest, "st1", { [SUB]: c2Chain }, {}, () => true, {
      superseded: { [SUB]: [a2WithEve] },
    });
    assert.equal(hHonest.memberConflicts?.[SUB], undefined, "honest still-active signer supersedes even with lagging witness");
    assert.equal(entryHash(hHonest.memberChains![SUB]![0]!), rootC2);

    // 2. P1 #3: Removed station does NOT count as upgraded authorization and its conflict does NOT linger.
    const hRem = mkHeld();
    updateMemberChains(hRem, "stUpgraded", { [SUB]: a2Revoked }, {}, () => true);
    updateMemberChains(hRem, "stLegacy", { [SUB]: a2Revoked }, {}, () => true, { legacy: true });
    assert.equal(memberAutoGrantAllowed(hRem, nonSafeLock, "owner", SUB, new Set(["stUpgraded", "stLegacy"])), true);
    // Remove `stUpgraded` from active workspace stations -> only `stLegacy` remains -> MUST NOT be upgraded-authorized!
    assert.equal(memberAutoGrantAllowed(hRem, nonSafeLock, "owner", SUB, new Set(["stLegacy"])), false);
    updateMemberChains(hRem, "stLegacy", { [SUB]: a2Revoked }, {}, () => true, { legacy: true, activeStations: new Set(["stLegacy"]) });
    assert.equal(memberAutoGrantAllowed(hRem, nonSafeLock, "owner", SUB, new Set(["stLegacy"])), false);
    assert.equal(hRem.memberChainsByStation?.[SUB]?.stUpgraded, undefined, "removed station entry must be scrubbed");

    // Removed station's lingering conflict clears once only an active upgraded station with clean chain remains:
    const hRemSingle = mkHeld();
    updateMemberChains(hRemSingle, "stAlive", { [SUB]: a2Revoked }, {}, () => true);
    hRemSingle.memberConflictsByStation = { [SUB]: { stGone: true } };
    updateMemberChains(hRemSingle, "stAlive", { [SUB]: a2Revoked }, {}, () => true, { activeStations: new Set(["stAlive"]) });
    assert.equal(hRemSingle.memberConflictsByStation?.[SUB]?.stGone, undefined, "removed station conflict must be scrubbed");
    assert.equal(hRemSingle.memberConflicts?.[SUB], undefined, "lingering conflict from removed station must clear");
    assert.equal(entryHash(hRemSingle.memberChains![SUB]![0]!), rootA2);

    // 3. P1 #6: Opaque conflict recovery via explicit out-of-band lock-code confirmation + roster-prune persistence.
    const hOp = mkHeld();
    updateMemberChains(hOp, "st1", { [SUB]: a2Revoked }, {}, () => true, { incomplete: [SUB] });
    assert.equal(hOp.memberOpaqueConflicts?.[SUB], true);
    assert.ok(hOp.memberConflicts?.[SUB]);
    // While `incomplete` is still active, no converged candidate is offered and confirm rejects:
    assert.equal(convergedMemberCandidate(hOp, SUB), null);
    const badBefore = confirmMemberLockState(hOp, SUB, rootA2, "00".repeat(32), () => true);
    assert.ok(badBefore !== null);

    // Station clears `incomplete` and converges on `c2Chain`:
    updateMemberChains(hOp, "st1", { [SUB]: c2Chain }, {}, () => true, { incomplete: [] });
    assert.equal(hOp.memberOpaqueConflicts?.[SUB], true, "still blocked until explicit out-of-band confirmation");
    assert.equal(hOp.memberChains?.[SUB], undefined);
    const cand = convergedMemberCandidate(hOp, SUB);
    assert.ok(cand !== null, "converged candidate must be offered for out-of-band confirmation");
    assert.equal(cand.genesis, rootC2);
    assert.equal(cand.lockCode.length, 19); // XXXX-XXXX-XXXX-XXXX

    // Wrong digest / wrong genesis MUST fail closed:
    assert.ok(confirmMemberLockState(hOp, SUB, rootA2, cand.lockCodeDigest, () => true) !== null);
    assert.ok(confirmMemberLockState(hOp, SUB, rootC2, "ff".repeat(32), () => true) !== null);

    // Roster prune while opaque-conflicted MUST preserve `memberOpaqueConflicts` so re-adding still requires confirmation:
    pruneMemberState(hOp, () => false);
    assert.equal(hOp.memberOpaqueConflicts?.[SUB], true);
    updateMemberChains(hOp, "st1", { [SUB]: c2Chain }, {}, () => true, { incomplete: [] });
    assert.equal(hOp.memberOpaqueConflicts?.[SUB], true, "opaque conflict survives remove + re-add");
    assert.equal(hOp.memberChains?.[SUB], undefined);

    // Correct explicit confirmation clears opaque conflict, re-pins to [rootC2], and restores `memberChains[SUB]`:
    const okErr = confirmMemberLockState(hOp, SUB, rootC2, cand.lockCodeDigest, () => true);
    assert.equal(okErr, null);
    assert.equal(hOp.memberOpaqueConflicts?.[SUB], undefined);
    assert.equal(hOp.memberConflicts?.[SUB], undefined);
    assert.deepEqual(hOp.memberPinnedRoots?.[SUB], [rootC2]);
    assert.equal(entryHash(hOp.memberChains![SUB]![0]!), rootC2);
  } finally {
    for (const d of created) d.runner.shutdown();
  }
});

test("Round 4 P1 #4: activeKey reuses TOFU-admitted key, joined persists supersedeDue BEFORE pinning, and failed durable write leaves supersedeDue intact for retry", async () => {
  const st = stations();
  const x = device("x", st);
  const y = device("y", st);
  try {
    // x starts lock A; y starts lock B and adds x's key.
    await x.runner.run(x.lock.signGrant(SUB, body(), "why"));
    const chainA = x.lock.pinnedOf(SUB) as Entry[];
    const rootA = entryHash(chainA[0]!);
    const xKeyId = x.lock.keyId(SUB)!;
    assert.equal(x.lock.activeKey(SUB), xKeyId, "activeKey exposes the member's active key");

    await y.runner.run(y.lock.signGrant(SUB, body(), "why"));
    const chainB = await y.runner.run(y.lock.addDevice(SUB, { key: xKeyId, id: x.id, label: "x" }, "add x"));
    const rootB = entryHash(chainB[0]!);
    st.kept.set("st1", [chainA, chainB]);

    // 1. Inject a one-shot durable storage failure on `supersedeDue` write during `joined()` -> in-memory
    //    `supersedeUnsaid` must NOT be mutated and retry must persist cleanly before pinning!
    const writeOrder: string[] = [];
    const origSet = x.host.storageSet.bind(x.host);
    let failFirstDueWrite = true;
    x.host.storageSet = (k: string, v: Uint8Array) => {
      if (k.startsWith("personal-lock-supersede-due-")) {
        if (failFirstDueWrite) {
          failFirstDueWrite = false;
          return Effect.fail(new Error("disk full"));
        }
        writeOrder.push("supersedeDue");
      } else if (k.startsWith("personal-lock-") && !k.includes("left") && !k.includes("seen")) {
        writeOrder.push("pinned");
      }
      return origSet(k, v);
    };
    await assert.rejects(() => x.runner.run(x.lock.joined(SUB, chainB, new Set([y.id]))));
    assert.deepEqual(x.lock.supersedeUnsaid(SUB), [], "failed supersedeDue write must not mutate in-memory state");
    assert.equal(x.lock.root(SUB), rootA, "failed supersedeDue write must abort before pinning new genesis");

    // 2. Retry succeeds and persists supersedeDue strictly BEFORE pinning chainB!
    await x.runner.run(x.lock.joined(SUB, chainB, new Set([y.id])));
    const dueIdx = writeOrder.indexOf("supersedeDue");
    const pinIdx = writeOrder.indexOf("pinned");
    assert.ok(dueIdx !== -1 && pinIdx !== -1 && dueIdx < pinIdx, `expected supersedeDue before pinned, got order: ${JSON.stringify(writeOrder)}`);
    assert.equal(x.lock.root(SUB), rootB);
    assert.deepEqual(x.lock.supersedeUnsaid(SUB), [rootA]);
  } finally {
    x.runner.shutdown();
    y.runner.shutdown();
  }
});
