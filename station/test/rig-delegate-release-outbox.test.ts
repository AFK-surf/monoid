// Cross-station delegated release persistence (`rig_outbox(ws, targetStation, "delegate.release")`),
// peer wakeup index (`queuedPairs`/`workspacesFor`), out-of-order release tombstones on child station,
// and `station_use { done: true, chat }` unreachable fallback.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type GrantBody, type Timeout, latest, signedBytes } from "../../shared/rig-form.ts";
import { Refused as PeerRefused } from "../src/mesh/bus.ts";
import { Fibers } from "../src/ops/fibers.ts";
import { RigOutbox, carrying, isTransientRigRefusal } from "../src/rigs/carry.ts";
import { handleDelegateReleaseRpc } from "../src/rigs/module.ts";
import { Refused, type RigRequest, RigRequests } from "../src/rigs/requests.ts";
import { STILLFAIL_SURFACE, type Json } from "../src/store/store.ts";
import { settle, testClock } from "./hub-fakes.ts";

const WS = "ws-del";
const RIG = { id: "aa".repeat(32), name: "build-box", owner: "pat", owner_email: "pat@example.com" };
const PARENT = "bb".repeat(32);
const CHILD = "cc".repeat(32);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest();

function makeKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const hex = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
  return {
    id: `ed25519:${hex}`,
    sign: (bytes: Uint8Array) => nodeSign(null, bytes, privateKey).toString("hex"),
  };
}

function makeHub(sessions: Map<string, { archivedAt?: number | null; ws: string | null }>, told: string[], cards: any[]) {
  let n = 0;
  return {
    store: {
      getSession: (k: string) => sessions.get(k) ?? null,
      starter: () => "lee@example.com",
      latestThread: () => ({ connect: "c", thread: { id: 1, channel: "CHAT", threadTs: "1.0", surface: STILLFAIL_SURFACE } }) as any,
      sessionThreadById: () => ({ connect: "c", thread: { id: 1, channel: "CHAT", threadTs: "1.0", surface: STILLFAIL_SURFACE } }) as any,
      insertMessage: (m: any) => {
        cards.push(m);
        return [++n];
      },
      pendingCardHeader: (): null => null,
      withdrawCard: () => true,
      restateCard: () => true,
      subscribe: () => {},
    },
    chat: () => ({ post: async () => `t${n + 1}` }),
    shared: () => {},
    notify: (_s: string, text: string) => void told.push(text),
  };
}

test("cross-station delegate.release persists in rig_outbox under child station, skips hasEnd, survives restart, and flushes on peer wakeup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rig-del-rel-"));
  const dbPath = join(dir, "station.db");
  const clock = testClock();
  const time = new Fibers("rigs", clock.clock);
  const sessions = new Map<string, { archivedAt?: number | null; ws: string | null }>([
    ["parent-s", { ws: WS }],
  ]);
  const told: string[] = [];
  const cards: any[] = [];
  const sent: { peer: string; req: Json }[] = [];
  let childUp = false;
  const ask = async (peer: string, req: Json): Promise<Json> => {
    if (!childUp && req.method === "rig.delegate.release") {
      throw new Error("the other station's connection was gone: the request got no answer from it");
    }
    sent.push({ peer, req });
    return { ok: true, released: 1, delivered: true, until: Math.floor(time.now() / 1000) + 3600 };
  };

  const db1 = new DatabaseSync(dbPath);
  const outbox1 = new RigOutbox(db1, ask, (ws, rig) => carry1.later(ws, rig));
  const key = makeKey();
  const secs = () => Math.floor(time.now() / 1000);
  const signGrant = (r: RigRequest, station: string) => {
    const timeout: Timeout = { kind: "idle", seconds: 3600 };
    const body: GrantBody = {
      v: 1, sub: "pat", ws: r.ws, rig: r.rig, station, session: r.session, chat: r.chat,
      request: r.id, title: r.title, by: r.by, timeout, at: secs(), exp: latest(secs(), timeout),
    };
    return { body, sig: { key: key.id, sig: key.sign(signedBytes("grant", body, sha256)) } };
  };

  let ids = 0;
  const requests1 = new RigRequests({
    db: db1, hub: makeHub(sessions, told, cards), home: () => WS, self: () => PARENT,
    title: () => "child chat", now: () => time.now(), id: () => `rq${++ids}`,
    bring: async (r) => {
      await ask(r.targetStation ?? r.rig, { method: "rig.delegate.grant", workspace: r.ws });
      return { until: r.signed!.body.exp };
    },
    unreached: (r) => carry1.later(r.ws, r.rig),
    reached: (r) => carry1.settled(r.ws, r.rig),
    release: (r, revoke) => {
      if (revoke === null && r.targetStation !== undefined) {
        outbox1.queue(r.ws, r.targetStation, "delegate.release", { session: r.session, rig: r.rig, request: r.id } as unknown as Json);
        void outbox1.flush(r.ws, r.targetStation);
        return;
      }
      outbox1.queue(r.ws, r.rig, revoke === null ? "release" : "revoke", { request: r.id } as unknown as Json);
      void outbox1.flush(r.ws, r.rig);
    },
  });
  const carry1 = carrying(outbox1, () => requests1, time);

  try {
    const req = await requests1.ask("child-s", RIG, WS, "remote build", undefined, undefined, undefined, {
      cardSession: "parent-s",
      targetStation: CHILD,
      targetInfo: { chat: "CHAT/child-s", title: "Child", by: "lee@example.com" },
    });
    assert.equal(await requests1.decide("pat", req.id, WS, signGrant(req, CHILD), null), null);
    assert.equal(requests1.get(req.id)?.status, "granted");

    // Release while child station is offline -> queued under (WS, CHILD), never under RIG, never marks hasEnd.
    const ended = requests1.releaseById("child-s", req.id, CHILD, true);
    assert.equal(ended?.status, "ended");
    await settle(5);

    assert.equal(outbox1.has(WS, CHILD), true);
    assert.equal(outbox1.has(WS, RIG.id), false);
    assert.equal(outbox1.hasEnd(WS, CHILD), false, "delegate.release must not trigger rig_unsent/rigFirst");
    assert.equal(outbox1.hasEnd(WS, RIG.id), false, "rig_unsent on target rig must stay clean");
    assert.deepEqual(outbox1.queuedPairs(), [{ ws: WS, rig: CHILD }]);
    assert.deepEqual(outbox1.workspacesFor(CHILD), [WS]);
    assert.equal(sent.filter((s) => s.req.method === "rig.delegate.release").length, 0);

    // Reopen on the same SQLite DB (simulating parent station restart) and verify hydration + peer wakeup flush.
    await requests1.close();
    db1.close();

    const db2 = new DatabaseSync(dbPath);
    const outbox2 = new RigOutbox(db2, ask, (ws, rig) => carry2.later(ws, rig));
    const requests2 = new RigRequests({
      db: db2, hub: makeHub(sessions, told, cards), home: () => WS, self: () => PARENT,
      title: () => "child chat", now: () => time.now(), id: () => `rq${++ids}`,
      bring: async () => ({ until: secs() + 3600 }),
      release: () => {},
    });
    const carry2 = carrying(outbox2, () => requests2, time);

    assert.deepEqual(outbox2.queuedPairs(), [{ ws: WS, rig: CHILD }]);
    assert.deepEqual(outbox2.workspacesFor(CHILD), [WS]);
    assert.equal(outbox2.hasEnd(WS, CHILD), false);

    // Child comes back online and is heard (inbound peer RPC / station_list wakeup) -> flushes immediately.
    childUp = true;
    for (const ws of outbox2.workspacesFor(CHILD)) await carry2.now(ws, CHILD);
    await settle(5);

    const delivered = sent.filter((s) => s.req.method === "rig.delegate.release");
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0]!.peer, CHILD);
    assert.equal(delivered[0]!.req.workspace, WS);
    assert.equal(delivered[0]!.req.session, "child-s");
    assert.equal(delivered[0]!.req.rig, RIG.id);
    assert.equal(delivered[0]!.req.request, req.id);
    assert.equal(outbox2.has(WS, CHILD), false);
    assert.deepEqual(outbox2.queuedPairs(), []);
    assert.deepEqual(outbox2.workspacesFor(CHILD), []);
    assert.equal(carry2.armed(), 0);

    await requests2.close();
    db2.close();
  } finally {
    await time.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("out-of-order delegate.release writes durable tombstone on child station and makes delayed adopt permanently refused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rig-del-tomb-"));
  const dbPath = join(dir, "child.db");
  const now = 1_800_000_000_000;
  const secs = Math.floor(now / 1000);
  const sessions = new Map<string, { archivedAt?: number | null; ws: string | null }>([
    ["child-s", { ws: WS }],
  ]);
  const told: string[] = [];
  const cards: any[] = [];
  const toldHook: RigRequest[] = [];
  let bringCalls = 0;

  const key = makeKey();
  const timeout: Timeout = { kind: "idle", seconds: 3600 };
  const grantBody: GrantBody = {
    v: 1, sub: "pat", ws: WS, rig: RIG.id, station: CHILD, session: "child-s", chat: "CHAT/child-s",
    request: "rq-early-rel", title: "Child", by: "lee@example.com", timeout, at: secs, exp: latest(secs, timeout),
  };
  const signed = { body: grantBody, sig: { key: key.id, sig: key.sign(signedBytes("grant", grantBody, sha256)) } };

  try {
    const db1 = new DatabaseSync(dbPath);
    const childReqs1 = new RigRequests({
      db: db1, hub: makeHub(sessions, told, cards), home: () => WS, self: () => CHILD,
      title: () => "child", now: () => now,
      bring: async () => { bringCalls += 1; return { until: secs + 3600 }; },
      release: () => {},
      told: (r) => void toldHook.push(r),
    });

    // Out-of-order release arrives before grant -> releaseById misses, tombstone is persisted with zero UI side effects.
    assert.equal(childReqs1.releaseById("child-s", "rq-early-rel"), null);
    assert.equal(childReqs1.recordReleasedTombstone(WS, "child-s", RIG.id, "rq-early-rel"), true);
    assert.equal(childReqs1.recordReleasedTombstone(WS, "child-s", RIG.id, "rq-early-rel"), false, "idempotent");
    assert.equal(told.length, 0);
    assert.equal(cards.length, 0);
    assert.equal(toldHook.length, 0);

    // Tombstone must never appear in active/pending/undelivered listings.
    assert.deepEqual(childReqs1.of("child-s", RIG.id), []);
    assert.deepEqual(childReqs1.ofRig(WS, RIG.id), []);
    assert.deepEqual(childReqs1.undelivered(WS, RIG.id), []);
    assert.deepEqual(childReqs1.openOf("child-s", RIG.id), []);
    const stored = childReqs1.get("rq-early-rel");
    assert.equal(stored?.status, "ended");
    assert.ok(typeof stored?.why === "string" && stored.why.length > 0);
    assert.equal(stored?.delivered, false);

    // Reopen child DB (simulating restart before delayed grant arrives).
    await childReqs1.close();
    db1.close();

    const db2 = new DatabaseSync(dbPath);
    const childReqs2 = new RigRequests({
      db: db2, hub: makeHub(sessions, told, cards), home: () => WS, self: () => CHILD,
      title: () => "child", now: () => now,
      bring: async () => { bringCalls += 1; return { until: secs + 3600 }; },
      release: () => {},
      told: (r) => void toldHook.push(r),
    });
    assert.deepEqual(childReqs2.ofRig(WS, RIG.id), []);
    assert.deepEqual(childReqs2.undelivered(WS, RIG.id), []);

    // Delayed rig.delegate.grant arrives -> adopt rejects with permanent Refused (never calls bring).
    await assert.rejects(
      () => childReqs2.adopt({
        id: "rq-early-rel", ws: WS, session: "child-s", chat: "CHAT/child-s", rig: RIG.id, rigName: RIG.name,
        owner: RIG.owner, ownerEmail: RIG.owner_email, reason: "late", timeout, at: secs, title: "Child",
        by: "lee@example.com", signed,
      }),
      (err: unknown) => err instanceof Refused && /already released/.test(err.message) && !isTransientRigRefusal(err.message),
    );
    assert.equal(bringCalls, 0);
    await childReqs2.close();
    db2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cross-station done fallback: transient error queues delegate.release while permanent PeerRefused is not classified transient", () => {
  const db = new DatabaseSync(":memory:");
  const asked: { rig: string; method: string }[] = [];
  const failed: [string, string][] = [];
  const outbox = new RigOutbox(
    db,
    async (rig, req) => {
      asked.push({ rig, method: String(req.method) });
      throw new Error("peer offline");
    },
    (ws, rig) => void failed.push([ws, rig]),
  );

  // Permanent refusal from child station (e.g. authorization mismatch) is NOT transient.
  const perm = new PeerRefused("this station is not the parent station of this child chat");
  assert.equal(isTransientRigRefusal(perm.message), false);
  assert.equal(isTransientRigRefusal("devices unavailable"), true);

  // Untracked fallback path queues raw delegate.release without marking hasEnd.
  outbox.queue(WS, CHILD, "delegate.release", { session: "child-s", rig: RIG.id } as unknown as Json);
  assert.equal(outbox.has(WS, CHILD), true);
  assert.equal(outbox.hasEnd(WS, CHILD), false);
  assert.deepEqual(outbox.workspacesFor(CHILD), [WS]);
  db.close();
});

test("handleDelegateReleaseRpc rejects >128 ids permanently and maps child persistence failures to transient PeerRefused so parent outbox retains row", async () => {
  const childDb = new DatabaseSync(":memory:");
  const childReqs = new RigRequests({
    db: childDb,
    hub: makeHub(new Map([["child-s", { ws: WS }]]), [], []),
    home: () => WS,
    self: () => CHILD,
    title: () => "child",
    now: () => 1_800_000_000_000,
    bring: async () => ({ until: 1_800_003_600 }),
    release: () => {},
  });
  const longId = "a".repeat(129);
  assert.throws(
    () => handleDelegateReleaseRpc(childReqs, WS, "child-s", { request: longId, rig: RIG.id }),
    (err: unknown) => err instanceof PeerRefused && err.message === "invalid request id" && !isTransientRigRefusal(err.message),
  );
  assert.throws(
    () => handleDelegateReleaseRpc(childReqs, WS, "child-s", { request: "rq-ok", rig: longId }),
    (err: unknown) => err instanceof PeerRefused && err.message === "invalid rig id" && !isTransientRigRefusal(err.message),
  );

  // Trigger a real SQLite persistence error on the child station during tombstone insert.
  childDb.exec("CREATE TRIGGER fail_rr BEFORE INSERT ON rig_requests BEGIN SELECT RAISE(ABORT, 'disk full'); END;");
  let childErr: unknown = null;
  try {
    handleDelegateReleaseRpc(childReqs, WS, "child-s", { request: "rq-disk-full", rig: RIG.id });
  } catch (e) {
    childErr = e;
  }
  assert.ok(childErr instanceof PeerRefused, "persistence error mapped to PeerRefused");
  assert.equal(childErr.message, "station busy");
  assert.equal(isTransientRigRefusal(childErr.message), true);

  // Feed that exact child PeerRefused to parent RigOutbox.flush -> row MUST be retained and carry scheduled.
  const parentDb = new DatabaseSync(":memory:");
  const failed: [string, string][] = [];
  const parentOutbox = new RigOutbox(
    parentDb,
    async () => { throw childErr; },
    (ws, rig) => void failed.push([ws, rig]),
  );
  parentOutbox.queue(WS, CHILD, "delegate.release", { session: "child-s", rig: RIG.id, request: "rq-disk-full" } as unknown as Json);
  const ok = await parentOutbox.flush(WS, CHILD);
  assert.equal(ok, false);
  assert.equal(parentOutbox.has(WS, CHILD), true, "parent outbox must retain delegate.release row on child persistence failure");
  assert.deepEqual(failed, [[WS, CHILD]]);

  await childReqs.close();
  childDb.close();
  parentDb.close();
});
