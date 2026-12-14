// A moved workspace back on a chain of its own, as this core reads it (src/lock-moved.ts `movedReturnOk`, held by
// src/views/lock.ts `movedReturn`): the cloud's linear chain of another genesis is taken in place of the moved chain held
// only where an owner as the list stands now said `succeed` from the one to the other in their own log, checked here
// with the logs and bodies held (the cloud trusted for nothing); held to the rules' own `moved_return_ok` (shared/lock.ts
// `movedReturnOk`), stricter only where the rules this core reads cannot follow (a statement after the succession).
import assert from "node:assert/strict";
import { test } from "node:test";
import { movedReturnOk as rulesMovedReturnOk } from "../../../shared/lock.ts";
import { type Entry, entryHash } from "../src/lock.ts";
import { bodyHash, movedReturnOk, wsTag } from "../src/lock-moved.ts";
import { Effect } from "effect";
import { CoreError } from "../src/error.ts";
import { prevOf } from "../src/lock-statements.ts";
import { held, pairs, read } from "../src/views/lock.ts";
import { jsonResponse } from "../src/testing.ts";
import { dev, handover, signed, world } from "../../../station/test/lock-moved-world.ts";
import { rig } from "./lock-rig.ts";
import { stationLater, stationReplies, status } from "./station-fixture.ts";

const NOW_MS = 2_000_000_000;

function setUp(ws = "ws") {
  const w = world(ws);
  const said = handover(w);
  const bobOwner = w.alice.say("member", { sub: "bob", email: "bob@x", lock: w.bob.genesis, role: "owner" }, w.ws);
  const old = [w.first, w.moved] as unknown as Entry[];
  const next = linear(w, 3000);
  return { w, said, bobOwner, old, next, from: entryHash(old[0]!), to: entryHash(next[0]!) };
}

function linear(w: ReturnType<typeof world>, at: number, tail?: { kind: string; body: unknown }): Entry[] {
  const first = signed({ v: 1, ws: w.ws, seq: 0, prev: null, at, kind: "genesis", body: {
    owner: "alice", origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: { keys: [] },
    members: [{ sub: "alice", email: "alice@x", role: "owner" }],
    devices: [{ id: w.alice.app.base.hex, sub: "alice", kind: "app", label: "alice", sign_key: w.alice.app.signer.id }],
    passkeys: [], stations: [], gateways: [],
  } }, w.alice.app.signer);
  const out = [first];
  if (tail) out.push(signed({ v: 1, ws: w.ws, seq: 1, prev: entryHash(first), at: at + 1, kind: tail.kind, body: tail.body }, w.alice.app.signer));
  return out as unknown as Entry[];
}

const logsOf = (w: ReturnType<typeof world>) => new Map<string, readonly Entry[]>([w.alice, w.bob, w.carol].map((l) => [l.genesis, l.entries as unknown as Entry[]]));
const bodiesOf = (w: ReturnType<typeof world>) => [w.alice, w.bob, w.carol].flatMap((l) => [...l.bodies.values()]);

/// This core's answer and the rules' own, for the same logs and bodies: whether each takes it.
function both(w: ReturnType<typeof world>, old: Entry[], next: Entry[], bodies = bodiesOf(w)) {
  const mine = movedReturnOk(w.ws, old, next, logsOf(w), bodies, NOW_MS);
  const rules = rulesMovedReturnOk(w.ws, old as never, next as never, [...logsOf(w).values()] as unknown[][], bodies, NOW_MS / 1000);
  return { mine: !("refusal" in mine), rules: !("refusal" in rules) };
}

test("held to the rules: an owner's succeed taken, an admin's or a removed owner's or the root's once out not, off and a revoked device refused, the cloud's forgery nothing", () => {
  {
    const { w, old, next, from, to } = setUp();
    assert.deepEqual(both(w, old, next), { mine: false, rules: false }, "none said");
    w.alice.say("succeed", { from, successor: to }, w.ws);
    assert.deepEqual(both(w, old, next), { mine: true, rules: true }, "the root's");
    assert.deepEqual(both(w, old, linear(w, 4000)), { mine: false, rules: false }, "another chain");
    assert.deepEqual(both(w, old, linear(w, 3000, { kind: "disable", body: {} })), { mine: false, rules: false }, "a chain turned off");
    assert.deepEqual(both(w, old, next, bodiesOf(w).filter((b) => b.kind !== "succeed")), { mine: false, rules: false }, "its body not held");
    w.alice.say("off", {}, w.ws);
    assert.deepEqual(both(w, old, next), { mine: false, rules: false }, "off after it");
  }
  {
    const { w, old, next, from, to } = setUp();
    w.carol.say("succeed", { from, successor: to }, w.ws);
    assert.deepEqual(both(w, old, next), { mine: false, rules: false }, "an admin's");
  }
  {
    const { w, old, next, from, to, said, bobOwner } = setUp();
    w.bob.say("succeed", { from, successor: to }, w.ws);
    assert.deepEqual(both(w, old, next), { mine: true, rules: true }, "an owner's by the root");
    w.alice.say("member.remove", { sub: "bob", cancels: [bobOwner.h, said.bob.h] }, w.ws);
    assert.deepEqual(both(w, old, next), { mine: false, rules: false }, "a removed owner's");
  }
  {
    const { w, old, next, from, to } = setUp();
    w.alice.say("succeed", { from, successor: to }, w.ws);
    w.bob.say("member.remove", { sub: "alice", cancels: [w.alice.genesis] }, w.ws);
    assert.deepEqual(both(w, old, next), { mine: false, rules: false }, "the root's once out");
  }
  {
    const { w, old, next, from, to } = setUp();
    const d2 = dev();
    w.alice.add("device", { key: d2.key.id, id: d2.base.hex, label: "alice 2", sign_key: d2.signer.id });
    w.alice.add("device.remove", { key: w.alice.app.key.id }, d2.key);
    w.alice.say("succeed", { from, successor: to }, w.ws);
    assert.deepEqual(both(w, old, next), { mine: false, rules: false }, "a revoked device's");
  }
  {
    // The cloud's forgery: a body no log commits to, or one of another workspace.
    const { w, old, next, from, to } = setUp();
    const forged = { ws: w.ws, kind: "succeed", from, successor: to, prev: null, salt: "ab".repeat(16) };
    assert.deepEqual(both(w, old, next, [...bodiesOf(w), forged]), { mine: false, rules: false }, "a body no log commits to");
    w.alice.say("succeed", { from, successor: to }, "01HOTHEROTHEROTHEROTHEROTH");
    assert.deepEqual(both(w, old, next), { mine: false, rules: false }, "another workspace's");
  }
  {
    // A succession is a leaf beside the statements: one after it goes on from the statement before it, read alike.
    const { w, old, next, from, to } = setUp();
    w.alice.say("succeed", { from, successor: to }, w.ws);
    w.alice.say("station", { key: w.stations[2]!.hex }, w.ws);
    assert.deepEqual(both(w, old, next), { mine: true, rules: true }, "a station after it");
    w.alice.say("member.remove", { sub: "carol", cancels: [] }, w.ws);
    assert.deepEqual(both(w, old, next), { mine: true, rules: true }, "a removal naming none after it");
  }
  {
    const { w, old, next, from, to, bobOwner, said } = setUp();
    w.bob.say("succeed", { from, successor: to }, w.ws);
    w.alice.say("member.remove", { sub: "bob", cancels: [bobOwner.h, said.bob.h] }, w.ws);
    assert.deepEqual(both(w, old, next), { mine: false, rules: false }, "its owner removed after it");
  }
  {
    // Its `prev` a statement kept whose own commitment is not on the chain held (a branch gone by): kept is what counts.
    const { w, old, next, from, to } = setUp();
    const t = wsTag(w.ws, w.alice.genesis);
    const aside = { ws: w.ws, kind: "station", key: w.stations[2]!.hex, prev: null, salt: "cd".repeat(16) };
    const sb = { ws: w.ws, kind: "succeed", from, successor: to, prev: bodyHash(aside)!, salt: "ab".repeat(16) };
    w.alice.add("ws", { t, h: bodyHash(sb)! });
    assert.deepEqual(both(w, old, next, [...bodiesOf(w), aside, sb]), { mine: true, rules: true }, "a prev kept, not in force");
    const bad = { ...aside, kind: "nothing" };
    const sb2 = { ...sb, prev: bodyHash(bad)!, salt: "ef".repeat(16) };
    const { w: w2, old: old2, next: next2 } = setUp();
    const sb2b = { ...sb2, ws: w2.ws, from: entryHash(old2[0]!), successor: entryHash(next2[0]!) };
    w2.alice.add("ws", { t: wsTag(w2.ws, w2.alice.genesis), h: bodyHash(sb2b)! });
    assert.deepEqual(both(w2, old2, next2, [...bodiesOf(w2), bad, sb2b]), { mine: false, rules: false }, "a prev of no statement's shape");
  }
  {
    // One naming the succession as its `prev` (no writer makes one): in force for neither, the same for both.
    const { w, old, next, from, to } = setUp();
    const s = w.alice.say("succeed", { from, successor: to }, w.ws);
    const t = wsTag(w.ws, w.alice.genesis);
    const off = { ws: w.ws, kind: "off", prev: s.h, salt: "ef".repeat(16) };
    w.alice.add("ws", { t, h: bodyHash(off)! });
    w.alice.bodies.set(bodyHash(off)!, off);
    assert.deepEqual(both(w, old, next), { mine: true, rules: true }, "an off after it naming it");
  }
});

/// A device holding the moved chain (with its logs and bodies) of `w`, the cloud keeping `next` and saying `movedReturn`.
async function device(w: ReturnType<typeof world>, old: Entry[], next: Entry[], movedReturn: unknown, opts: { logs?: { genesis: string; entries: unknown[] }[]; bodies?: unknown[]; byEvent?: boolean; pending?: unknown[]; unread?: boolean } = {}) {
  // (the workspace view naming its two stations, unreachable until a test says otherwise)
  const r = await rig(() => ({}), undefined, w.stations.slice(0, 2).map((s) => s.hex));
  const inner = r.core.inner;
  const head = (es: Entry[]) => ({ seq: es.length - 1, hash: entryHash(es.at(-1)!), genesis: entryHash(es[0]!) });
  inner.data.put("lock", "ws", { head: head(old), entries: old });
  inner.data.put("lockLogs", "ws", { logs: opts.logs ?? [w.alice, w.bob, w.carol].map((l) => ({ genesis: l.genesis, entries: l.entries })) });
  inner.data.put("lockBodies", "ws", { bodies: opts.bodies ?? bodiesOf(w) });
  if (opts.pending) inner.data.put("lockPending", "ws", { items: opts.pending });
  stationReplies(r.host, (req) => {
    if (/\/v1\/workspaces\/ws\/lock/.test(req.url) && req.method === "GET") return { head: head(next), entries: next, movedReturn };
    return r.cloud.reply(req);
  });
  // (`byEvent`: the workspace's view told the new head, as a `/v1/events` lock does, and nothing else asked)
  inner.data.update({ topic: "workspace", workspace: "ws" }, (v: any) => ({ ...v, lock: head(next) }));
  if (opts.unread) return { h: held(inner, "ws"), inner, r };
  if (opts.byEvent) await r.host.time.pass(2000);
  else {
    const p = inner.runner.run(read(inner, "ws"));
    await r.host.time.pass(1000);
    await p;
  }
  return { h: held(inner, "ws"), inner, r };
}

test("the cloud's linear chain an owner said follows the moved one is held in its place, no pairing again; one no owner said, or forged, changes nothing", async () => {
  {
    const { w, old, next, from, to } = setUp();
    const s = w.alice.say("succeed", { from, successor: to }, w.ws);
    // (its body comes with the return, not held yet: taken with it)
    w.alice.bodies.delete(s.h);
    const { h, inner } = await device(w, old, next, { from, body: s.body }, { pending: [{ state: "failed", entry: old[1], at: 1 }] });
    assert.equal(h?.head?.genesis, to, "the new chain held");
    assert.equal(h?.entries.length, 1);
    assert.deepEqual((inner.data.record("lockPending", "ws") as any)?.items ?? [], [], "what waited on the moved chain let go of");
  }
  {
    const { w, old, next, from, to } = setUp();
    const forged = { ws: w.ws, kind: "succeed", from, successor: to, prev: null, salt: "cd".repeat(16) };
    const { h } = await device(w, old, next, { from, body: forged });
    assert.equal(h?.head?.genesis, from, "a forged return moves nothing");
  }
  {
    const { w, old, next, from, to } = setUp();
    const s = w.carol.say("succeed", { from, successor: to }, w.ws);
    const { h } = await device(w, old, next, { from, body: s.body });
    assert.equal(h?.head?.genesis, from, "an admin's moves nothing");
  }
});

test("by a /v1/events lock alone; by the owner's log the cloud carries where the one held is older; a log cut short to hide an off nothing; evidence late taken as it comes", async () => {
  {
    const { w, old, next, from, to } = setUp();
    const s = w.alice.say("succeed", { from, successor: to }, w.ws);
    const { h } = await device(w, old, next, { from, body: s.body }, { byEvent: true });
    assert.equal(h?.head?.genesis, to, "by the event alone");
  }
  {
    const { w, old, next, from, to } = setUp();
    const older = [...w.alice.entries];
    const s = w.alice.say("succeed", { from, successor: to }, w.ws);
    const logs = [{ genesis: w.alice.genesis, entries: older }, ...[w.bob, w.carol].map((l) => ({ genesis: l.genesis, entries: l.entries }))];
    const { h } = await device(w, old, next, { from, body: s.body, log: w.alice.entries }, { logs });
    assert.equal(h?.head?.genesis, to, "her log carried");
  }
  {
    const { w, old, next, from, to } = setUp();
    const s = w.alice.say("succeed", { from, successor: to }, w.ws);
    const cut = [...w.alice.entries];
    w.alice.say("off", {}, w.ws);
    const { h } = await device(w, old, next, { from, body: s.body, log: cut });
    assert.equal(h?.head?.genesis, from, "a log cut short hides no off");
  }
  {
    // Evidence late: its body not given by the cloud nor held, then served by a station of the workspace (`keepBodies`).
    const { w, old, next, from, to } = setUp();
    w.alice.say("succeed", { from, successor: to }, w.ws);
    const { h, inner, r } = await device(w, old, next, { from }, { bodies: bodiesOf(w).filter((b) => b.kind !== "succeed") });
    assert.equal(h?.head?.genesis, from, "waiting for its body");
    // (the cloud gone from here on: what follows needs none of it)
    stationReplies(r.host, (req) => (/\/v1\/workspaces\/ws\/lock/.test(req.url) ? status(503, { error: "unavailable" }) : r.cloud.reply(req)));
    // (each pairing woken, with the genesis held as it is: woken once the new chain is, not as the body came alone)
    const woken: [string, string | undefined][] = [];
    const wasMoved = pairs.moved;
    pairs.moved = (i, ws) => {
      woken.push([ws, held(inner, ws)?.head?.genesis]);
      wasMoved(i, ws);
    };
    const head = { seq: old.length - 1, hash: entryHash(old.at(-1)!), genesis: entryHash(old[0]!) };
    inner.stations.requests.call = (_addr, method, path) => {
      if (method === "GET" && path.startsWith("/lock?")) return Effect.succeed({ head, entries: old, serves: ["told", "bodies", "logs"] });
      if (method === "GET" && path === "/lock/bodies") return Effect.succeed({ bodies: bodiesOf(w), lacking: [] });
      if (method === "GET" && path === "/lock/logs") return Effect.succeed({ chains: [w.alice, w.bob, w.carol].map((l) => ({ genesis: l.genesis, entries: l.entries })) });
      if (method === "GET" && path === "/lock/devices") return Effect.succeed({ devices: [] });
      return Effect.fail(new CoreError("offline", "offline"));
    };
    // (a station that refused this device before: asked again once the lock moved on)
    const lockPart = inner.workspaces.get("ws")?.own.get("lock") as { refused: Map<string, unknown> } | undefined;
    lockPart?.refused.set("st-refused", { why: "left" });
    const told: string[] = [];
    const cameOnline = inner.stations.cameOnline?.bind(inner.stations);
    inner.stations.cameOnline = (address: string) => {
      told.push(address);
      cameOnline?.(address);
    };
    const p = inner.runner.run(read(inner, "ws"));
    await r.host.time.pass(2000);
    await p.catch(() => {});
    await r.host.time.pass(1000);
    assert.equal(held(inner, "ws")?.head?.genesis, to, "taken as a station served its body");
    assert.ok(told.includes("ws/st-refused"), "a station that refused it asked again");
    assert.equal(lockPart?.refused.size ?? 0, 0);
    assert.ok(woken.some(([ws, g]) => ws === "ws" && g === to), "a pairing waiting on the moved chain woken once the new chain is held");
    pairs.moved = wasMoved;
  }
});

test("an answer come late never puts its return over one of a read begun after it: the newer held once its body comes, the cloud gone", async () => {
  const { w, old, next, from, to } = setUp();
  w.alice.say("succeed", { from, successor: to }, w.ws);
  const next1 = linear(w, 3000, { kind: "member", body: { sub: "carol", email: "carol@x", role: "member" } });
  // (H0's answer as long as H1's, another head: a cloud that answered the older read with a fork of its own)
  const next0 = linear(w, 3000, { kind: "member", body: { sub: "dave", email: "dave@x", role: "member" } });
  assert.equal(entryHash(next1[0]!), to);
  assert.equal(entryHash(next0[0]!), to);
  const { inner, r } = await device(w, old, next, { from }, { bodies: bodiesOf(w).filter((b) => b.kind !== "succeed"), unread: true });
  const head = (es: Entry[]) => ({ seq: es.length - 1, hash: entryHash(es.at(-1)!), genesis: entryHash(es[0]!) });
  const answer = (es: Entry[]) => jsonResponse(200, { head: head(es), entries: es, movedReturn: { from } });
  // (the cloud's whole chain asked: H0's reads held until let go, H1's answered at once; the cloud gone after)
  let now = next0;
  let gone = false;
  const releaseH0: (() => void)[] = [];
  const wholes: string[] = [];
  stationLater(r.host, (req) => {
    if (!/\/v1\/workspaces\/ws\/lock/.test(req.url) || req.method !== "GET") return undefined;
    if (gone) return Promise.resolve(jsonResponse(503, { error: "unavailable" }));
    if (/\/lock\?/.test(req.url)) return Promise.resolve(answer(now));
    wholes.push(req.url);
    if (now === next0) return new Promise((done) => releaseH0.push(() => done(answer(next0))));
    return Promise.resolve(answer(now));
  });
  const p0 = inner.runner.run(read(inner, "ws")).catch(() => {});
  await r.host.time.pass(1000);
  const h0 = wholes.length;
  assert.ok(h0 >= 1 && releaseH0.length === h0, "H0's whole read asked, held");
  now = next1;
  inner.data.update({ topic: "workspace", workspace: "ws" }, (v: any) => ({ ...v, lock: head(next1) }));
  const p1 = inner.runner.run(read(inner, "ws")).catch(() => {});
  await r.host.time.pass(1000);
  await p1;
  assert.ok(wholes.length > h0, "H1's whole read answered");
  assert.equal(held(inner, "ws")?.head?.genesis, from, "H1 waiting for its body");
  // (H0's answers let go, late, and the cloud gone as they are: nothing it says after can put H1's back)
  gone = true;
  for (const release of releaseH0) release();
  await r.host.time.pass(1000);
  await p0;
  assert.equal(held(inner, "ws")?.head?.genesis, from, "still waiting");
  const was = { seq: old.length - 1, hash: entryHash(old.at(-1)!), genesis: entryHash(old[0]!) };
  inner.stations.requests.call = (_addr, method, path) => {
    if (method === "GET" && path.startsWith("/lock?")) return Effect.succeed({ head: was, entries: old, serves: ["told", "bodies", "logs"] });
    if (method === "GET" && path === "/lock/bodies") return Effect.succeed({ bodies: bodiesOf(w), lacking: [] });
    if (method === "GET" && path === "/lock/logs") return Effect.succeed({ chains: [w.alice, w.bob, w.carol].map((l) => ({ genesis: l.genesis, entries: l.entries })) });
    if (method === "GET" && path === "/lock/devices") return Effect.succeed({ devices: [] });
    return Effect.fail(new CoreError("offline", "offline"));
  };
  const p = inner.runner.run(read(inner, "ws")).catch(() => {});
  await r.host.time.pass(2000);
  await p;
  await r.host.time.pass(1000);
  const h = held(inner, "ws");
  assert.equal(h?.head?.genesis, to, "the new chain held");
  assert.equal(h?.head?.hash, entryHash(next1.at(-1)!), "H1 held, not H0");
});

/// A read (H0, the successor's genesis alone) and a `/v1/events` lock (H1, one entry on from it) both reading the return
/// whole with all it needs, their answers let go of in `h1First`'s order, the cloud gone as they are: H1 held either way.
async function overlap(h1First: boolean) {
  const { w, old, next, from, to } = setUp();
  const s = w.alice.say("succeed", { from, successor: to }, w.ws);
  const next1 = linear(w, 3000, { kind: "member", body: { sub: "carol", email: "carol@x", role: "member" } });
  const { inner, r } = await device(w, old, next, { from, body: s.body }, { unread: true });
  const head = (es: Entry[]) => ({ seq: es.length - 1, hash: entryHash(es.at(-1)!), genesis: entryHash(es[0]!) });
  const answer = (es: Entry[]) => jsonResponse(200, { head: head(es), entries: es, movedReturn: { from, body: s.body } });
  let now = next;
  let gone = false;
  const wholes = new Map<Entry[], (() => void)[]>([[next, []], [next1, []]]);
  stationLater(r.host, (req) => {
    if (!/\/v1\/workspaces\/ws\/lock/.test(req.url) || req.method !== "GET") return undefined;
    if (gone) return Promise.resolve(jsonResponse(503, { error: "unavailable" }));
    if (/\/lock\?/.test(req.url)) return Promise.resolve(answer(now));
    const mine = now;
    return new Promise((done) => wholes.get(mine)!.push(() => done(answer(mine))));
  });
  // H0: a read; H1: told while it waits, as a `/v1/events` lock is (the sync folds a told head into the read under
  // way, so its read of it is begun here at once, beside H0's, as one asked by hand would be).
  const p0 = inner.runner.run(read(inner, "ws")).catch(() => {});
  await r.host.time.pass(1000);
  assert.ok(wholes.get(next)!.length >= 1, "H0's whole read held");
  now = next1;
  inner.data.update({ topic: "workspace", workspace: "ws" }, (v: any) => ({ ...v, lock: head(next1) }));
  const p1 = inner.runner.run(read(inner, "ws")).catch(() => {});
  await r.host.time.pass(1000);
  assert.ok(wholes.get(next1)!.length >= 1, "H1's whole read held");
  gone = true;
  for (const release of wholes.get(h1First ? next1 : next)!) release();
  await r.host.time.pass(1000);
  assert.equal(held(inner, "ws")?.head?.genesis, to, "the successor held");
  for (const release of wholes.get(h1First ? next : next1)!) release();
  await r.host.time.pass(1000);
  await p0;
  await p1;
  const h = held(inner, "ws");
  assert.equal(h?.head?.genesis, to);
  assert.equal(h?.head?.hash, entryHash(next1.at(-1)!), "H1 held");
}

test("a read and a /v1/events lock overlapping with all they need, H0's answer first: on to H1, the cloud gone", () => overlap(false));
test("a read and a /v1/events lock overlapping with all they need, H1's answer first: H1 kept, the cloud gone", () => overlap(true));

test("two reads of the return both past every check and waiting in `hold` on this device's base, H0 let go first: on to H1, the cloud and stations gone", async () => {
  const { w, old, next, from, to } = setUp();
  const s = w.alice.say("succeed", { from, successor: to }, w.ws);
  const next1 = linear(w, 3000, { kind: "member", body: { sub: "carol", email: "carol@x", role: "member" } });
  const { inner, r } = await device(w, old, next, { from, body: s.body }, { unread: true });
  const head = (es: Entry[]) => ({ seq: es.length - 1, hash: entryHash(es.at(-1)!), genesis: entryHash(es[0]!) });
  let now = next;
  let gone = false;
  stationLater(r.host, (req) => {
    if (!/\/v1\/workspaces\/ws\/lock/.test(req.url) || req.method !== "GET") return undefined;
    if (gone) return Promise.resolve(jsonResponse(503, { error: "unavailable" }));
    return Promise.resolve(jsonResponse(200, { head: head(now), entries: now, movedReturn: { from, body: s.body } }));
  });
  // (this device's base held until let go: `hold`'s last wait, each read stopped there past all it checks before)
  const gates: (() => void)[] = [];
  let gating = true;
  const deviceId = inner.deviceId;
  inner.deviceId = () => (gating ? Effect.promise(() => new Promise<void>((go) => gates.push(go))).pipe(Effect.andThen(deviceId())) : deviceId());
  const p0 = inner.runner.run(read(inner, "ws")).catch(() => {});
  await r.host.time.pass(1000);
  const h0 = gates.splice(0);
  assert.ok(h0.length >= 1, "H0 waiting in hold");
  now = next1;
  const p1 = inner.runner.run(read(inner, "ws")).catch(() => {});
  await r.host.time.pass(1000);
  const h1 = gates.splice(0);
  assert.ok(h1.length >= 1, "H1 waiting in hold");
  assert.equal(held(inner, "ws")?.head?.genesis, from, "the moved chain held while both wait");
  gone = true;
  gating = false;
  for (const go of h0) go();
  await r.host.time.pass(1000);
  assert.equal(held(inner, "ws")?.head?.hash, head(next).hash, "H0 swapped in");
  for (const go of h1) go();
  await r.host.time.pass(1000);
  await p0;
  await p1;
  inner.deviceId = deviceId;
  assert.equal(held(inner, "ws")?.head?.hash, head(next1).hash, "on to H1");
});

test("prevOf: a succession is passed over, the statement before it named", () => {
  const { w, from, to } = setUp();
  const before = [...w.alice.entries].reverse().find((e) => e.kind === "ws")!.body.h as string;
  w.alice.say("succeed", { from, successor: to }, w.ws);
  const kept = new Map<string, unknown>([...w.alice.bodies]);
  assert.equal(prevOf(w.ws, w.alice.entries as unknown as Entry[], kept as never), before);
});
