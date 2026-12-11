// A new device that typed the code a device on its person's own lock showed, that device signing it on long after the
// try ended (2026-12-08: the approver's system prompt answered 216 s after the code checked, the new device gone at
// 100 s and `outside` for good): the root that device said on the proved connection is kept (src/personal-lock.ts
// `noteJoinRoot`), and the lock is taken as it is told, from the cloud or the stations, across a restart, by the same
// rule `recoverJoined` takes it within the try. Nothing else a chain says (its size, who brought it, a device id on it)
// ever pins one.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { test } from "node:test";
import { Effect } from "effect";
import { CoreError, HostError } from "../src/error.ts";
import { type Entry, entryHash, signedBytes } from "../src/lock.ts";
import { PersonalLock } from "../src/personal-lock.ts";
import { Runner } from "../src/runtime.ts";
import { FakeHost } from "../src/testing.ts";
import { hex, utf8 } from "../src/util.ts";
import { PERSON_RECOVERY_GENESIS_TAG, personRecoveryGenesisDigest } from "../../../shared/lock.ts";
import "../src/i18n.ts";

const SUB = "s1";
const KEPT = `personal-join-roots-${hex(utf8(SUB))}`;
const body = { station: "ws/st", request: "p1", session: "sess", chat: "chat", scope: "hour" as const, exp: 2_000_000_000 };

/// A cloud that keeps one chain, as cloud/src/personal-lock.ts does.
function cloud() {
  const kept = { entries: [] as Entry[] };
  return {
    kept,
    head: () => {
      const e = kept.entries;
      return { seq: e.length - 1, hash: entryHash(e[e.length - 1]!), genesis: entryHash(e[0]!) };
    },
    call: (_sub: string, method: string, _path: string, body: unknown) =>
      Effect.sync(() => {
        if (method === "GET") return { entries: JSON.parse(JSON.stringify(kept.entries)) as Entry[] };
        const adding = (body as { entries: Entry[] }).entries;
        kept.entries = adding[0]!.seq === 0 ? adding : [...kept.entries.slice(0, adding[0]!.seq), ...adding];
        return { entries: kept.entries };
      }) as Effect.Effect<unknown, CoreError>,
  };
}

/// The person's stations: one, keeping what `kept` says, answering every read.
function stations() {
  const kept: Entry[][] = [];
  let said = new Map<string, Entry[][]>();
  return {
    kept,
    env: {
      read: (_sub: string) =>
        Effect.sync(() => {
          const now = kept.map((c) => JSON.parse(JSON.stringify(c)) as Entry[]);
          said = new Map([["st1", now]]);
          return now;
        }),
      answered: () => true,
      words: () => ({ required: ["st1"], said: said as ReadonlyMap<string, readonly Entry[][]>, listed: ["st1"] }),
      bring: (_sub: string, _chain: Entry[]) => Effect.succeed(1),
    },
  };
}

/// A device: what it keeps is its host's (`host`, given again for a restart), its cloud `c`, its stations `at`.
function device(name: string, opts: { host?: FakeHost; c?: ReturnType<typeof cloud>; at?: ReturnType<typeof stations> } = {}) {
  const id = name.charCodeAt(0).toString(16).repeat(32);
  const fresh = opts.host === undefined;
  const host = opts.host ?? new FakeHost();
  if (fresh) {
    host.appKeys = true;
    host.randomBytes = (b: Uint8Array) => void b.fill(name.charCodeAt(0));
    const sealed = new Map<string, Uint8Array>();
    host.secureSet = (key: string, value: Uint8Array) => Effect.sync(() => void sealed.set(key, value));
    host.secureGet = (key: string) => Effect.succeed(sealed.get(key) ?? null);
    host.secureAsk = () => Effect.void;
  }
  const runner = new Runner(host.time.clock);
  const c = opts.c ?? cloud();
  const lock = new PersonalLock({ host, runner, cloud: c.call, device: () => Effect.succeed(id), label: () => name, changed: () => {}, ...(opts.at ? { stations: opts.at.env } : {}) });
  return { host, runner, lock, id, cloud: c };
}

const keptOf = async (d: ReturnType<typeof device>) => d.runner.run(Effect.orElseSucceed(d.host.storageGet(KEPT), () => null));

/// The case: x is on the person's lock A; n is new, its key made, nothing pinned. x's code typed on n, x said A's root on
/// the proved connection (n kept it), and n's try ended before x's person got through their prompt.
async function begun(opts: { at?: ReturnType<typeof stations> } = {}) {
  const x = device("x");
  await x.runner.run(x.lock.signGrant(SUB, body, "why"));
  const a = x.lock.pinnedOf(SUB) as Entry[];
  const n = device("n", opts);
  const nKey = await n.runner.run(n.lock.makeKey());
  await n.runner.run(n.lock.refresh(SUB));
  assert.equal(n.lock.root(SUB), null);
  await n.runner.run(n.lock.noteJoinRoot(SUB, entryHash(a[0]!), x.id));
  return { x, n, nKey, a, rootA: entryHash(a[0]!), done: () => [x, n].forEach((d) => d.runner.shutdown()) };
}

test("signed on 216 s after the code checked, the try long over: taken as the cloud tells it, the root kept let go", async () => {
  const w = await begun();
  try {
    assert.notEqual(await keptOf(w.n), null, "the root said is kept before the confirmation goes");
    await w.n.host.time.pass(216_500);
    const a2 = await w.x.runner.run(w.x.lock.addDevice(SUB, { key: w.nKey, id: w.n.id, label: "n" }, "why"));
    w.n.cloud.kept.entries = a2;
    w.n.lock.cloudNotified(SUB, w.n.cloud.head());
    await w.n.host.time.pass(200);
    assert.equal(w.n.lock.root(SUB), w.rootA);
    assert.equal(w.n.lock.standing(SUB), "member");
    assert.equal(w.n.lock.pinnedOf(SUB).length, a2.length, "the chain the approver signed, one entry more, nothing else");
    assert.equal(await keptOf(w.n), null, "once pinned, the root said is let go");
  } finally {
    w.done();
  }
});

test("the app killed meanwhile: started again, the first read of the cloud takes the lock by the root kept", async () => {
  const w = await begun();
  try {
    const a2 = await w.x.runner.run(w.x.lock.addDevice(SUB, { key: w.nKey, id: w.n.id, label: "n" }, "why"));
    w.n.cloud.kept.entries = a2;
    w.n.runner.shutdown();
    const again = device("n", { host: w.n.host, c: w.n.cloud });
    try {
      await again.runner.run(again.lock.refresh(SUB));
      assert.equal(again.lock.root(SUB), w.rootA);
      assert.equal(again.lock.standing(SUB), "member");
    } finally {
      again.runner.shutdown();
    }
  } finally {
    w.done();
  }
});

test("told by the person's stations: the lock taken as they bring it, no workspace vouching for this device", async () => {
  const st = stations();
  const w = await begun({ at: st });
  try {
    const a2 = await w.x.runner.run(w.x.lock.addDevice(SUB, { key: w.nKey, id: w.n.id, label: "n" }, "why"));
    st.kept.push(a2);
    await w.n.runner.run(w.n.lock.refresh(SUB));
    assert.equal(w.n.lock.root(SUB), w.rootA);
    assert.equal(w.n.lock.standing(SUB), "member");
  } finally {
    w.done();
  }
});

test("a chain of another root naming this device, or of the root said without it, is never taken; the root said waits on", async () => {
  const w = await begun();
  try {
    // (anyone can sign a genesis and put a device's key on it: its key is no secret)
    const f = device("f");
    await f.runner.run(f.lock.signGrant(SUB, body, "why"));
    const forged = await f.runner.run(f.lock.addDevice(SUB, { key: w.nKey, id: w.n.id, label: "n" }, "why"));
    w.n.cloud.kept.entries = forged;
    w.n.lock.cloudNotified(SUB, w.n.cloud.head());
    await w.n.host.time.pass(200);
    assert.equal(w.n.lock.root(SUB), null, "another root: not taken");
    // (the root said, this device's key on it under another device's id)
    const other = await w.x.runner.run(w.x.lock.addDevice(SUB, { key: w.nKey, id: "ee".repeat(32), label: "e" }, "why"));
    w.n.cloud.kept.entries = other;
    w.n.lock.cloudNotified(SUB, w.n.cloud.head());
    await w.n.host.time.pass(200);
    assert.equal(w.n.lock.root(SUB), null, "under another id: not taken");
    assert.notEqual(await keptOf(w.n), null, "still waited for");
    f.runner.shutdown();
  } finally {
    w.done();
  }
});

test("past JOIN_ROOT_SECS, or after the person let the lock go (forget), the chain that comes is not taken", async () => {
  for (const how of ["late", "forget"] as const) {
    const w = await begun();
    try {
      if (how === "late") await w.n.host.time.pass(7 * 86400_000 + 1000);
      else await w.n.runner.run(w.n.lock.forget(SUB, "why"));
      if (how === "forget") assert.equal(await keptOf(w.n), null, "forget lets the root said go");
      const a2 = await w.x.runner.run(w.x.lock.addDevice(SUB, { key: w.nKey, id: w.n.id, label: "n" }, "why"));
      w.n.cloud.kept.entries = a2;
      w.n.lock.cloudNotified(SUB, w.n.cloud.head());
      await w.n.host.time.pass(200);
      assert.equal(w.n.lock.root(SUB), null, how);
      assert.notEqual(w.n.lock.standing(SUB), "member", how);
    } finally {
      w.done();
    }
  }
});

test("the root said retired by its recovery key: neither the retired chain, a copy from before it, nor its successor is taken", async () => {
  const mkEd = () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const h = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
    return {
      hex: h,
      key: `ed25519:${h}`,
      sign: (e: Omit<Entry, "sig">): Entry => ({ ...e, sig: { key: `ed25519:${h}`, alg: "Ed25519", sig: nodeSign(null, Buffer.from(signedBytes(entryHash(e as Entry))), privateKey).toString("hex") } }) as Entry,
      signTagged: (tag: string, digest: string) => nodeSign(null, Buffer.concat([Buffer.from(`${tag}\0`), Buffer.from(digest, "hex")]), privateKey).toString("hex"),
    };
  };
  const d1 = mkEd();
  const rec = mkEd();
  const n = device("n");
  try {
    const nKey = await n.runner.run(n.lock.makeKey());
    await n.runner.run(n.lock.refresh(SUB));
    const g = d1.sign({
      v: 1, ws: `person:${SUB}`, seq: 0, prev: null, at: 3000, kind: "genesis",
      body: { sub: SUB, device: { key: d1.key, id: d1.hex, label: "d1", sign_key: d1.key }, recovery_pub: { pub: rec.key, sig: rec.signTagged(PERSON_RECOVERY_GENESIS_TAG, personRecoveryGenesisDigest(SUB, d1.key, rec.key)) } },
    });
    const add = d1.sign({ v: 1, ws: `person:${SUB}`, seq: 1, prev: entryHash(g), at: 3001, kind: "device", body: { key: nKey, id: n.id, label: "n", sign_key: nKey } });
    const ret = rec.sign({ v: 1, ws: `person:${SUB}`, seq: 2, prev: entryHash(add), at: 3002, kind: "chain.retire", body: { by: "recovery", successor: "ab".repeat(32) } });
    await n.runner.run(n.lock.noteJoinRoot(SUB, entryHash(g), d1.hex));
    n.cloud.kept.entries = [g, add, ret];
    n.lock.cloudNotified(SUB, n.cloud.head());
    await n.host.time.pass(200);
    assert.equal(n.lock.root(SUB), null, "a retired root is never joined");
    assert.equal(await keptOf(n), null, "the root said is let go once seen retired");
    // (a copy from before its retirement, served after: never taken)
    n.cloud.kept.entries = [g, add];
    n.lock.cloudNotified(SUB, n.cloud.head());
    await n.host.time.pass(200);
    assert.equal(n.lock.root(SUB), null, "no rollback past a retirement seen");
  } finally {
    n.runner.shutdown();
  }
});

test("the root said not kept (the disk refusing it): the note fails, so the confirmation is never sent on it", async () => {
  const n = device("n");
  try {
    await n.runner.run(n.lock.makeKey());
    await n.runner.run(n.lock.refresh(SUB));
    const set = n.host.storageSet.bind(n.host);
    n.host.storageSet = (k: string, v: Uint8Array) => (k === KEPT ? Effect.fail(new HostError("EIO: full")) : set(k, v));
    const r = await n.runner.run(Effect.result(n.lock.noteJoinRoot(SUB, "cd".repeat(32), "x".repeat(64))));
    assert.equal(r._tag, "Failure");
  } finally {
    n.runner.shutdown();
  }
});

test("the stations serving the root said beside another root read after it: the one said is taken, not the one read order picks", async () => {
  const st = stations();
  const w = await begun({ at: st });
  try {
    const a2 = await w.x.runner.run(w.x.lock.addDevice(SUB, { key: w.nKey, id: w.n.id, label: "n" }, "why"));
    const y = device("y");
    await y.runner.run(y.lock.signGrant(SUB, body, "why"));
    st.kept.push(a2, y.lock.pinnedOf(SUB) as Entry[]);
    await w.n.runner.run(w.n.lock.refresh(SUB));
    assert.equal(w.n.lock.root(SUB), w.rootA);
    assert.equal(w.n.lock.standing(SUB), "member");
    y.runner.shutdown();
  } finally {
    w.done();
  }
});

test("a station telling the root said retired, another serving it from before: neither taken, the root said let go", async () => {
  const mkEd = () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const h = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
    return {
      hex: h,
      key: `ed25519:${h}`,
      sign: (e: Omit<Entry, "sig">): Entry => ({ ...e, sig: { key: `ed25519:${h}`, alg: "Ed25519", sig: nodeSign(null, Buffer.from(signedBytes(entryHash(e as Entry))), privateKey).toString("hex") } }) as Entry,
      signTagged: (tag: string, digest: string) => nodeSign(null, Buffer.concat([Buffer.from(`${tag}\0`), Buffer.from(digest, "hex")]), privateKey).toString("hex"),
    };
  };
  const d1 = mkEd();
  const rec = mkEd();
  const st = stations();
  const n = device("n", { at: st });
  try {
    const nKey = await n.runner.run(n.lock.makeKey());
    await n.runner.run(n.lock.refresh(SUB));
    const g = d1.sign({
      v: 1, ws: `person:${SUB}`, seq: 0, prev: null, at: 3000, kind: "genesis",
      body: { sub: SUB, device: { key: d1.key, id: d1.hex, label: "d1", sign_key: d1.key }, recovery_pub: { pub: rec.key, sig: rec.signTagged(PERSON_RECOVERY_GENESIS_TAG, personRecoveryGenesisDigest(SUB, d1.key, rec.key)) } },
    });
    const add = d1.sign({ v: 1, ws: `person:${SUB}`, seq: 1, prev: entryHash(g), at: 3001, kind: "device", body: { key: nKey, id: n.id, label: "n", sign_key: nKey } });
    const ret = rec.sign({ v: 1, ws: `person:${SUB}`, seq: 2, prev: entryHash(add), at: 3002, kind: "chain.retire", body: { by: "recovery" } });
    await n.runner.run(n.lock.noteJoinRoot(SUB, entryHash(g), d1.hex));
    st.kept.push([g, add, ret], [g, add]);
    await n.runner.run(n.lock.refresh(SUB));
    assert.equal(n.lock.root(SUB), null, "retired by one station: the copy from before another serves is not taken");
    assert.equal(await keptOf(n), null, "the root said let go");
  } finally {
    n.runner.shutdown();
  }
});
