// Per-rig Cloud Station DO revocation mailbox (`rig_revoke.put` -> `rig_revoke.put.ack`, live `rig_revoke` push,
// and `rig_revoke.sync` -> `rig_revoke.batch`): verifies owner signature strictly against Account DO personal lock,
// enforces 512-entry cap without evicting unexpired rows, supports pagination & expiry-safe gap advancement, and
// works identically under both Station DO sockets and `DIRECTORY_SOCKETS=primary`.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as nodeSign } from "node:crypto";
import test from "node:test";
import { entryHash, signedBytes as lockSignedBytes, type Entry } from "../../shared/lock.ts";
import { signedBytes as rigSignedBytes, TIMEOUT_MAX, type RevokeBody, type Signed } from "../../shared/rig-form.ts";
import type { PersonalEntry } from "../src/personal-lock.ts";
import { RIG_REVOKE_MAILBOX_MAX, RIG_REVOKE_SKEW_SEC, RIG_REVOKE_SYNC_PAGE, rigRevokeExpiresAt } from "../src/rig-revoke.ts";
import { harness } from "./harness.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
type As = ReturnType<Harness["as"]>;
const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest();
const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

async function stationKey() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (message: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));
  return { id, sign };
}
type StationKey = Awaited<ReturnType<typeof stationKey>>;

function edKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const rawHex = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
  return {
    hex: rawHex,
    id: `ed25519:${rawHex}`,
    sign: (bytes: Uint8Array) => nodeSign(null, bytes, privateKey).toString("hex"),
  };
}
type EdKey = ReturnType<typeof edKey>;

function personalEntry(sub: string, by: EdKey, seq: number, prev: string | null, kind: string, body: unknown): PersonalEntry {
  const e = { v: 1 as const, ws: `person:${sub}`, seq, prev, at: 1000 + seq, kind, body };
  const hash = entryHash(e as unknown as Entry);
  return { ...e, sig: { key: by.id, alg: "Ed25519", sig: by.sign(lockSignedBytes(hash)) } };
}

function signRevoke(by: EdKey, body: RevokeBody): Signed<RevokeBody> {
  return {
    body,
    sig: { key: by.id, sig: by.sign(rigSignedBytes("revoke", body, sha256)) },
  };
}

async function enroll(h: Harness, st: StationKey, token: string, body: Record<string, unknown> = {}) {
  const signature = await st.sign(`stillfail-station-enroll-v1:${h.origin}:${token}:${st.id}`);
  const response = await h.fetch("/v1/stations/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token, station: st.id, signature, version: "0.5.0", ...body }),
  });
  return { status: response.status, body: await response.json() };
}

async function connect(h: Harness, st: StationKey) {
  const ts = h.now();
  const response = await h.fetch("/v1/stations/connect", {
    headers: {
      upgrade: "websocket",
      "x-stillfail-station": st.id,
      "x-stillfail-ts": String(ts),
      "x-stillfail-signature": await st.sign(`stillfail-station-connect-v1:${h.origin}:${st.id}:${ts}`),
    },
  });
  assert.equal(response.status, 101);
  const ws = response.webSocket!;
  const frames: any[] = [];
  let onFrame: (() => void) | null = null;
  let pong: (() => void) | null = null;
  ws.addEventListener("message", (event) => {
    if (event.data === "pong") {
      pong?.();
      return;
    }
    frames.push(JSON.parse(event.data as string));
    onFrame?.();
  });
  ws.accept();
  const flush = async () => {
    await h.heard(ws);
    await new Promise<void>((resolve) => {
      pong = resolve;
      ws.send("ping");
    });
    return frames.splice(0);
  };
  const sendAndDrain = async (frame: unknown) => {
    ws.send(JSON.stringify(frame));
    return flush();
  };
  const nextOfType = async (type: string): Promise<any> => {
    const existing = frames.findIndex((f) => f.type === type);
    if (existing >= 0) return frames.splice(existing, 1)[0];
    return new Promise((resolve) => {
      const check = () => {
        const idx = frames.findIndex((f) => f.type === type);
        if (idx >= 0) {
          onFrame = null;
          resolve(frames.splice(idx, 1)[0]);
        }
      };
      onFrame = check;
    });
  };
  const initial = await flush();
  assert.ok(initial.some((f) => f.type === "state"));
  return {
    ws,
    send: (frame: unknown) => ws.send(JSON.stringify(frame)),
    flush,
    sendAndDrain,
    nextOfType,
    close: () => ws.close(1000),
  };
}

async function setupRigWorkspace(h: Harness) {
  const aliceTokens = await h.login("alice");
  const bobTokens = await h.login("bob");
  const alice: As = h.as(aliceTokens);
  const bob: As = h.as(bobTokens);
  const bobSub = bobTokens.subject;

  const wsId = ((await (await alice("POST", "/v1/workspaces", { name: "Home" })).json()) as any).id as string;
  assert.equal((await alice("POST", `/v1/workspaces/${wsId}/members`, { role: "member", emails: ["bob@example.test"] })).status, 200);

  const stationA = await stationKey();
  const rig = await stationKey();
  const stToken = ((await (await alice("POST", `/v1/workspaces/${wsId}/enrollments`, { name: "station-a" })).json()) as any).token as string;
  assert.equal((await enroll(h, stationA, stToken)).status, 200);

  const rigToken = ((await (await bob("POST", `/v1/workspaces/${wsId}/rigs/enrollments`, { name: "build-box" })).json()) as any).token as string;
  assert.equal((await enroll(h, rig, rigToken, { rig: true })).status, 200);

  // Enroll Bob's personal lock on his Account DO with device key k1.
  const k1 = edKey();
  const g1 = personalEntry(bobSub, k1, 0, null, "genesis", { sub: bobSub, device: { key: k1.id, id: "11".repeat(32), label: "phone" } });
  const account = await h.object("ACCOUNTS", bobSub);
  const appended = await account.appendPersonalLock(bobSub, [g1]);
  assert.ok("entries" in appended);

  return { alice, bob, bobSub, wsId, stationA, rig, k1, g1, account };
}

test("valid rig_revoke.put stores, acks, live-pushes to online rig, and is idempotent", async () => {
  const h = await harness();
  try {
    const { bobSub, wsId, stationA, rig, k1 } = await setupRigWorkspace(h);
    const connA = await connect(h, stationA);
    const connRig = await connect(h, rig);

    const signed = signRevoke(k1, { v: 1, sub: bobSub, ws: wsId, rig: rig.id, request: "rq-1", at: h.now() });
    const pushPromise = connRig.nextOfType("rig_revoke");
    const ackFrames = await connA.sendAndDrain({
      type: "rig_revoke.put",
      id: "put-1",
      workspace: wsId,
      rig: rig.id,
      signed,
    });
    const ack = ackFrames.find((f) => f.type === "rig_revoke.put.ack");
    assert.deepEqual(ack, { type: "rig_revoke.put.ack", id: "put-1", workspace: wsId, rig: rig.id, request: "rq-1", ok: true, seq: 1 });

    const pushed = await pushPromise;
    assert.equal(pushed.type, "rig_revoke");
    assert.equal(pushed.seq, 1);
    assert.equal(pushed.head_seq, 1);
    assert.equal(pushed.workspace, wsId);
    assert.deepEqual(pushed.signed, signed);

    // Duplicate put returns the same seq without emitting a second push.
    const dupFrames = await connA.sendAndDrain({
      type: "rig_revoke.put",
      id: "put-1-dup",
      workspace: wsId,
      rig: rig.id,
      signed,
    });
    const dupAck = dupFrames.find((f) => f.type === "rig_revoke.put.ack");
    assert.deepEqual(dupAck, { type: "rig_revoke.put.ack", id: "put-1-dup", workspace: wsId, rig: rig.id, request: "rq-1", ok: true, seq: 1 });
    const rigExtra = await connRig.flush();
    assert.equal(rigExtra.filter((f) => f.type === "rig_revoke").length, 0);

    connA.close();
    connRig.close();
  } finally {
    await h.close();
  }
});

test("rig_revoke.put rejects forged signatures, fake genesis chains, resurrected removed devices, and unauthorized senders", async () => {
  const h = await harness();
  try {
    const { alice, bobSub, wsId, stationA, rig, k1, g1, account } = await setupRigWorkspace(h);
    const connA = await connect(h, stationA);
    const now = h.now();

    // 1. Forged signature (signed by stranger key, claimed as k1).
    const stranger = edKey();
    const forged = {
      body: { v: 1 as const, sub: bobSub, ws: wsId, rig: rig.id, request: "rq-forged", at: now },
      sig: { key: k1.id, sig: stranger.sign(rigSignedBytes("revoke", { v: 1, sub: bobSub, ws: wsId, rig: rig.id, request: "rq-forged", at: now }, sha256)) },
    };
    let ack = (await connA.sendAndDrain({ type: "rig_revoke.put", id: "forged", workspace: wsId, rig: rig.id, signed: forged }))
      .find((f) => f.type === "rig_revoke.put.ack");
    assert.deepEqual({ ok: ack.ok, error: ack.error, retryable: ack.retryable }, { ok: false, error: "invalid_signature", retryable: false });

    // 2. Fake self-signed genesis chain (not anchored in Account DO) must be rejected.
    const fakeGenesis = personalEntry(bobSub, stranger, 0, null, "genesis", { sub: bobSub, device: { key: stranger.id, id: "99".repeat(32), label: "fake" } });
    const fakeSigned = signRevoke(stranger, { v: 1, sub: bobSub, ws: wsId, rig: rig.id, request: "rq-fake-gen", at: now });
    ack = (await connA.sendAndDrain({ type: "rig_revoke.put", id: "fake-gen", workspace: wsId, rig: rig.id, signed: fakeSigned, chain: [fakeGenesis] }))
      .find((f) => f.type === "rig_revoke.put.ack");
    assert.deepEqual({ ok: ack.ok, error: ack.error, retryable: ack.retryable }, { ok: false, error: "invalid_signature", retryable: false });

    // 3. Stale prefix chain trying to resurrect a removed device key k2 must be rejected.
    const k2 = edKey();
    const addK2 = personalEntry(bobSub, k1, 1, entryHash(g1 as unknown as Entry), "device", { key: k2.id, id: "22".repeat(32), label: "laptop" });
    const remK2 = personalEntry(bobSub, k1, 2, entryHash(addK2 as unknown as Entry), "device.remove", { key: k2.id });
    assert.ok("entries" in (await account.appendPersonalLock(bobSub, [addK2, remK2])));
    const staleRevoke = signRevoke(k2, { v: 1, sub: bobSub, ws: wsId, rig: rig.id, request: "rq-stale-k2", at: now });
    ack = (await connA.sendAndDrain({ type: "rig_revoke.put", id: "stale-k2", workspace: wsId, rig: rig.id, signed: staleRevoke, chain: [g1, addK2] }))
      .find((f) => f.type === "rig_revoke.put.ack");
    assert.deepEqual({ ok: ack.ok, error: ack.error, retryable: ack.retryable }, { ok: false, error: "invalid_signature", retryable: false });

    // 4. Unauthorized sender from a different workspace must be rejected.
    const otherWs = ((await (await alice("POST", "/v1/workspaces", { name: "Other" })).json()) as any).id as string;
    const otherSt = await stationKey();
    const otherTok = ((await (await alice("POST", `/v1/workspaces/${otherWs}/enrollments`, { name: "other-st" })).json()) as any).token as string;
    assert.equal((await enroll(h, otherSt, otherTok)).status, 200);
    const connOther = await connect(h, otherSt);
    const validSigned = signRevoke(k1, { v: 1, sub: bobSub, ws: wsId, rig: rig.id, request: "rq-unauth", at: now });
    ack = (await connOther.sendAndDrain({ type: "rig_revoke.put", id: "unauth", workspace: wsId, rig: rig.id, signed: validSigned }))
      .find((f) => f.type === "rig_revoke.put.ack");
    assert.deepEqual({ ok: ack.ok, error: ack.error, retryable: ack.retryable }, { ok: false, error: "unauthorized", retryable: false });

    // 5. Wrong owner sub in body must be rejected as unauthorized.
    const wrongOwner = signRevoke(k1, { v: 1, sub: "not-bob", ws: wsId, rig: rig.id, request: "rq-wrong-owner", at: now });
    ack = (await connA.sendAndDrain({ type: "rig_revoke.put", id: "wrong-owner", workspace: wsId, rig: rig.id, signed: wrongOwner }))
      .find((f) => f.type === "rig_revoke.put.ack");
    assert.deepEqual({ ok: ack.ok, error: ack.error, retryable: ack.retryable }, { ok: false, error: "unauthorized", retryable: false });

    // Mailbox must still be completely empty.
    const rigDo = await h.object("STATIONS", rig.id);
    const sync = plain(await rigDo.rigRevokeSync(0));
    assert.deepEqual(sync, { after: 0, head_seq: 0, entries: [], more: false });

    connA.close();
    connOther.close();
  } finally {
    await h.close();
  }
});

test("offline rig sync paginates (>64), advances past expired gaps, and 512 cap refuses without evicting unexpired rows", async () => {
  const h = await harness();
  try {
    const { bobSub, wsId, rig, k1 } = await setupRigWorkspace(h);
    const rigDo = await h.object("STATIONS", rig.id);
    const baseAt = h.now();
    const expAt = rigRevokeExpiresAt(baseAt);

    // Seed 70 unexpired revocations while rig is offline.
    const batch70 = Array.from({ length: 70 }, (_, idx) => {
      const i = idx + 1;
      const signed = signRevoke(k1, { v: 1, sub: bobSub, ws: wsId, rig: rig.id, request: `rq-p-${i}`, at: baseAt });
      return { ws: wsId, requestId: `rq-p-${i}`, bodyJson: JSON.stringify({ signed }), expiresAt: expAt, now: baseAt };
    });
    const seeded70 = plain(await rigDo.seedRigRevokes(batch70));
    assert.equal(seeded70.length, 70);
    assert.deepEqual(seeded70[0], { ok: true, seq: 1, head_seq: 1, stored: true });
    assert.deepEqual(seeded70[69], { ok: true, seq: 70, head_seq: 70, stored: true });

    // Rig connects and syncs via WS -> page 1 (64 rows, more: true), page 2 (6 rows, more: false).
    const connRig = await connect(h, rig);
    const p1 = (await connRig.sendAndDrain({ type: "rig_revoke.sync", after: 0 })).find((f) => f.type === "rig_revoke.batch");
    assert.equal(p1.after, 0);
    assert.equal(p1.head_seq, 70);
    assert.equal(p1.more, true);
    assert.equal(p1.entries.length, RIG_REVOKE_SYNC_PAGE);
    assert.equal(p1.entries[0].seq, 1);
    assert.equal(p1.entries[RIG_REVOKE_SYNC_PAGE - 1].seq, 64);

    const p2 = (await connRig.sendAndDrain({ type: "rig_revoke.sync", after: 64 })).find((f) => f.type === "rig_revoke.batch");
    assert.equal(p2.after, 64);
    assert.equal(p2.head_seq, 70);
    assert.equal(p2.more, false);
    assert.equal(p2.entries.length, 6);
    assert.equal(p2.entries[0].seq, 65);
    assert.equal(p2.entries[5].seq, 70);
    connRig.close();

    // Fill up to 512 unexpired rows; 513th returns mailbox_full (retryable: true) without evicting seq 1.
    const restCount = RIG_REVOKE_MAILBOX_MAX - 70;
    const batchRest = Array.from({ length: restCount }, (_, idx) => {
      const i = 71 + idx;
      const signed = signRevoke(k1, { v: 1, sub: bobSub, ws: wsId, rig: rig.id, request: `rq-p-${i}`, at: baseAt });
      return { ws: wsId, requestId: `rq-p-${i}`, bodyJson: JSON.stringify({ signed }), expiresAt: expAt, now: baseAt };
    });
    const seededRest = plain(await rigDo.seedRigRevokes(batchRest));
    assert.equal(seededRest.length, restCount);
    assert.ok(seededRest.every((r: { ok: boolean }) => r.ok === true));
    const overSigned = signRevoke(k1, { v: 1, sub: bobSub, ws: wsId, rig: rig.id, request: "rq-over-513", at: baseAt });
    const fullRes = plain(await rigDo.rigRevokePut({ ws: wsId, requestId: "rq-over-513", bodyJson: JSON.stringify({ signed: overSigned }), expiresAt: expAt, now: baseAt }));
    assert.deepEqual(fullRes, { ok: false, error: "mailbox_full", retryable: true });

    // Seq 1 must still be intact (no eviction of unexpired rows).
    const checkFirst = plain(await rigDo.rigRevokeSync(0, baseAt));
    assert.equal(checkFirst.entries[0]!.seq, 1);
    assert.equal(checkFirst.head_seq, RIG_REVOKE_MAILBOX_MAX);

    // Once past expires_at (= baseAt + TIMEOUT_MAX + RIG_REVOKE_SKEW_SEC), sync prunes all expired rows
    // and still returns head_seq=512 so the rig advances safely past the expired gap.
    const afterExpiry = baseAt + TIMEOUT_MAX + RIG_REVOKE_SKEW_SEC + 1;
    const pruned = plain(await rigDo.rigRevokeSync(0, afterExpiry));
    assert.deepEqual(pruned, { after: 0, head_seq: RIG_REVOKE_MAILBOX_MAX, entries: [], more: false });

    // Now the 513th entry succeeds with monotonic seq 513.
    const freshSigned = signRevoke(k1, { v: 1, sub: bobSub, ws: wsId, rig: rig.id, request: "rq-over-513", at: afterExpiry });
    const ok513 = plain(await rigDo.rigRevokePut({
      ws: wsId,
      requestId: "rq-over-513",
      bodyJson: JSON.stringify({ signed: freshSigned }),
      expiresAt: rigRevokeExpiresAt(afterExpiry),
      now: afterExpiry,
    }));
    assert.deepEqual(ok513, { ok: true, seq: 513, head_seq: 513, stored: true });
  } finally {
    await h.close();
  }
});

test("DIRECTORY_SOCKETS=primary compatibility: put, live push, and sync work identically via DirectorySockets", async () => {
  const h = await harness();
  try {
    const sw = await h.fetch("/__test/sockets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ where: "primary" }),
    });
    assert.equal(sw.status, 200);

    const { bobSub, wsId, stationA, rig, k1 } = await setupRigWorkspace(h);
    const connA = await connect(h, stationA);
    const connRig = await connect(h, rig);

    const signed = signRevoke(k1, { v: 1, sub: bobSub, ws: wsId, rig: rig.id, request: "rq-primary-1", at: h.now() });
    const pushPromise = connRig.nextOfType("rig_revoke");
    const ack = (await connA.sendAndDrain({ type: "rig_revoke.put", id: "p-1", workspace: wsId, rig: rig.id, signed }))
      .find((f) => f.type === "rig_revoke.put.ack");
    assert.deepEqual(ack, { type: "rig_revoke.put.ack", id: "p-1", workspace: wsId, rig: rig.id, request: "rq-primary-1", ok: true, seq: 1 });

    const pushed = await pushPromise;
    assert.equal(pushed.seq, 1);
    assert.equal(pushed.workspace, wsId);

    const batch = (await connRig.sendAndDrain({ type: "rig_revoke.sync", after: 0 })).find((f) => f.type === "rig_revoke.batch");
    assert.equal(batch.head_seq, 1);
    assert.equal(batch.more, false);
    assert.equal(batch.entries.length, 1);
    assert.equal(batch.entries[0].signed.body.request, "rq-primary-1");

    const head = (await connRig.sendAndDrain({ type: "rig_revoke.check" })).find((f) => f.type === "rig_revoke.head");
    assert.deepEqual(head, { type: "rig_revoke.head", head_seq: 1 });

    connA.close();
    connRig.close();
  } finally {
    await h.close();
  }
});

test("rig_revoke.check returns rig_revoke.head with current head_seq on Station DO sockets", async () => {
  const h = await harness();
  try {
    const { bobSub, wsId, stationA, rig, k1 } = await setupRigWorkspace(h);
    const connA = await connect(h, stationA);
    const connRig = await connect(h, rig);

    const head0 = (await connRig.sendAndDrain({ type: "rig_revoke.check" })).find((f) => f.type === "rig_revoke.head");
    assert.deepEqual(head0, { type: "rig_revoke.head", head_seq: 0 });

    const signed = signRevoke(k1, { v: 1, sub: bobSub, ws: wsId, rig: rig.id, request: "rq-head-1", at: h.now() });
    const pushPromise = connRig.nextOfType("rig_revoke");
    const ack = (await connA.sendAndDrain({ type: "rig_revoke.put", id: "chk-1", workspace: wsId, rig: rig.id, signed }))
      .find((f) => f.type === "rig_revoke.put.ack");
    assert.equal(ack.ok, true);
    assert.equal(ack.seq, 1);
    await pushPromise;

    const head1 = (await connRig.sendAndDrain({ type: "rig_revoke.check" })).find((f) => f.type === "rig_revoke.head");
    assert.deepEqual(head1, { type: "rig_revoke.head", head_seq: 1 });

    connA.close();
    connRig.close();
  } finally {
    await h.close();
  }
});

test("rig_revoke.put accepts archived retired personal-lock root, rejects future at skew, and acks expired put without storing", async () => {
  const h = await harness();
  try {
    const { bobSub, wsId, stationA, rig, k1, g1, account } = await setupRigWorkspace(h);
    // Replace Bob's active personal lock with a new genesis g2, archiving g1 under its root hash.
    const kNew = edKey();
    const g2 = personalEntry(bobSub, kNew, 0, null, "genesis", { sub: bobSub, device: { key: kNew.id, id: "33".repeat(32), label: "new-phone" } });
    const g1Hash = entryHash(g1 as unknown as Entry);
    assert.ok("head" in (await account.appendPersonalLock(bobSub, [g2], { replace: g1Hash })));

    const connA = await connect(h, stationA);
    const now = h.now();

    // 1. Revoke signed by archived retired root key k1 with its anchored chain [g1] succeeds and is stored.
    const archivedSigned = signRevoke(k1, { v: 1, sub: bobSub, ws: wsId, rig: rig.id, request: "rq-archived", at: now });
    const archivedAck = (await connA.sendAndDrain({
      type: "rig_revoke.put",
      id: "arch-1",
      workspace: wsId,
      rig: rig.id,
      signed: archivedSigned,
      chain: [g1],
    })).find((f) => f.type === "rig_revoke.put.ack");
    assert.deepEqual(archivedAck, { type: "rig_revoke.put.ack", id: "arch-1", workspace: wsId, rig: rig.id, request: "rq-archived", ok: true, seq: 1 });

    // 2. Future `at` beyond RIG_REVOKE_SKEW_SEC is permanently rejected as invalid_payload.
    const futureSigned = signRevoke(kNew, { v: 1, sub: bobSub, ws: wsId, rig: rig.id, request: "rq-future", at: now + RIG_REVOKE_SKEW_SEC + 60 });
    const futureAck = (await connA.sendAndDrain({
      type: "rig_revoke.put",
      id: "fut-1",
      workspace: wsId,
      rig: rig.id,
      signed: futureSigned,
    })).find((f) => f.type === "rig_revoke.put.ack");
    assert.deepEqual(
      { ok: futureAck.ok, error: futureAck.error, retryable: futureAck.retryable },
      { ok: false, error: "invalid_payload", retryable: false },
    );

    // 3. Expired `put` (`at + TIMEOUT_MAX + RIG_REVOKE_SKEW_SEC <= now`) is acked ok:true, expired:true without storing.
    const expiredSigned = signRevoke(kNew, { v: 1, sub: bobSub, ws: wsId, rig: rig.id, request: "rq-expired", at: now - TIMEOUT_MAX - RIG_REVOKE_SKEW_SEC - 5 });
    const expiredAck = (await connA.sendAndDrain({
      type: "rig_revoke.put",
      id: "exp-1",
      workspace: wsId,
      rig: rig.id,
      signed: expiredSigned,
    })).find((f) => f.type === "rig_revoke.put.ack");
    assert.deepEqual(expiredAck, { type: "rig_revoke.put.ack", id: "exp-1", workspace: wsId, rig: rig.id, request: "rq-expired", ok: true, seq: 0, expired: true });

    // Only seq 1 (archived root revoke) should exist in the mailbox.
    const rigDo = await h.object("STATIONS", rig.id);
    const sync = plain(await rigDo.rigRevokeSync(0));
    assert.equal(sync.head_seq, 1);
    assert.equal(sync.entries.length, 1);
    assert.equal(sync.entries[0].signed.body.request, "rq-archived");

    connA.close();
  } finally {
    await h.close();
  }
});
