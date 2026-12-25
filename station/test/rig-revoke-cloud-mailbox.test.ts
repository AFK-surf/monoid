// Zero-sleep tests for Station A's durable `RigCloudRevokes` queue, `RigGrants.revSeq` persistence,
// and Rig's cloud revocation mailbox live push / gap resync / paginated batch catch-up.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { entryHash, signedBytes as lockSignedBytes, type Entry } from "../../shared/lock.ts";
import { latest, signedBytes as rigSignedBytes, TIMEOUT_MAX, type GrantBody, type Kind, type RevokeBody, type Signed, type Timeout } from "../../shared/rig-form.ts";
import { Cloud, writeState } from "../src/cloud/state.ts";
import { PeerBus } from "../src/mesh/bus.ts";
import { Fibers } from "../src/ops/fibers.ts";
import { RigGrants } from "../src/rig/grants.ts";
import { Rig } from "../src/rig/module.ts";
import { RigCloudRevokes } from "../src/rigs/cloud-revokes.ts";
import type { Json } from "../src/store/store.ts";
import { settle, testClock } from "./hub-fakes.ts";

const WS = "01WORKSPACE";
const RIG = "aa".repeat(32);
const STATION = "bb".repeat(32);
const START = 1_800_000_000_000;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest();

function ed() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const rawHex = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
  return { hex: rawHex, id: `ed25519:${rawHex}`, sign: (bytes: Uint8Array) => nodeSign(null, bytes, privateKey).toString("hex") };
}
type EdKey = ReturnType<typeof ed>;

function person(sub: string) {
  const first = ed();
  const chain: Entry[] = [];
  const add = (kind: string, body: unknown, by: EdKey = first) => {
    const last = chain[chain.length - 1];
    const e = { v: 1, ws: `person:${sub}`, seq: chain.length, prev: last ? entryHash(last) : null, at: 1000, kind, body } as Omit<Entry, "sig">;
    chain.push({ ...e, sig: { key: by.id, alg: "Ed25519", sig: by.sign(lockSignedBytes(entryHash(e as Entry))) } } as Entry);
  };
  add("genesis", { sub, device: { key: first.id, id: ed().hex, label: "first" } }, first);
  const says = <B>(kind: Kind, body: B, by: EdKey = first) => ({ body, sig: { key: by.id, sig: by.sign(rigSignedBytes(kind, body, sha256)) } });
  return { sub, first, chain, add, says, genesis: () => entryHash(chain[0]!) };
}

test("RigCloudRevokes persists across restart, replays on open, retries transient & ACK timeout, deletes permanent & expired", async () => {
  const clock = testClock();
  await clock.adjust(START);
  const fibers = new Fibers("cloud-revokes", clock.clock);
  const dir = mkdtempSync(join(tmpdir(), "sf-cloud-rev-"));
  const dbPath = join(dir, "test.db");
  const owner = person("pat");
  const nowSec = () => Math.floor(fibers.now() / 1000);
  const mkRev = (req: string, at = nowSec()): Signed<RevokeBody> =>
    owner.says("revoke", { v: 1, sub: "pat", ws: WS, rig: RIG, request: req, at });

  const db1 = new DatabaseSync(dbPath);
  const q1 = new RigCloudRevokes({ db: db1, after: (ms, f) => fibers.after(ms, f), now: () => fibers.now() });

  // Queue while presence socket is offline -> persisted in SQLite.
  q1.queue(WS, RIG, "rq-ok", mkRev("rq-ok"));
  q1.queue(WS, RIG, "rq-perm", mkRev("rq-perm"));
  q1.queue(WS, RIG, "rq-retry", mkRev("rq-retry"));
  assert.equal(q1.pendingCount(), 3);
  q1.close();
  db1.close();

  // Reopen DB (restart) and connect presence socket -> all 3 replayed.
  const db2 = new DatabaseSync(dbPath);
  const q2 = new RigCloudRevokes({ db: db2, after: (ms, f) => fibers.after(ms, f), now: () => fibers.now() });
  assert.equal(q2.pendingCount(), 3);
  const sent: any[] = [];
  q2.onOpen((frame) => {
    sent.push(frame);
    return true;
  });
  assert.deepEqual(sent.map((f) => f.signed.body.request), ["rq-ok", "rq-perm", "rq-retry"]);

  // ok:true and retryable:false delete their rows immediately; retryable:true keeps row & schedules retry.
  q2.onAck({ type: "rig_revoke.put.ack", workspace: WS, rig: RIG, request: "rq-ok", ok: true, seq: 1 });
  q2.onAck({ type: "rig_revoke.put.ack", workspace: WS, rig: RIG, request: "rq-perm", ok: false, error: "unauthorized", retryable: false });
  q2.onAck({ type: "rig_revoke.put.ack", workspace: WS, rig: RIG, request: "rq-retry", ok: false, error: "mailbox_full", retryable: true });
  assert.equal(q2.pendingCount(), 1);

  // Advance clock by 5s (CARRY_RETRY_MS[0]) -> rq-retry is resent.
  sent.length = 0;
  await clock.adjust(5_000);
  await settle(3);
  assert.deepEqual(sent.map((f) => f.signed.body.request), ["rq-retry"]);

  // No ACK arrives -> after 15s ACK timeout + 10s backoff (CARRY_RETRY_MS[1]), rq-retry is resent again.
  sent.length = 0;
  await clock.adjust(15_000);
  await settle(3);
  assert.equal(sent.length, 0);
  await clock.adjust(10_000);
  await settle(3);
  assert.deepEqual(sent.map((f) => f.signed.body.request), ["rq-retry"]);

  // Advance past 1 hour (3_600_000 ms) of continuous transient rejections -> still retries at 60s cap (no 1h cutoff).
  for (let i = 0; i < 65; i++) {
    q2.onAck({ type: "rig_revoke.put.ack", workspace: WS, rig: RIG, request: "rq-retry", ok: false, error: "mailbox_full", retryable: true });
    sent.length = 0;
    await clock.adjust(60_000);
    await settle(2);
    assert.equal(sent.length, 1, `retry #${i + 1} after >1h must still fire`);
  }

  // Disconnect clears timers; reconnect replays; once expired past TIMEOUT_MAX + 3600s, row is pruned without sending.
  q2.onClose();
  sent.length = 0;
  await clock.adjust((TIMEOUT_MAX + 3600 + 10) * 1000);
  await settle(3);
  q2.onOpen((frame) => {
    sent.push(frame);
    return true;
  });
  assert.equal(sent.length, 0);
  assert.equal(q2.pendingCount(), 0);

  q2.close();
  await fibers.close();
  db2.close();
  rmSync(dir, { recursive: true, force: true });
});

test("RigGrants persists revSeq across reload and rolls back on write error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-rig-revseq-"));
  const clock = testClock();
  await clock.adjust(START);
  const fibers = new Fibers("rig-revseq", clock.clock);
  const owner = person("pat");
  const mk = () =>
    new RigGrants({
      path: join(dir, "grants.json"),
      selfFor: (ws) => (ws === WS ? { id: RIG, workspace: WS, owner: "pat", person: owner.genesis() } : null),
      workspaces: () => [{ id: RIG, workspace: WS, owner: "pat", person: owner.genesis() }],
      busy: () => false,
      stop: () => {},
      running: () => [],
      ended: () => {},
      changed: () => {},
      cut: () => {},
      fibers,
    });

  const g1 = mk();
  assert.equal(g1.revSeq(), 0);
  assert.equal(await g1.advanceRevSeq(7), true);
  assert.equal(g1.revSeq(), 7);
  // Monotonic: lower seq does not regress.
  assert.equal(await g1.advanceRevSeq(3), true);
  assert.equal(g1.revSeq(), 7);
  await g1.close();

  const g2 = mk();
  assert.equal(g2.revSeq(), 7);
  await g2.close();

  // Unwritable path (parent is a regular file -> ENOTDIR even under root) rolls back in-memory revSeq,
  // including concurrent advanceRevSeq(1) -> advanceRevSeq(2) failing in sequence.
  const badDir = mkdtempSync(join(tmpdir(), "sf-rig-ro-"));
  const blocker = join(badDir, "not-a-dir");
  writeFileSync(blocker, "x");
  const g3 = new RigGrants({
    path: join(blocker, "grants.json"),
    selfFor: (ws) => (ws === WS ? { id: RIG, workspace: WS, owner: "pat", person: owner.genesis() } : null),
    workspaces: () => [{ id: RIG, workspace: WS, owner: "pat", person: owner.genesis() }],
    busy: () => false,
    stop: () => {},
    running: () => [],
    ended: () => {},
    changed: () => {},
    cut: () => {},
    fibers,
  });
  try {
    const [ok1, ok2] = await Promise.all([g3.advanceRevSeq(1), g3.advanceRevSeq(2)]);
    assert.equal(ok1, false);
    assert.equal(ok2, false);
    await g3.written();
    await settle(3);
    assert.equal(g3.revSeq(), 0);
  } finally {
    await g3.close();
    await fibers.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(badDir, { recursive: true, force: true });
  }
});

test("Rig cloud mailbox syncs on open, revokes active grant & stops task on live push, resyncs on gap, paginates batches, and skips expired gaps", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-rig-cloud-"));
  const clock = testClock();
  await clock.adjust(START);
  const fibers = new Fibers("rig-cloud-mod", clock.clock);
  const owner = person("pat");

  writeState(dir, {
    origin: "https://relay.example",
    station: RIG,
    workspace: WS,
    workspace_name: "Home",
    name: "build-box",
    relay_url: "https://relay.example",
    relay_urls: ["https://relay.example"],
    grant_keys: [],
    peers: [],
    revocations: [],
    rig: { owner: "pat", owner_email: "pat@example.com", owner_name: "Pat", person: owner.genesis() },
  });
  const cloud = new Cloud(dir);
  const bus = new PeerBus({ sleep: async () => {} });
  const busy = new Set<string>();
  const stopped: string[] = [];
  const rig = new Rig({
    data: dir,
    cloud,
    bus,
    busy: (ws, st, sess) => busy.has(`${ws}/${st}/${sess}`),
    stop: (_ws, st, sess) => {
      stopped.push(`${st}/${sess}`);
      busy.delete(`${WS}/${st}/${sess}`);
    },
    running: () => [...busy].map((k) => {
      const [workspace, station, session] = k.split("/");
      return { workspace: workspace!, station: station!, session: session! };
    }),
    fibers,
  });

  const nowSec = () => Math.floor(fibers.now() / 1000);
  const mkGrant = (req: string, sess: string, timeout: Timeout = { kind: "fixed", seconds: 3600 }): Signed<GrantBody> => {
    const at = nowSec();
    return owner.says("grant", {
      v: 1, sub: "pat", ws: WS, rig: RIG, station: STATION, session: sess, chat: `CHAT/${sess}`,
      request: req, title: sess, by: "lee@example.com", timeout, at, exp: latest(at, timeout),
    });
  };
  const mkRev = (req: string): Signed<RevokeBody> =>
    owner.says("revoke", { v: 1, sub: "pat", ws: WS, rig: RIG, request: req, at: nowSec() });

  // Grant three sessions and mark s1 running.
  rig.grants.grant(WS, STATION, mkGrant("rq-1", "s1"), owner.chain);
  rig.grants.grant(WS, STATION, mkGrant("rq-2", "s2"), null);
  rig.grants.grant(WS, STATION, mkGrant("rq-3", "s3"), null);
  busy.add(`${WS}/${STATION}/s1`);
  assert.equal(rig.grants.refusal(WS, STATION, "s1"), null);

  // Presence opens -> Rig sends rig_revoke.sync { after: 0 }.
  const sent: Json[] = [];
  const send = (frame: Json) => {
    sent.push(frame);
    return true;
  };
  cloud.rigRevokeReceiver!.onOpen(send);
  assert.deepEqual(sent, [{ type: "rig_revoke.sync", after: 0 }]);
  // Complete initial cold-start full sync handshake (P2-1 keeps full sync active until batch arrives).
  cloud.rigRevokeReceiver!.onFrame({ type: "rig_revoke.batch", after: 0, head_seq: 0, more: false, entries: [] }, send);
  await rig.cloudRevokeSettled();

  // 1. Live push seq=1 (cur=0 -> cur+1) revokes rq-1, stops s1, advances revSeq to 1.
  sent.length = 0;
  cloud.rigRevokeReceiver!.onFrame({ type: "rig_revoke", seq: 1, head_seq: 1, workspace: WS, signed: mkRev("rq-1") }, send);
  await rig.cloudRevokeSettled();
  assert.notEqual(rig.grants.refusal(WS, STATION, "s1"), null);
  assert.deepEqual(stopped, [`${STATION}/s1`]);
  assert.equal(rig.grants.revSeq(), 1);
  assert.equal(sent.length, 0);

  // 2. Gap live push seq=3 (expected 2) applies rq-3 AND asks rig_revoke.sync { after: 1 } without skipping seq 2.
  cloud.rigRevokeReceiver!.onFrame({ type: "rig_revoke", seq: 3, head_seq: 3, workspace: WS, signed: mkRev("rq-3") }, send);
  await rig.cloudRevokeSettled();
  assert.notEqual(rig.grants.refusal(WS, STATION, "s3"), null);
  assert.equal(rig.grants.revSeq(), 1);
  assert.deepEqual(sent, [{ type: "rig_revoke.sync", after: 1 }]);

  // 3. Paginated batch catch-up: page 1 (more: true) advances revSeq to 2 and requests after: 2; page 2 advances to head_seq=10 (expired gap).
  sent.length = 0;
  cloud.rigRevokeReceiver!.onFrame({
    type: "rig_revoke.batch",
    after: 1,
    head_seq: 10,
    more: true,
    entries: [{ seq: 2, workspace: WS, signed: mkRev("rq-2") }],
  }, send);
  await rig.cloudRevokeSettled();
  assert.notEqual(rig.grants.refusal(WS, STATION, "s2"), null);
  assert.equal(rig.grants.revSeq(), 2);
  assert.deepEqual(sent, [{ type: "rig_revoke.sync", after: 2 }]);

  sent.length = 0;
  cloud.rigRevokeReceiver!.onFrame({
    type: "rig_revoke.batch",
    after: 2,
    head_seq: 10,
    more: false,
    entries: [],
  }, send);
  await rig.cloudRevokeSettled();
  assert.equal(rig.grants.revSeq(), 10);
  assert.equal(sent.length, 0);

  await rig.close();
  await fibers.close();
  rmSync(dir, { recursive: true, force: true });
});

test("Rig multi-workspace late join forces after:0 and paginates after:64 (never skipping 65..100), and unregistered live push does not advance revSeq", async () => {
  const WS2 = "02WORKSPACE";
  const dir = mkdtempSync(join(tmpdir(), "sf-rig-multiws-"));
  const clock = testClock();
  await clock.adjust(START);
  const fibers = new Fibers("rig-cloud-multiws", clock.clock);
  const owner = person("pat");

  writeState(dir, {
    origin: "https://relay.example",
    station: RIG,
    workspace: WS,
    workspace_name: "Home",
    name: "build-box",
    relay_url: "https://relay.example",
    relay_urls: ["https://relay.example"],
    grant_keys: [],
    peers: [],
    revocations: [],
    rig: { owner: "pat", owner_email: "pat@example.com", owner_name: "Pat", person: owner.genesis() },
  });
  const cloud = new Cloud(dir);
  const bus = new PeerBus({ sleep: async () => {} });
  const rig = new Rig({
    data: dir,
    cloud,
    bus,
    busy: () => false,
    stop: () => {},
    running: () => [],
    fibers,
  });

  const nowSec = () => Math.floor(fibers.now() / 1000);
  const mkGrant = (ws: string, req: string, sess: string): Signed<GrantBody> => {
    const at = nowSec();
    const timeout: Timeout = { kind: "fixed", seconds: 3600 };
    return owner.says("grant", {
      v: 1, sub: "pat", ws, rig: RIG, station: STATION, session: sess, chat: `CHAT/${sess}`,
      request: req, title: sess, by: "lee@example.com", timeout, at, exp: latest(at, timeout),
    });
  };
  const mkRev = (ws: string, req: string): Signed<RevokeBody> =>
    owner.says("revoke", { v: 1, sub: "pat", ws, rig: RIG, request: req, at: nowSec() });

  const sent: Json[] = [];
  const send = (frame: Json) => {
    sent.push(frame);
    return true;
  };
  cloud.rigRevokeReceiver!.onOpen(send);
  assert.deepEqual(sent, [{ type: "rig_revoke.sync", after: 0 }]);

  // Advance WS1 revSeq to 100.
  sent.length = 0;
  cloud.rigRevokeReceiver!.onFrame({ type: "rig_revoke.batch", after: 0, head_seq: 100, more: false, entries: [] }, send);
  await rig.cloudRevokeSettled();
  assert.equal(rig.grants.revSeq(), 100);

  // Live push seq=101 for unregistered WS2 must NOT advance revSeq.
  cloud.rigRevokeReceiver!.onFrame({ type: "rig_revoke", seq: 101, head_seq: 101, workspace: WS2, signed: mkRev(WS2, "rq-ws2-live") }, send);
  await rig.cloudRevokeSettled();
  assert.equal(rig.grants.revSeq(), 100);

  // Now WS2 joins -> cloud.update fires listen -> Rig MUST send rig_revoke.sync { after: 0 }.
  sent.length = 0;
  cloud.update((st) => {
    st.joined = [
      {
        workspace: WS2,
        workspace_name: "Second",
        name: "build-box",
        peers: [],
        revocations: [],
        rig: { owner: "pat", owner_email: "pat@example.com", owner_name: "Pat", person: owner.genesis() },
      },
    ];
  });
  assert.deepEqual(sent, [{ type: "rig_revoke.sync", after: 0 }]);

  // Install a grant on WS2 that will be revoked at seq=70 (between 65 and 100).
  rig.grants.grant(WS2, STATION, mkGrant(WS2, "rq-ws2-70", "s-ws2"), owner.chain);
  assert.equal(rig.grants.refusal(WS2, STATION, "s-ws2"), null);

  // Page 1 returns seq 1..64 with more:true -> next request MUST be after:64 (NEVER after:100!).
  sent.length = 0;
  cloud.rigRevokeReceiver!.onFrame({
    type: "rig_revoke.batch",
    after: 0,
    head_seq: 101,
    more: true,
    entries: [{ seq: 64, workspace: WS, signed: mkRev(WS, "rq-ws1-64") }],
  }, send);
  await rig.cloudRevokeSettled();
  assert.deepEqual(sent, [{ type: "rig_revoke.sync", after: 64 }]);

  // Page 2 returns seq 70 for WS2 with more:false -> WS2 grant is revoked and revSeq advances to 101.
  sent.length = 0;
  cloud.rigRevokeReceiver!.onFrame({
    type: "rig_revoke.batch",
    after: 64,
    head_seq: 101,
    more: false,
    entries: [{ seq: 70, workspace: WS2, signed: mkRev(WS2, "rq-ws2-70") }],
  }, send);
  await rig.cloudRevokeSettled();
  assert.notEqual(rig.grants.refusal(WS2, STATION, "s-ws2"), null);
  assert.equal(rig.grants.revSeq(), 101);
  assert.equal(sent.length, 0);

  // Join WS3 while offline -> reconnect must force after:0.
  const WS3 = "03WORKSPACE";
  cloud.rigRevokeReceiver!.onClose();
  cloud.update((st) => {
    st.joined = [
      ...(st.joined ?? []),
      {
        workspace: WS3,
        workspace_name: "Third",
        name: "build-box",
        peers: [],
        revocations: [],
        rig: { owner: "pat", owner_email: "pat@example.com", owner_name: "Pat", person: owner.genesis() },
      },
    ];
  });
  sent.length = 0;
  cloud.rigRevokeReceiver!.onOpen(send);
  assert.deepEqual(sent, [{ type: "rig_revoke.sync", after: 0 }]);

  await rig.close();
  await fibers.close();
  rmSync(dir, { recursive: true, force: true });
});

test("Rig cloud mailbox write failure does not advance revSeq or pull next page, and retries on send=false / write error / 15s sync timeout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-rig-iofail-"));
  const clock = testClock();
  await clock.adjust(START);
  const fibers = new Fibers("rig-cloud-iofail", clock.clock);
  const owner = person("pat");

  writeState(dir, {
    origin: "https://relay.example",
    station: RIG,
    workspace: WS,
    workspace_name: "Home",
    name: "build-box",
    relay_url: "https://relay.example",
    relay_urls: ["https://relay.example"],
    grant_keys: [],
    peers: [],
    revocations: [],
    rig: { owner: "pat", owner_email: "pat@example.com", owner_name: "Pat", person: owner.genesis() },
  });
  // Block `<dir>/rig` with a regular file so every PrivateFile write to `<dir>/rig/grants.json` fails with ENOTDIR (even as root).
  writeFileSync(join(dir, "rig"), "not-a-dir");

  const cloud = new Cloud(dir);
  const bus = new PeerBus({ sleep: async () => {} });
  const rig = new Rig({
    data: dir,
    cloud,
    bus,
    busy: () => false,
    stop: () => {},
    running: () => [],
    fibers,
  });

  const nowSec = () => Math.floor(fibers.now() / 1000);
  const mkRev = (req: string): Signed<RevokeBody> =>
    owner.says("revoke", { v: 1, sub: "pat", ws: WS, rig: RIG, request: req, at: nowSec() });

  // 1. send returning false on open schedules backoff retry (5s).
  const sent: Json[] = [];
  let allowSend = false;
  const send = (frame: Json) => {
    if (!allowSend) return false;
    sent.push(frame);
    return true;
  };
  cloud.rigRevokeReceiver!.onOpen(send);
  assert.equal(sent.length, 0);
  allowSend = true;
  await clock.adjust(5_000);
  await settle(3);
  assert.deepEqual(sent, [{ type: "rig_revoke.sync", after: 0 }]);

  // 2. No batch arrives within 15s -> sync timeout schedules backoff retry (5s) -> resends after:0.
  sent.length = 0;
  await clock.adjust(15_000);
  await settle(3);
  assert.equal(sent.length, 0);
  await clock.adjust(5_000);
  await settle(3);
  assert.deepEqual(sent, [{ type: "rig_revoke.sync", after: 0 }]);

  // 3. Batch arrives while grants.json write fails (ENOTDIR) -> MUST NOT advance revSeq and MUST NOT pull next page immediately,
  //    and schedules a backoff retry from after:0.
  sent.length = 0;
  cloud.rigRevokeReceiver!.onFrame({
    type: "rig_revoke.batch",
    after: 0,
    head_seq: 5,
    more: true,
    entries: [{ seq: 1, workspace: WS, signed: mkRev("rq-1"), chain: owner.chain }],
  }, send);
  await rig.cloudRevokeSettled();
  assert.equal(rig.grants.revSeq(), 0);
  assert.equal(sent.length, 0);

  await clock.adjust(5_000);
  await settle(3);
  assert.deepEqual(sent, [{ type: "rig_revoke.sync", after: 0 }]);

  await rig.close();
  await fibers.close();
  rmSync(dir, { recursive: true, force: true });
});

test("Rig full sync after:0 is not hijacked by gap live push or write failure during send=false retry or in-flight pagination", async () => {
  const WS2 = "02WORKSPACE";
  const dir = mkdtempSync(join(tmpdir(), "sf-rig-fullsync-guard-"));
  const clock = testClock();
  await clock.adjust(START);
  const fibers = new Fibers("rig-cloud-fullsync-guard", clock.clock);
  const owner = person("pat");

  writeState(dir, {
    origin: "https://relay.example",
    station: RIG,
    workspace: WS,
    workspace_name: "Home",
    name: "build-box",
    relay_url: "https://relay.example",
    relay_urls: ["https://relay.example"],
    grant_keys: [],
    peers: [],
    revocations: [],
    rig: { owner: "pat", owner_email: "pat@example.com", owner_name: "Pat", person: owner.genesis() },
  });
  const cloud = new Cloud(dir);
  const bus = new PeerBus({ sleep: async () => {} });
  const rig = new Rig({
    data: dir,
    cloud,
    bus,
    busy: () => false,
    stop: () => {},
    running: () => [],
    fibers,
  });

  const nowSec = () => Math.floor(fibers.now() / 1000);
  const mkGrant = (ws: string, req: string, sess: string): Signed<GrantBody> => {
    const at = nowSec();
    const timeout: Timeout = { kind: "fixed", seconds: 3600 };
    return owner.says("grant", {
      v: 1, sub: "pat", ws, rig: RIG, station: STATION, session: sess, chat: `CHAT/${sess}`,
      request: req, title: sess, by: "lee@example.com", timeout, at, exp: latest(at, timeout),
    });
  };
  const mkRev = (ws: string, req: string): Signed<RevokeBody> =>
    owner.says("revoke", { v: 1, sub: "pat", ws, rig: RIG, request: req, at: nowSec() });

  const sent: Json[] = [];
  let allowSend = true;
  const send = (frame: Json) => {
    if (!allowSend) return false;
    sent.push(frame);
    return true;
  };
  cloud.rigRevokeReceiver!.onOpen(send);
  cloud.rigRevokeReceiver!.onFrame({ type: "rig_revoke.batch", after: 0, head_seq: 100, more: false, entries: [] }, send);
  await rig.cloudRevokeSettled();
  assert.equal(rig.grants.revSeq(), 100);

  // 1. Join WS2 while send() returns false -> arms full sync retry (after: 0, full: true).
  sent.length = 0;
  allowSend = false;
  cloud.update((st) => {
    st.joined = [
      {
        workspace: WS2,
        workspace_name: "Second",
        name: "build-box",
        peers: [],
        revocations: [],
        rig: { owner: "pat", owner_email: "pat@example.com", owner_name: "Pat", person: owner.genesis() },
      },
    ];
  });
  rig.grants.grant(WS2, STATION, mkGrant(WS2, "rq-ws2-70", "s-ws2"), owner.chain);
  assert.equal(sent.length, 0);

  // During the send=false retry window, a gap live push AND a write failure must NOT hijack the pending after:0 retry to after:100.
  allowSend = true;
  const origSaveNow = rig.grants.saveNow.bind(rig.grants);
  let failSave = true;
  rig.grants.saveNow = () => (failSave ? Promise.resolve(false) : origSaveNow());
  cloud.rigRevokeReceiver!.onFrame({ type: "rig_revoke", seq: 101, head_seq: 101, workspace: WS, signed: mkRev(WS, "rq-iofail"), chain: owner.chain }, send);
  await rig.cloudRevokeSettled();
  failSave = false;
  cloud.rigRevokeReceiver!.onFrame({ type: "rig_revoke", seq: 105, head_seq: 105, workspace: WS, signed: mkRev(WS, "rq-gap1"), chain: owner.chain }, send);
  await rig.cloudRevokeSettled();
  assert.deepEqual(sent, [], "neither io failure nor gap push hijacked pending after:0 retry");

  // Retry fires after 5s and MUST send after: 0.
  await clock.adjust(5_000);
  await settle(3);
  assert.deepEqual(sent, [{ type: "rig_revoke.sync", after: 0 }]);

  // 2. While after:0 is in flight, a gap live push, write failure, and stray batch(after:100, more:false) must NOT hijack or clear needs_full_sync.
  sent.length = 0;
  failSave = true;
  cloud.rigRevokeReceiver!.onFrame({ type: "rig_revoke", seq: 106, head_seq: 106, workspace: WS, signed: mkRev(WS, "rq-iofail2"), chain: owner.chain }, send);
  await rig.cloudRevokeSettled();
  failSave = false;
  cloud.rigRevokeReceiver!.onFrame({ type: "rig_revoke", seq: 107, head_seq: 107, workspace: WS, signed: mkRev(WS, "rq-gap2"), chain: owner.chain }, send);
  await rig.cloudRevokeSettled();
  cloud.rigRevokeReceiver!.onFrame({ type: "rig_revoke.batch", after: 100, head_seq: 107, more: false, entries: [] }, send);
  await rig.cloudRevokeSettled();
  assert.deepEqual(sent, [], "in-flight after:0 was not overwritten");

  // Completing the real after:0 -> after:64 -> more:false chain revokes WS2 and clears needsFullCloudSync.
  cloud.rigRevokeReceiver!.onFrame({
    type: "rig_revoke.batch",
    after: 0,
    head_seq: 107,
    more: true,
    entries: [{ seq: 64, workspace: WS, signed: mkRev(WS, "rq-64"), chain: owner.chain }],
  }, send);
  await rig.cloudRevokeSettled();
  assert.deepEqual(sent, [{ type: "rig_revoke.sync", after: 64 }]);

  sent.length = 0;
  cloud.rigRevokeReceiver!.onFrame({
    type: "rig_revoke.batch",
    after: 64,
    head_seq: 107,
    more: false,
    entries: [{ seq: 70, workspace: WS2, signed: mkRev(WS2, "rq-ws2-70"), chain: owner.chain }],
  }, send);
  await rig.cloudRevokeSettled();
  assert.notEqual(rig.grants.refusal(WS2, STATION, "s-ws2"), null);
  assert.equal(rig.grants.revSeq(), 107);

  // Reconnect in the same process with no new workspace now sends incremental after:107.
  sent.length = 0;
  cloud.rigRevokeReceiver!.onClose();
  cloud.rigRevokeReceiver!.onOpen(send);
  assert.deepEqual(sent, [{ type: "rig_revoke.sync", after: 107 }]);

  await rig.close();
  await fibers.close();
  rmSync(dir, { recursive: true, force: true });
});

test("Rig restart with persisted revSeq=100 and offline-joined WS2 sends after:0 on first open, then incremental on reconnect", async () => {
  const WS2 = "02WORKSPACE";
  const dir = mkdtempSync(join(tmpdir(), "sf-rig-restart-sync-"));
  const clock = testClock();
  await clock.adjust(START);
  const fibers = new Fibers("rig-cloud-restart", clock.clock);
  const owner = person("pat");

  writeState(dir, {
    origin: "https://relay.example",
    station: RIG,
    workspace: WS,
    workspace_name: "Home",
    name: "build-box",
    relay_url: "https://relay.example",
    relay_urls: ["https://relay.example"],
    grant_keys: [],
    peers: [],
    revocations: [],
    rig: { owner: "pat", owner_email: "pat@example.com", owner_name: "Pat", person: owner.genesis() },
  });

  const nowSec = () => Math.floor(fibers.now() / 1000);
  const mkGrant = (ws: string, req: string, sess: string): Signed<GrantBody> => {
    const at = nowSec();
    const timeout: Timeout = { kind: "fixed", seconds: 3600 };
    return owner.says("grant", {
      v: 1, sub: "pat", ws, rig: RIG, station: STATION, session: sess, chat: `CHAT/${sess}`,
      request: req, title: sess, by: "lee@example.com", timeout, at, exp: latest(at, timeout),
    });
  };
  const mkRev = (ws: string, req: string): Signed<RevokeBody> =>
    owner.says("revoke", { v: 1, sub: "pat", ws, rig: RIG, request: req, at: nowSec() });

  // Process 1: advance revSeq to 100 and persist to grants.json, then shut down.
  const cloud1 = new Cloud(dir);
  const rig1 = new Rig({ data: dir, cloud: cloud1, bus: new PeerBus({ sleep: async () => {} }), busy: () => false, stop: () => {}, running: () => [], fibers });
  assert.equal(await rig1.grants.advanceRevSeq(100), true);
  await rig1.close();

  // Offline join of WS2 persisted into cloud.json before process 2 starts.
  writeState(dir, {
    origin: "https://relay.example",
    station: RIG,
    workspace: WS,
    workspace_name: "Home",
    name: "build-box",
    relay_url: "https://relay.example",
    relay_urls: ["https://relay.example"],
    grant_keys: [],
    peers: [],
    revocations: [],
    rig: { owner: "pat", owner_email: "pat@example.com", owner_name: "Pat", person: owner.genesis() },
    joined: [
      {
        workspace: WS2,
        workspace_name: "Second",
        name: "build-box",
        peers: [],
        revocations: [],
        rig: { owner: "pat", owner_email: "pat@example.com", owner_name: "Pat", person: owner.genesis() },
      },
    ],
  });

  // Process 2: fresh Rig instance loads revSeq=100 from disk; first open MUST send after:0.
  const cloud2 = new Cloud(dir);
  const rig2 = new Rig({ data: dir, cloud: cloud2, bus: new PeerBus({ sleep: async () => {} }), busy: () => false, stop: () => {}, running: () => [], fibers });
  assert.equal(rig2.grants.revSeq(), 100);
  rig2.grants.grant(WS2, STATION, mkGrant(WS2, "rq-ws2-50", "s-ws2"), owner.chain);

  const sent: Json[] = [];
  const send = (frame: Json) => {
    sent.push(frame);
    return true;
  };
  cloud2.rigRevokeReceiver!.onOpen(send);
  assert.deepEqual(sent, [{ type: "rig_revoke.sync", after: 0 }]);

  // Batch delivers WS2's historical seq=50 revocation and completes full sync.
  sent.length = 0;
  cloud2.rigRevokeReceiver!.onFrame({
    type: "rig_revoke.batch",
    after: 0,
    head_seq: 100,
    more: false,
    entries: [{ seq: 50, workspace: WS2, signed: mkRev(WS2, "rq-ws2-50"), chain: owner.chain }],
  }, send);
  await rig2.cloudRevokeSettled();
  assert.notEqual(rig2.grants.refusal(WS2, STATION, "s-ws2"), null);
  assert.equal(rig2.grants.revSeq(), 100);

  // Same-process reconnect without new workspaces uses incremental after:100.
  sent.length = 0;
  cloud2.rigRevokeReceiver!.onClose();
  cloud2.rigRevokeReceiver!.onOpen(send);
  assert.deepEqual(sent, [{ type: "rig_revoke.sync", after: 100 }]);

  await rig2.close();
  await fibers.close();
  rmSync(dir, { recursive: true, force: true });
});

test("RigCloudRevokes arms only one retry timer when send() returns false across multiple queued rows, then drains all once open", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-rig-cloud-rev-single-timer-"));
  const db = new DatabaseSync(join(dir, "station.db"));
  const clock = testClock();
  await clock.adjust(START);
  const fibers = new Fibers("rig-cloud-rev-single-timer", clock.clock);
  let timersArmed = 0;
  const revokes = new RigCloudRevokes({
    db,
    after: (ms, f) => {
      timersArmed++;
      return fibers.after(ms, f);
    },
    now: () => fibers.now(),
  });
  const owner = person("pat");
  const mkRev = (req: string): Signed<RevokeBody> =>
    owner.says("revoke", { v: 1, sub: "pat", ws: WS, rig: RIG, request: req, at: Math.floor(fibers.now() / 1000) });

  for (let i = 1; i <= 5; i++) revokes.queue(WS, RIG, `rq-${i}`, mkRev(`rq-${i}`), owner.chain);
  assert.equal(revokes.pendingCount(), 5);

  const sent: string[] = [];
  let allowSend = false;
  let sendAttempts = 0;
  revokes.onOpen((frame) => {
    sendAttempts++;
    if (!allowSend) return false;
    sent.push((frame as { id: string }).id);
    return true;
  });
  assert.equal(sendAttempts, 1, "pump broke on first send()=false");
  assert.equal(timersArmed, 1, "only 1 retry timer armed for 5 backlogged rows");

  // Retry at 5s while still failing -> still 1 attempt and 1 new retry timer (total 2).
  await clock.adjust(5_000);
  await settle(2);
  assert.equal(sendAttempts, 2);
  assert.equal(timersArmed, 2);

  // Socket recovers -> next retry at +10s drains all 5 rows in order in one pump.
  allowSend = true;
  await clock.adjust(10_000);
  await settle(2);
  assert.deepEqual(sent, ["rq-1", "rq-2", "rq-3", "rq-4", "rq-5"]);

  revokes.close();
  await fibers.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
