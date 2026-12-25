// A keeper whose process stopped or handed over as it was asked (mesh/peer.ts `PeerStopped`) is asked again, dialed
// anew, after 300, 700 and 1500 ms (peers.ts `REPLICA_HANDOVER_BACKOFF_MS`); nothing else is, nor while this station
// stops. The Pion station's `ask_place_with_retry` is held to the same (copies_level_peer_stopped_test.pion).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { NoLink, NotLan, Refused, bytesOf, withBytes } from "../src/mesh/bus.ts";
import { oneBytes } from "../src/mesh/files.ts";
import { PeerGone, PeerStopped } from "../src/mesh/peer.ts";
import { type Head, VERSION } from "../src/replica/format.ts";
import { HeadMoved } from "../src/replica/head-moved.ts";
import { PeerPlace, REPLICA_HANDOVER_BACKOFF_MS, serve } from "../src/replica/peers.ts";
import { FolderPlace, type Known, type Own, level } from "../src/replica/places.ts";
import { HOME, dataDir } from "./replica-fakes.ts";

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const gen = "1-00000001";
const origin = "a".repeat(64);
const keeper = "b".repeat(64);

function headOf(n: number): Head {
  return {
    v: VERSION, origin, workspace: HOME, gen, name: "laptop", dataDir: "/tmp/a", made: 1000 + n, to: n,
    batches: [`${String(1).padStart(10, "0")}-${String(n).padStart(10, "0")}-aaaaaaaa.ndjson.zst`],
    files: {}, chats: 1, messages: n, bytes: 100, runs: [{ run: "11111111", from: 1 }],
  };
}

const ownOf = (head: Head): Own => ({ head, batch: async () => Buffer.from("batch bytes"), sources: async () => new Map() });

async function drain(b: AsyncIterable<Buffer>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const c of b) parts.push(c);
  return Buffer.concat(parts);
}

/// A keeper asked in process, `fail(req, n)` deciding for its `n`th ask of a method what goes wrong: thrown before it
/// is taken, or after (`after`: the keeper took it and its answer was lost as its process stopped).
function keeperOf(root: string, fail: (req: any, n: number) => { err: Error; after?: boolean } | null) {
  const place = new FolderPlace(root);
  const handler = serve({ place, inWorkspace: () => true, acceptOthers: () => true, hello: () => [] });
  const asks = new Map<string, number>();
  const bodies: Buffer[] = [];
  const ask = async (_s: string, req: any) => {
    const key = req.method === "replica.put" ? `put:${req.kind}` : req.method;
    const n = (asks.get(key) ?? 0) + 1;
    asks.set(key, n);
    const b = bytesOf(req);
    const body = b === null ? null : await drain(b);
    if (body !== null) bodies.push(body);
    const f = fail(req, n);
    if (f !== null && f.after !== true) throw f.err;
    const copy = JSON.parse(JSON.stringify(req));
    const res = await handler(origin, body === null ? copy : withBytes(copy, oneBytes(body)), HOME);
    if (f !== null) throw f.err;
    const answer = JSON.parse(JSON.stringify(res));
    const rb = bytesOf(res);
    return rb === null ? answer : withBytes(answer, oneBytes(await drain(rb)));
  };
  return { place, ask, asks, bodies };
}

/// A place asking `k`, its waits noted (never waited for), this station stopping where `stopped` says.
function placeOf(ask: (s: string, req: any) => Promise<any>, opts: { patch?: boolean; stopped?: () => boolean; onSleep?: (ms: number) => void } = {}) {
  const sleeps: number[] = [];
  const place = new PeerPlace(keeper, ask, {
    patch: opts.patch === true,
    retryStopping: {
      sleep: async (ms) => { sleeps.push(ms); opts.onSleep?.(ms); },
      ...(opts.stopped !== undefined ? { stopped: opts.stopped } : {}),
    },
  });
  return { place, sleeps };
}

test("the backoff is 300, 700, 1500 ms: at most 2.5 s, three asks again", () => {
  assert.deepEqual([...REPLICA_HANDOVER_BACKOFF_MS], [300, 700, 1500]);
});

test("held, put, putFile (a file on disk), putHead and drop stopping once or twice are asked again and land", async () => {
  for (const times of [1, 2]) {
    const root = dataDir(`peer-stopped-${times}`);
    const stopTimes = (_req: any, n: number) => (n <= times ? { err: new PeerStopped() } : null);
    const k = keeperOf(join(root, "keeper"), stopTimes);
    const { place, sleeps } = placeOf(k.ask, { patch: true });
    const want = [300, 700].slice(0, times);
    const step = async (what: string, f: () => Promise<unknown>) => {
      sleeps.length = 0;
      await f();
      assert.deepEqual(sleeps, want, `${what}: waited ${want.join(", ")} ms`);
    };
    await step("held", () => place.held(HOME, origin));
    const head1 = headOf(1);
    await step("put", () => place.put(HOME, origin, gen, "batch", head1.batches[0]!, Buffer.from("batch bytes")));
    const file = Buffer.alloc(3 * 1024 * 1024 + 17, 7); // (several pieces of a stream, read anew each ask)
    const path = join(root, "attachment.bin");
    writeFileSync(path, file);
    await step("putFile", () => place.putFile(HOME, origin, sha(file), path));
    assert.ok(readFileSync(join(root, "keeper", HOME, origin, "files", sha(file))).equals(file), "the file landed whole");
    assert.ok(k.bodies.filter((b) => b.length === file.length).every((b) => b.equals(file)), "every ask carried the whole file from its start");
    const bytes1 = Buffer.from(JSON.stringify(head1));
    let digest: string | undefined;
    await step("putHead", async () => { digest = await place.putHead(HOME, origin, gen, bytes1, undefined); });
    assert.equal(digest, sha(bytes1));
    await step("drop", () => place.drop(HOME, origin, gen, [], [sha(file)]));
    assert.equal(existsSync(join(root, "keeper", HOME, origin, "files", sha(file))), false, "the drop landed");
  }
});

test("a levelling meeting a keeper's handover lands whole: nothing failed, `known` kept", async () => {
  const k = keeperOf(dataDir("peer-stopped-level"), (_req, n) => (n === 1 ? { err: new PeerStopped() } : null));
  const { place, sleeps } = placeOf(k.ask, { patch: true });
  const first = await level(place, HOME, ownOf(headOf(1)));
  assert.equal(first.behind, false);
  assert.ok((first as { known: Known }).known.to === 1, "levelled to its head");
  assert.ok(sleeps.length > 0 && sleeps.every((ms) => ms === 300), "each method asked again once, after 300 ms");
});

test("stopping four times in a row fails after the whole ladder with PeerStopped", async () => {
  const k = keeperOf(dataDir("peer-stopped-four"), () => ({ err: new PeerStopped() }));
  const { place, sleeps } = placeOf(k.ask);
  await assert.rejects(place.held(HOME, origin), PeerStopped);
  assert.deepEqual(sleeps, [300, 700, 1500]);
  assert.equal(k.asks.get("replica.held"), 4);
});

test("a timeout, NoLink, NotLan, Refused or a PeerGone not stopping is never asked again", async () => {
  for (const err of [new Error("peer request timed out"), new NoLink("no link"), new NotLan("not lan"), new Refused("disk is low"), new PeerGone()]) {
    const k = keeperOf(dataDir("peer-stopped-other"), () => ({ err }));
    const { place, sleeps } = placeOf(k.ask);
    await assert.rejects(place.put(HOME, origin, gen, "batch", headOf(1).batches[0]!, Buffer.from("x")), (e) => e === err);
    assert.deepEqual(sleeps, [], `${err.constructor.name}: no wait`);
    assert.equal(k.asks.get("put:batch"), 1, `${err.constructor.name}: asked once`);
  }
});

test("while this station stops a keeper's PeerStopped is thrown at once, and a stop during the wait asks no more", async () => {
  const k = keeperOf(dataDir("peer-stopped-closing"), () => ({ err: new PeerStopped() }));
  const closing = placeOf(k.ask, { stopped: () => true });
  await assert.rejects(closing.place.held(HOME, origin), PeerStopped);
  assert.deepEqual(closing.sleeps, []);
  assert.equal(k.asks.get("replica.held"), 1);
  let stopped = false;
  const during = placeOf(k.ask, { stopped: () => stopped, onSleep: () => { stopped = true; } });
  await assert.rejects(during.place.held(HOME, origin), PeerStopped);
  assert.deepEqual(during.sleeps, [300]);
  assert.equal(k.asks.get("replica.held"), 2, "not asked after the wait");
});

test("without retryStopping (a handoff's place) nothing is asked again", async () => {
  const k = keeperOf(dataDir("peer-stopped-none"), () => ({ err: new PeerStopped() }));
  await assert.rejects(new PeerPlace(keeper, k.ask).held(HOME, origin), PeerStopped);
  assert.equal(k.asks.get("replica.held"), 1);
});

test("a head put onto a base the keeper took before its answer was lost is HeadMoved when asked again", async () => {
  const root = dataDir("peer-stopped-head");
  const k = keeperOf(root, (req, n) => (req.kind === "head-on" && n === 1 ? { err: new PeerStopped(), after: true } : null));
  const { place, sleeps } = placeOf(k.ask, { patch: true });
  const first = await level(place, HOME, ownOf(headOf(1)));
  const known = (first as { known: Known }).known;
  assert.ok(known.head !== undefined, "a base confirmed");
  const head2 = headOf(2);
  await k.place.put(HOME, origin, gen, "batch", head2.batches[0]!, Buffer.from("batch bytes"));
  const bytes2 = Buffer.from(JSON.stringify(head2));
  await assert.rejects(place.putHead(HOME, origin, gen, bytes2, { digest: known.head!.digest }), HeadMoved);
  assert.deepEqual(sleeps, [300]);
  assert.ok(readFileSync(join(root, HOME, origin, gen, "head.json")).equals(bytes2), "the head the keeper took stays: nothing put over it");
  const again = await level(place, HOME, ownOf(head2));
  assert.equal(again.behind, false, "a levelling from what it holds goes on");
});
