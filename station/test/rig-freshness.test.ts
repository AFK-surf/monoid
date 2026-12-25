// Zero-sleep tests for Phase 2 rig revocation freshness enforcement, 60s sync heartbeat,
// 30s stale grace window, offline LAN mode, wall-clock backward-jump recovery, and
// peer revSeq watermark handling.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { entryHash, signedBytes as lockSignedBytes, type Entry } from "../../shared/lock.ts";
import {
  latest,
  signedBytes as rigSignedBytes,
  wellFormed,
  type GrantBody,
  type Kind,
  type SettingsBody,
  type Signed,
  type Timeout,
} from "../../shared/rig-form.ts";
import { Cloud, writeState } from "../src/cloud/state.ts";
import { PeerBus, Refused } from "../src/mesh/bus.ts";
import { Fibers } from "../src/ops/fibers.ts";
import {
  PEER_REV_CHECK_COOLDOWN_MS,
  peerRevCheckRefusal,
  REV_FRESH_MS,
  REV_HEARTBEAT_MS,
  REV_STALE_GRACE_MS,
  revStaleRefusal,
  Rig,
} from "../src/rig/module.ts";
import type { Json } from "../src/store/store.ts";
import { settle, testClock } from "./hub-fakes.ts";

const WS = "01WORKSPACE";
const RIG = "aa".repeat(32);
const STATION = "bb".repeat(32);
const OTHER_STATION = "cc".repeat(32);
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

function setupRig(clock: ReturnType<typeof testClock>, dir: string, pat: ReturnType<typeof person>, runningRef: () => { workspace: string; station: string; session: string }[], stopped: string[]) {
  writeState(dir, {
    workspace: WS,
    workspace_name: "WS",
    station: RIG,
    name: "Rig",
    origin: "https://app.still.fail",
    relay_url: "",
    relay_urls: [],
    peers: [{ id: STATION }, { id: OTHER_STATION }],
    grant_keys: [],
    revocations: [],
    rig: { owner: "pat", owner_email: "pat@example.com", owner_name: "Pat", person: pat.genesis() },
  });
  const fibers = new Fibers("rig-fresh", clock.clock);
  const cloud = new Cloud(dir, false, clock.clock);
  const bus = new PeerBus({ sleep: async () => {} });
  bus.otherwise(async (_peer, req) => ({ ok: req.method }));
  const rig = new Rig({
    data: dir,
    cloud,
    bus,
    busy: (_ws, _st, s) => runningRef().some((r) => r.session === s),
    stop: (_ws, _st, s) => {
      stopped.push(s);
    },
    running: () => [...runningRef()],
    fibers,
  });
  return { fibers, cloud, bus, rig };
}

test("shared/rig-form validates rig-wide offline flag and rejects device-level or null offline", () => {
  const pat = person("pat");
  const mk = (extra: Partial<SettingsBody>) =>
    pat.says("settings", { v: 1, sub: "pat", ws: WS, rig: RIG, open: false, seq: 1, at: 1_800_000_000, ...extra });

  assert.equal(wellFormed("settings", mk({ offline: true })), true);
  assert.equal(wellFormed("settings", mk({ offline: false })), true);
  assert.equal(wellFormed("settings", mk({ device: "dev-1", offline: true })), false);
  assert.equal(wellFormed("settings", mk({ offline: null as unknown as boolean })), false);
});

test("Rig enforces freshness, 60s sync heartbeat, dropped heartbeat retry without killing tasks, 30s grace, clock backward-jump recovery, and offline mode", async () => {
  const clock = testClock();
  await clock.adjust(START);
  const dir = mkdtempSync(join(tmpdir(), "sf-rig-fresh-"));
  const pat = person("pat");
  const stopped: string[] = [];
  let runningSessions: { workspace: string; station: string; session: string }[] = [];
  const { fibers, cloud, bus, rig } = setupRig(clock, dir, pat, () => runningSessions, stopped);
  const nowSec = () => Math.floor(fibers.now() / 1000);

  try {
    const mkGrant = (reqId: string, sess: string): Signed<GrantBody> => {
      const at = nowSec();
      const timeout: Timeout = { kind: "fixed", seconds: 3600 };
      return pat.says("grant", {
        v: 1, sub: "pat", ws: WS, rig: RIG, station: STATION, session: sess, chat: `CHAT/${sess}`,
        request: reqId, title: sess, by: "lee@example.com", timeout, at, exp: latest(at, timeout),
      });
    };
    const grantRes = await bus.handle(WS, STATION, { method: "rig.grant", signed: mkGrant("rq-1", "s1"), chain: pat.chain } as unknown as Json);
    assert.equal(grantRes.revSeq, 0);
    assert.equal(rig.described().revSeq, 0);

    // 1. Cold start (revCheckedAt == 0): new call fails closed with revStaleRefusal().
    await assert.rejects(
      () => bus.handle(WS, STATION, { method: "task.prepare", session: "s1", key: "k1" }),
      (e: unknown) => e instanceof Refused && e.message === revStaleRefusal(),
    );

    // 2. Cloud presence opens; batch missing head_seq or with more=true must NOT mark fresh.
    const sent: Json[] = [];
    const send = (f: Json) => {
      sent.push(f);
      return true;
    };
    cloud.rigRevokeReceiver!.onOpen(send);
    assert.deepEqual(sent, [{ type: "rig_revoke.sync", after: 0 }]);
    sent.length = 0;
    cloud.rigRevokeReceiver!.onFrame({ type: "rig_revoke.batch", after: 0, more: false, entries: [] }, send);
    await rig.cloudRevokeSettled();
    assert.equal(rig.grants.revCheckedAt(), 0, "batch without head_seq must not mark fresh");

    cloud.rigRevokeReceiver!.onFrame({ type: "rig_revoke.batch", after: 0, head_seq: 0, more: true, entries: [] }, send);
    await rig.cloudRevokeSettled();
    assert.equal(rig.grants.revCheckedAt(), 0, "batch with more=true must not mark fresh");

    // Authoritative batch with head_seq=0 & more=false confirms freshness.
    cloud.rigRevokeReceiver!.onFrame({ type: "rig_revoke.batch", after: 0, head_seq: 0, more: false, entries: [] }, send);
    await rig.cloudRevokeSettled();
    assert.equal(rig.grants.revCheckedAt(), fibers.now());
    assert.deepEqual(await bus.handle(WS, STATION, { method: "task.prepare", session: "s1", key: "k1" }), { ok: "task.prepare" });

    // 3. 60s heartbeat sends rig_revoke.sync(after=0); single dropped heartbeat times out at 15s,
    //    retries at +5s, and recovers WITHOUT stopping running tasks!
    runningSessions = [{ workspace: WS, station: STATION, session: "s1" }];
    sent.length = 0;
    await clock.adjust(REV_HEARTBEAT_MS);
    await settle(4);
    assert.deepEqual(sent, [{ type: "rig_revoke.sync", after: 0 }]);
    sent.length = 0;
    // Drop first heartbeat -> 15s sync timeout + 5s backoff retry -> sends another rig_revoke.sync.
    await clock.adjust(15_000 + 5_000);
    await settle(4);
    assert.deepEqual(sent, [{ type: "rig_revoke.sync", after: 0 }]);
    cloud.rigRevokeReceiver!.onFrame({ type: "rig_revoke.batch", after: 0, head_seq: 0, more: false, entries: [] }, send);
    await rig.cloudRevokeSettled();
    assert.deepEqual(stopped, [], "single dropped heartbeat must not stop running tasks");

    // 4. Connected socket whose syncs are silently blackholed past 300s:
    //    grace only arms AFTER a sync timeout while stale, then stops tasks after 30s grace.
    const confirmedAt = fibers.now();
    await clock.adjust(REV_FRESH_MS - 10_000); // 290s elapsed; heartbeats went unanswered and kept retrying
    await settle(4);
    assert.deepEqual(stopped, [], "running tasks stay alive while fresh");
    // Advance past 300s + sync timeout + 30s grace without replying -> running task stopped.
    await clock.adjust(10_000 + 15_000 + REV_STALE_GRACE_MS + 10_000);
    await settle(4);
    assert.equal(stopped.length, 1);
    assert.equal(stopped[0], "s1");
    assert.ok(fibers.now() > confirmedAt + REV_FRESH_MS);

    // Reconfirm with authoritative batch -> recovers!
    stopped.length = 0;
    cloud.rigRevokeReceiver!.onFrame({ type: "rig_revoke.batch", after: 0, head_seq: 0, more: false, entries: [] }, send);
    await rig.cloudRevokeSettled();
    assert.deepEqual(await bus.handle(WS, STATION, { method: "task.prepare", session: "s1", key: "k2" }), { ok: "task.prepare" });

    // 5. Wall-clock backward jump (>60s): stale until cloud confirms, then overwrites revCheckedAt & recovers!
    await clock.adjust(-120_000);
    await settle(4);
    await assert.rejects(
      () => bus.handle(WS, STATION, { method: "task.prepare", session: "s1", key: "k-back" }),
      (e: unknown) => e instanceof Refused && e.message === revStaleRefusal(),
    );
    cloud.rigRevokeReceiver!.onFrame({ type: "rig_revoke.batch", after: 0, head_seq: 0, more: false, entries: [] }, send);
    await rig.cloudRevokeSettled();
    assert.equal(rig.grants.revCheckedAt(), fibers.now(), "authoritative batch overwrites revCheckedAt on backward jump");
    assert.deepEqual(await bus.handle(WS, STATION, { method: "task.prepare", session: "s1", key: "k-back-ok" }), { ok: "task.prepare" });

    // 6. Disconnect -> after 300s, new call refused immediately, running task survives during 30s grace,
    //    and recovers if cloud reconnects & confirms before 30s grace expires.
    cloud.rigRevokeReceiver!.onClose();
    await clock.adjust(REV_FRESH_MS + 1);
    await settle(4);
    await assert.rejects(
      () => bus.handle(WS, STATION, { method: "task.prepare", session: "s1", key: "k3" }),
      (e: unknown) => e instanceof Refused && e.message === revStaleRefusal(),
    );
    assert.deepEqual(stopped, [], "running task must not stop immediately when entering 30s grace");

    await clock.adjust(15_000);
    await settle(4);
    assert.deepEqual(stopped, [], "running task survives mid-grace");
    cloud.rigRevokeReceiver!.onOpen(send);
    cloud.rigRevokeReceiver!.onFrame({ type: "rig_revoke.batch", after: 0, head_seq: 0, more: false, entries: [] }, send);
    await rig.cloudRevokeSettled();
    await clock.adjust(20_000);
    await settle(4);
    assert.deepEqual(stopped, [], "reconnecting during grace cancels stale stop");

    // 7. Disconnect with no running tasks at 300s, then a task starts? No, stays disconnected past 300s + 30s -> stops running!
    cloud.rigRevokeReceiver!.onClose();
    await clock.adjust(REV_FRESH_MS - 20_000 + 1);
    await settle(4);
    assert.deepEqual(stopped, [], "still in 30s grace");
    await clock.adjust(REV_STALE_GRACE_MS);
    await settle(4);
    assert.deepEqual(stopped, ["s1"], "running task stopped when 30s stale grace expires");

    // 8. Enable offline LAN mode while stale -> calls succeed immediately & described.rig.offline === true;
    //    disabling offline re-enforces freshness and arms a 30s grace for running tasks.
    const setOfflineOn = pat.says("settings", { v: 1, sub: "pat", ws: WS, rig: RIG, open: false, offline: true, seq: 1, at: nowSec() });
    await bus.handle(WS, STATION, { method: "rig.settings", signed: setOfflineOn, chain: pat.chain } as unknown as Json);
    assert.equal(rig.described().rig.offline, true);
    assert.deepEqual(await bus.handle(WS, STATION, { method: "task.prepare", session: "s1", key: "k5" }), { ok: "task.prepare" });

    stopped.length = 0;
    const setOfflineOff = pat.says("settings", { v: 1, sub: "pat", ws: WS, rig: RIG, open: false, offline: false, seq: 2, at: nowSec() });
    await bus.handle(WS, STATION, { method: "rig.settings", signed: setOfflineOff, chain: pat.chain } as unknown as Json);
    assert.equal(rig.described().rig.offline, false);
    await assert.rejects(
      () => bus.handle(WS, STATION, { method: "task.prepare", session: "s1", key: "k6" }),
      (e: unknown) => e instanceof Refused && e.message === revStaleRefusal(),
    );
    assert.deepEqual(stopped, [], "running task gets 30s grace after offline=false");
    await clock.adjust(REV_STALE_GRACE_MS);
    await settle(4);
    assert.deepEqual(stopped, ["s1"], "running task stopped after 30s grace");

    // 9. Persisted revCheckedAt survives reload across restart!
    const savedCheckedAt = rig.grants.revCheckedAt();
    assert.ok(savedCheckedAt > 0);
    await rig.close();
    const bus2 = new PeerBus({ sleep: async () => {} });
    const rig2 = new Rig({
      data: dir,
      cloud,
      bus: bus2,
      busy: () => false,
      stop: () => {},
      running: () => [],
      fibers,
    });
    assert.equal(rig2.grants.revCheckedAt(), savedCheckedAt);
    await rig2.close();
    await fibers.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Rig peer revSeq watermark ignores ungranted peers, suppresses denied peers, guards stale in-flight replies, and ignores hints while disconnected", async () => {
  const clock = testClock();
  await clock.adjust(START);
  const dir = mkdtempSync(join(tmpdir(), "sf-rig-peer-rev-"));
  const pat = person("pat");
  const stopped: string[] = [];
  const runningSessions = [{ workspace: WS, station: STATION, session: "s1" }];
  const { fibers, cloud, bus, rig } = setupRig(clock, dir, pat, () => runningSessions, stopped);
  const nowSec = () => Math.floor(fibers.now() / 1000);

  try {
    const at = nowSec();
    const timeout: Timeout = { kind: "fixed", seconds: 3600 };
    const grant = pat.says("grant", {
      v: 1, sub: "pat", ws: WS, rig: RIG, station: STATION, session: "s1", chat: "CHAT/s1",
      request: "rq-1", title: "s1", by: "lee@example.com", timeout, at, exp: latest(at, timeout),
    });
    await bus.handle(WS, STATION, { method: "rig.grant", signed: grant, chain: pat.chain } as unknown as Json);

    const sent: Json[] = [];
    const send = (f: Json) => {
      sent.push(f);
      return true;
    };
    cloud.rigRevokeReceiver!.onOpen(send);
    cloud.rigRevokeReceiver!.onFrame({ type: "rig_revoke.batch", after: 0, head_seq: 0, more: false, entries: [] }, send);
    await rig.cloudRevokeSettled();
    sent.length = 0;

    // 1. Ungranted peer (OTHER_STATION has no grant) sends inflated revSeq=999999:
    //    must fail with grant refusal (NOT peerRevCheckRefusal), send 0 cloud frames, and never gate STATION!
    await assert.rejects(
      () => bus.handle(WS, OTHER_STATION, { method: "task.prepare", session: "s-ungranted", key: "k0", revSeq: 999_999 }),
      (e: unknown) => e instanceof Refused && e.message !== peerRevCheckRefusal(),
    );
    assert.deepEqual(sent, [], "ungranted peer must not trigger cloud sync");
    assert.deepEqual(await bus.handle(WS, STATION, { method: "task.prepare", session: "s1", key: "k0-ok" }), { ok: "task.prepare" });

    // 2. Granted peer advertises inflated revSeq=999 -> refuses new call with peerRevCheckRefusal(), sends 1 rig_revoke.sync,
    //    and never stops running tasks.
    await assert.rejects(
      () => bus.handle(WS, STATION, { method: "task.prepare", session: "s1", key: "k1", revSeq: 999 }),
      (e: unknown) => e instanceof Refused && e.message === peerRevCheckRefusal(),
    );
    assert.deepEqual(sent, [{ type: "rig_revoke.sync", after: 0 }]);
    assert.deepEqual(stopped, [], "peer revSeq must never stop running tasks");

    // Cloud responds batch(head_seq=0) -> records STATION as denied up to 999 and clears pending!
    sent.length = 0;
    cloud.rigRevokeReceiver!.onFrame({ type: "rig_revoke.batch", after: 0, head_seq: 0, more: false, entries: [] }, send);
    await rig.cloudRevokeSettled();
    // Same peer repeating revSeq=999 (or incrementing to 1000 inside 5s cooldown) does NOT re-arm pending or refuse calls!
    assert.deepEqual(await bus.handle(WS, STATION, { method: "task.prepare", session: "s1", key: "k2", revSeq: 999 }), { ok: "task.prepare" });
    assert.deepEqual(await bus.handle(WS, STATION, { method: "task.prepare", session: "s1", key: "k3", revSeq: 1000 }), { ok: "task.prepare" });
    assert.deepEqual(sent, [], "denied peer cannot re-lock calls inside cooldown");

    // 2.5 After cooldown elapses, a higher revSeq from STATION triggers a fresh check, and if cloud advances
    //     revSeq to 2 the denied map clears.
    await clock.adjust(PEER_REV_CHECK_COOLDOWN_MS);
    await settle(2);
    assert.deepEqual(sent, [], "no sync before next higher peer revSeq");

    // 3. Stale in-flight sync protection (probeGen < peerDemandGen):
    //    Heartbeat sync starts first (probeGen = current), then peer advertises higher revSeq=1001 after cooldown ->
    //    earlier batch(head_seq=0) must NOT prematurely clear peerCheckPending and must trigger a fresh rig_revoke.sync!
    await clock.adjust(REV_HEARTBEAT_MS);
    await settle(4);
    assert.deepEqual(sent, [{ type: "rig_revoke.sync", after: 0 }], "heartbeat started sync");
    sent.length = 0;
    await assert.rejects(
      () => bus.handle(WS, STATION, { method: "task.prepare", session: "s1", key: "k4", revSeq: 1001 }),
      (e: unknown) => e instanceof Refused && e.message === peerRevCheckRefusal(),
    );
    assert.deepEqual(sent, [], "in-flight heartbeat sync prevents duplicate frame until it finishes");
    // Heartbeat's stale reply arrives -> does NOT clear pending; triggers fresh sync!
    cloud.rigRevokeReceiver!.onFrame({ type: "rig_revoke.batch", after: 0, head_seq: 0, more: false, entries: [] }, send);
    await rig.cloudRevokeSettled();
    assert.deepEqual(sent, [{ type: "rig_revoke.sync", after: 0 }], "stale in-flight batch triggers fresh follow-up sync");
    // Still pending until the fresh sync returns!
    await assert.rejects(
      () => bus.handle(WS, STATION, { method: "task.prepare", session: "s1", key: "k5" }),
      (e: unknown) => e instanceof Refused && e.message === peerRevCheckRefusal(),
    );
    // Fresh sync returns head_seq=0 -> now cleared!
    cloud.rigRevokeReceiver!.onFrame({ type: "rig_revoke.batch", after: 0, head_seq: 0, more: false, entries: [] }, send);
    await rig.cloudRevokeSettled();
    assert.deepEqual(await bus.handle(WS, STATION, { method: "task.prepare", session: "s1", key: "k6" }), { ok: "task.prepare" });

    // 4. Disconnected from cloud (cloudSend === null): peer revSeq hint must NOT lock out remaining 300s freshness window!
    cloud.rigRevokeReceiver!.onClose();
    assert.deepEqual(
      await bus.handle(WS, STATION, { method: "task.prepare", session: "s1", key: "k7", revSeq: 5000 }),
      { ok: "task.prepare" },
      "peer revSeq ignored while cloud socket is closed",
    );

    await rig.close();
    await fibers.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
