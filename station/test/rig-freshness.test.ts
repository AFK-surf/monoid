// Zero-sleep tests for Phase 2 rig revocation freshness enforcement, 180s heartbeat,
// 30s stale grace window, offline LAN mode, idleCap bounds, and anti-spoof peer revSeq watermark.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { entryHash, signedBytes as lockSignedBytes, type Entry } from "../../shared/lock.ts";
import {
  IDLE_CAP_MAX,
  IDLE_CAP_MIN,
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
  PEER_REV_CHECK_REFUSAL,
  REV_FRESH_MS,
  REV_HEARTBEAT_MS,
  REV_STALE_GRACE_MS,
  REV_STALE_REFUSAL,
  Rig,
} from "../src/rig/module.ts";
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

test("shared/rig-form validates idle cap [24h, 7d] in latest() and rig-wide offline flag", () => {
  const pat = person("pat");
  assert.equal(IDLE_CAP_MIN, 86_400);
  assert.equal(IDLE_CAP_MAX, 7 * 86_400);
  assert.equal(latest(1000, { kind: "idle", seconds: 3600 }), 1000 + IDLE_CAP_MIN);
  assert.equal(latest(1000, { kind: "idle", seconds: 86_400 }), 1000 + 4 * 86_400);
  assert.equal(latest(1000, { kind: "idle", seconds: 3 * 86_400 }), 1000 + IDLE_CAP_MAX);
  assert.equal(latest(1000, { kind: "idle", seconds: 10 * 86_400 }), 1000 + 10 * 86_400);

  const mk = (extra: Partial<SettingsBody>) =>
    pat.says("settings", { v: 1, sub: "pat", ws: WS, rig: RIG, open: false, seq: 1, at: 1_800_000_000, ...extra });

  assert.equal(wellFormed("settings", mk({ offline: true })), true);
  assert.equal(wellFormed("settings", mk({ offline: false })), true);
  assert.equal(wellFormed("settings", mk({ device: "dev-1", offline: true })), false);
});

test("Rig enforces freshness, 180s heartbeat, 30s stale grace (reconnect survives vs expiry stops), persistence, and offline LAN mode", async () => {
  const clock = testClock();
  await clock.adjust(START);
  const fibers = new Fibers("rig-fresh", clock.clock);
  const dir = mkdtempSync(join(tmpdir(), "sf-rig-fresh-"));
  const pat = person("pat");
  const nowSec = () => Math.floor(fibers.now() / 1000);
  const stopped: string[] = [];
  let runningSessions: { workspace: string; station: string; session: string }[] = [];

  try {
    writeState(dir, {
      workspace: WS,
      workspace_name: "WS",
      station: RIG,
      name: "Rig",
      origin: "https://app.still.fail",
      relay_url: "",
      relay_urls: [],
      peers: [{ id: STATION }],
      grant_keys: [],
      revocations: [],
      rig: { owner: "pat", owner_email: "pat@example.com", owner_name: "Pat", person: pat.genesis() },
    });
    const cloud = new Cloud(dir, false, clock.clock);
    const bus = new PeerBus({ sleep: async () => {} });
    bus.otherwise(async (_peer, req) => ({ ok: req.method }));
    const rig = new Rig({
      data: dir,
      cloud,
      bus,
      busy: (_ws, _st, s) => runningSessions.some((r) => r.session === s),
      stop: (_ws, _st, s) => {
        stopped.push(s);
        runningSessions = runningSessions.filter((r) => r.session !== s);
      },
      running: () => [...runningSessions],
      fibers,
    });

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

    // 1. Cold start (revCheckedAt == 0): new call fails closed with REV_STALE_REFUSAL.
    await assert.rejects(
      () => bus.handle(WS, STATION, { method: "task.prepare", session: "s1", key: "k1" }),
      (e: unknown) => e instanceof Refused && e.message === REV_STALE_REFUSAL,
    );

    // 2. Cloud presence opens & initial batch confirms -> fresh!
    const sent: Json[] = [];
    const send = (f: Json) => {
      sent.push(f);
      return true;
    };
    cloud.rigRevokeReceiver!.onOpen(send);
    cloud.rigRevokeReceiver!.onFrame({ type: "rig_revoke.batch", after: 0, head_seq: 0, more: false, entries: [] }, send);
    await rig.cloudRevokeSettled();
    assert.equal(rig.grants.revCheckedAt(), fibers.now());
    assert.deepEqual(await bus.handle(WS, STATION, { method: "task.prepare", session: "s1", key: "k1" }), { ok: "task.prepare" });

    // 3. 180s heartbeat sends rig_revoke.check; rig_revoke.head refreshes freshness past 300s!
    sent.length = 0;
    await clock.adjust(REV_HEARTBEAT_MS);
    await settle(4);
    assert.deepEqual(sent, [{ type: "rig_revoke.check" }]);
    cloud.rigRevokeReceiver!.onFrame({ type: "rig_revoke.head", head_seq: 0 }, send);
    await rig.cloudRevokeSettled();
    await clock.adjust(150_000); // 330s total since start, only 150s since heartbeat
    await settle(4);
    assert.deepEqual(await bus.handle(WS, STATION, { method: "task.prepare", session: "s1", key: "k2" }), { ok: "task.prepare" });

    // 4. Disconnect -> after remaining 150s (300s since heartbeat), new call refused immediately,
    //    but running task survives during 30s grace and recovers when cloud reconnects & confirms head!
    runningSessions = [{ workspace: WS, station: STATION, session: "s1" }];
    cloud.rigRevokeReceiver!.onClose();
    await clock.adjust(150_000 + 1);
    await settle(4);
    await assert.rejects(
      () => bus.handle(WS, STATION, { method: "task.prepare", session: "s1", key: "k3" }),
      (e: unknown) => e instanceof Refused && e.message === REV_STALE_REFUSAL,
    );
    assert.deepEqual(stopped, [], "running task must not stop immediately when entering 30s grace");

    await clock.adjust(15_000); // mid-grace
    await settle(4);
    assert.deepEqual(stopped, [], "running task survives mid-grace");
    cloud.rigRevokeReceiver!.onOpen(send);
    cloud.rigRevokeReceiver!.onFrame({ type: "rig_revoke.batch", after: 0, head_seq: 0, more: false, entries: [] }, send);
    await rig.cloudRevokeSettled();
    await clock.adjust(20_000); // past original grace deadline
    await settle(4);
    assert.deepEqual(stopped, [], "reconnecting during grace cancels stale stop");
    assert.deepEqual(await bus.handle(WS, STATION, { method: "task.prepare", session: "s1", key: "k4" }), { ok: "task.prepare" });

    // 5. Disconnect and stay offline past 300s + 30s grace -> running task stopped!
    cloud.rigRevokeReceiver!.onClose();
    await clock.adjust(REV_FRESH_MS - 20_000 + 1);
    await settle(4);
    assert.deepEqual(stopped, [], "still in 30s grace");
    await clock.adjust(REV_STALE_GRACE_MS);
    await settle(4);
    assert.deepEqual(stopped, ["s1"], "running task stopped when 30s stale grace expires");

    // 6. Enable offline LAN mode while stale -> calls succeed immediately & described.rig.offline === true!
    const setOfflineOn = pat.says("settings", { v: 1, sub: "pat", ws: WS, rig: RIG, open: false, offline: true, seq: 1, at: nowSec() });
    await bus.handle(WS, STATION, { method: "rig.settings", signed: setOfflineOn, chain: pat.chain } as unknown as Json);
    assert.equal(rig.described().rig.offline, true);
    assert.deepEqual(await bus.handle(WS, STATION, { method: "task.prepare", session: "s1", key: "k5" }), { ok: "task.prepare" });

    // 7. Disable offline LAN mode while still stale -> new calls fail closed immediately, running task stopped after 30s grace!
    runningSessions = [{ workspace: WS, station: STATION, session: "s1" }];
    stopped.length = 0;
    const setOfflineOff = pat.says("settings", { v: 1, sub: "pat", ws: WS, rig: RIG, open: false, offline: false, seq: 2, at: nowSec() });
    await bus.handle(WS, STATION, { method: "rig.settings", signed: setOfflineOff, chain: pat.chain } as unknown as Json);
    assert.equal(rig.described().rig.offline, false);
    await assert.rejects(
      () => bus.handle(WS, STATION, { method: "task.prepare", session: "s1", key: "k6" }),
      (e: unknown) => e instanceof Refused && e.message === REV_STALE_REFUSAL,
    );
    assert.deepEqual(stopped, [], "running task gets 30s grace after offline=false");
    await clock.adjust(REV_STALE_GRACE_MS);
    await settle(4);
    assert.deepEqual(stopped, ["s1"], "running task stopped after 30s grace");

    // 8. Persisted revCheckedAt survives reload across restart!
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

test("Rig anti-spoof peer revSeq watermark gates new calls with 5s cooldown, never stops running tasks, and clears on cloud head_seq", async () => {
  const clock = testClock();
  await clock.adjust(START);
  const fibers = new Fibers("rig-peer-rev", clock.clock);
  const dir = mkdtempSync(join(tmpdir(), "sf-rig-peer-rev-"));
  const pat = person("pat");
  const nowSec = () => Math.floor(fibers.now() / 1000);
  const stopped: string[] = [];

  try {
    writeState(dir, {
      workspace: WS,
      workspace_name: "WS",
      station: RIG,
      name: "Rig",
      origin: "https://app.still.fail",
      relay_url: "",
      relay_urls: [],
      peers: [{ id: STATION }],
      grant_keys: [],
      revocations: [],
      rig: { owner: "pat", owner_email: "pat@example.com", owner_name: "Pat", person: pat.genesis() },
    });
    const cloud = new Cloud(dir, false, clock.clock);
    const bus = new PeerBus({ sleep: async () => {} });
    bus.otherwise(async (_peer, req) => ({ ok: req.method }));
    const rig = new Rig({
      data: dir,
      cloud,
      bus,
      busy: () => true,
      stop: (_ws, _st, s) => { stopped.push(s); },
      running: () => [{ workspace: WS, station: STATION, session: "s1" }],
      fibers,
    });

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

    // 1. Peer advertises spoofed revSeq=999 -> refuses new call with PEER_REV_CHECK_REFUSAL, sends 1 rig_revoke.check,
    //    rate-limits subsequent calls within 5s cooldown, and NEVER stops running tasks.
    await assert.rejects(
      () => bus.handle(WS, STATION, { method: "task.prepare", session: "s1", key: "k1", revSeq: 999 }),
      (e: unknown) => e instanceof Refused && e.message === PEER_REV_CHECK_REFUSAL,
    );
    await assert.rejects(
      () => bus.handle(WS, STATION, { method: "task.prepare", session: "s1", key: "k2", revSeq: 1000 }),
      (e: unknown) => e instanceof Refused && e.message === PEER_REV_CHECK_REFUSAL,
    );
    assert.deepEqual(sent, [{ type: "rig_revoke.check" }], "5s cooldown caps cloud probes to 1");
    assert.deepEqual(stopped, [], "spoofed peer revSeq must never stop running tasks");

    // 2. Cloud responds rig_revoke.head { head_seq: 0 } -> clears peerCheckPending; new call succeeds immediately!
    cloud.rigRevokeReceiver!.onFrame({ type: "rig_revoke.head", head_seq: 0 }, send);
    await rig.cloudRevokeSettled();
    assert.deepEqual(await bus.handle(WS, STATION, { method: "task.prepare", session: "s1", key: "k3" }), { ok: "task.prepare" });

    // 3. After cooldown elapses, real higher revSeq triggers rig_revoke.check -> cloud responds head_seq=2 -> triggers rig_revoke.sync(after=0)!
    await clock.adjust(PEER_REV_CHECK_COOLDOWN_MS);
    await settle(2);
    sent.length = 0;
    await assert.rejects(
      () => bus.handle(WS, STATION, { method: "task.prepare", session: "s1", key: "k4", revSeq: 2 }),
      (e: unknown) => e instanceof Refused && e.message === PEER_REV_CHECK_REFUSAL,
    );
    assert.deepEqual(sent, [{ type: "rig_revoke.check" }]);
    sent.length = 0;
    cloud.rigRevokeReceiver!.onFrame({ type: "rig_revoke.head", head_seq: 2 }, send);
    await rig.cloudRevokeSettled();
    assert.deepEqual(sent, [{ type: "rig_revoke.sync", after: 0 }]);

    await rig.close();
    await fibers.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
