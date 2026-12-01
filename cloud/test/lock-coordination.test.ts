// End-to-end Miniflare tests for Cloud lock & safe-mode linear coordination:
// - Personal lock strict linear CAS (`cas: true`, `409 lock_exists` / `lock_conflict` returning `{ head, entries }`),
//   explicit `replace`, cryptographic proof-of-life reclaim from `prior` (resistant to spam-replace), `/v1/events`
//   `personal_lock` push, stateless station presence `person_lock` wakeup hint, and authoritative `person_lock.get`
//   directly from Account DO with workspace-membership authorization.
// - Workspace lock `cas: true` latching `lock_strict` (blocking legacy `keep: true` fork-switches from both HTTP and
//   station `lock.put`), `409` CAS conflict payload (`{ error, head, entries }`), and full `moveExport`/`moveImport`.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { entryHash, signedBytes, type Entry } from "../../shared/lock.ts";
import type { PersonalEntry } from "../src/personal-lock.ts";
import { harness } from "./harness.ts";
import { signer } from "./lock-signer.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

function edKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return { id: `ed25519:${raw.toString("hex")}`, privateKey };
}

function pEntry(sub: string, by: ReturnType<typeof edKey>, seq: number, prev: string | null, kind: string, body: unknown): PersonalEntry {
  const e = { v: 1 as const, ws: `person:${sub}`, seq, prev, at: 1000 + seq, kind, body };
  const hash = entryHash(e as unknown as Entry);
  return { ...e, sig: { key: by.id, alg: "Ed25519", sig: sign(null, signedBytes(hash), by.privateKey).toString("hex") } };
}

const pHash = (e: PersonalEntry) => entryHash(e as unknown as Entry);
const pDevice = (k: ReturnType<typeof edKey>, id = "ab".repeat(32)) => ({ key: k.id, id, label: "Mac" });

async function stationKey() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const signStr = async (message: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));
  return { id, sign: signStr };
}

async function openEvents(h: Harness, token: string) {
  const response = await h.fetch("/v1/events", { headers: { upgrade: "websocket", "sec-websocket-protocol": `stillfail-events, stillfail-token.${token}` } });
  assert.equal(response.status, 101);
  const ws = response.webSocket!;
  ws.accept();
  const got: any[] = [];
  ws.addEventListener("message", (event) => {
    if (event.data === "pong") return;
    got.push(JSON.parse(event.data as string));
  });
  return {
    ws,
    async take(): Promise<any[]> {
      await h.settled();
      await h.heard(ws);
      return got.splice(0);
    },
  };
}

async function enrollAndConnectStation(h: Harness, asMember: ReturnType<Harness["as"]>, wsId: string, name: string) {
  const st = await stationKey();
  const enrollment = (await (await asMember("POST", `/v1/workspaces/${wsId}/enrollments`, { name })).json()) as { token: string };
  const enrolled = await h.fetch("/v1/stations/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      token: enrollment.token,
      station: st.id,
      signature: await st.sign(`stillfail-station-enroll-v1:${h.origin}:${enrollment.token}:${st.id}`),
      version: "0.1.0",
    }),
  });
  assert.equal(enrolled.status, 200);
  const ts = h.now();
  const res = await h.fetch("/v1/stations/connect", {
    headers: {
      upgrade: "websocket",
      "x-stillfail-station": st.id,
      "x-stillfail-ts": String(ts),
      "x-stillfail-signature": await st.sign(`stillfail-station-connect-v1:${h.origin}:${st.id}:${ts}`),
    },
  });
  assert.equal(res.status, 101);
  const socket = res.webSocket!;
  const frames: any[] = [];
  let waiting: { is: (f: any) => boolean; resolve: (f: any) => void } | null = null;
  socket.addEventListener("message", (event) => {
    if (event.data === "pong") return;
    const f = JSON.parse(event.data as string);
    if (waiting?.is(f)) {
      waiting.resolve(f);
      waiting = null;
    } else if (!waiting) frames.push(f);
  });
  socket.accept();
  const next = (is: (f: any) => boolean) => {
    const idx = frames.findIndex(is);
    if (idx >= 0) return Promise.resolve(frames.splice(0, idx + 1).at(-1));
    frames.length = 0;
    return new Promise<any>((resolve) => (waiting = { is, resolve }));
  };
  await next((f) => f.type === "state");
  return {
    id: st.id,
    socket,
    next,
    async drain(): Promise<any[]> {
      await h.settled();
      await h.heard(socket);
      return frames.splice(0);
    },
  };
}

test("personal lock CAS prevents silent second genesis, pushes stateless wakeups, enforces station isolation, and supports prior reclaim", async () => {
  const h = await harness();
  try {
    const aliceTok = await h.login("alice");
    const bobTok = await h.login("bob");
    const alice = h.as(aliceTok);
    const bob = h.as(bobTok);
    const aliceSub = aliceTok.subject;

    // Alice owns ws1; Bob owns ws2 (Alice is NOT a member of ws2).
    const ws1 = ((await (await alice("POST", "/v1/workspaces", { name: "AliceWS" })).json()) as any).id as string;
    const ws2 = ((await (await bob("POST", "/v1/workspaces", { name: "BobWS" })).json()) as any).id as string;
    const st1 = await enrollAndConnectStation(h, alice, ws1, "st1");
    const st2 = await enrollAndConnectStation(h, bob, ws2, "st2");
    const aliceEvents = await openEvents(h, aliceTok.access_token);
    await aliceEvents.take();
    await st1.drain();
    await st2.drain();

    assert.deepEqual(await (await alice("GET", "/v1/me/personal-lock")).json(), { head: null, entries: [] });

    const k1 = edKey(), k2 = edKey(), k3 = edKey(), k4 = edKey();
    const g1 = pEntry(aliceSub, k1, 0, null, "genesis", { sub: aliceSub, device: pDevice(k1, "11".repeat(32)) });
    const g1Hash = pHash(g1);

    // Create genesis A with cas: true.
    const created = await alice("POST", "/v1/me/personal-lock", { entries: [g1], cas: true });
    assert.equal(created.status, 200);
    const createdBody = (await created.json()) as any;
    assert.deepEqual(createdBody.head, { seq: 0, hash: g1Hash, genesis: g1Hash });
    assert.equal(createdBody.entries.length, 1);

    // Alice's /v1/events receives personal_lock; st1 receives stateless { type: "person_lock", sub }; st2 receives NOTHING.
    const devEvents = await aliceEvents.take();
    assert.ok(devEvents.some((e) => e.type === "personal_lock" && e.head?.hash === g1Hash), "device gets personal_lock event");
    const st1Frames = await st1.drain();
    assert.ok(st1Frames.some((f) => f.type === "person_lock" && f.sub === aliceSub && !("head" in f)), "member station gets stateless person_lock wakeup");
    const st2Frames = await st2.drain();
    assert.equal(st2Frames.filter((f) => f.type === "person_lock").length, 0, "unrelated workspace station gets no person_lock");

    // Concurrent second genesis B is refused with 409 lock_exists + current chain A.
    const g2 = pEntry(aliceSub, k2, 0, null, "genesis", { sub: aliceSub, device: pDevice(k2, "22".repeat(32)) });
    const conflictGenesis = await alice("POST", "/v1/me/personal-lock", { entries: [g2], cas: true });
    assert.equal(conflictGenesis.status, 409);
    const conflictGenesisBody = (await conflictGenesis.json()) as any;
    assert.equal(conflictGenesisBody.error, "lock_exists");
    assert.deepEqual(conflictGenesisBody.head, { seq: 0, hash: g1Hash, genesis: g1Hash });
    assert.deepEqual(conflictGenesisBody.entries, [g1]);

    // Append seq=1 on genesis A.
    const e1 = pEntry(aliceSub, k1, 1, g1Hash, "device", pDevice(k2, "22".repeat(32)));
    const e1Hash = pHash(e1);
    const appended = await alice("POST", "/v1/me/personal-lock", { entries: [e1], cas: true });
    assert.equal(appended.status, 200);
    assert.deepEqual(((await appended.json()) as any).head, { seq: 1, hash: e1Hash, genesis: g1Hash });

    // Stale fork at seq=1 fails with 409 lock_conflict + latest chain [g1, e1].
    const fork1 = pEntry(aliceSub, k1, 1, g1Hash, "device", pDevice(k3, "33".repeat(32)));
    const forkRes = await alice("POST", "/v1/me/personal-lock", { entries: [fork1], cas: true });
    assert.equal(forkRes.status, 409);
    const forkBody = (await forkRes.json()) as any;
    assert.equal(forkBody.error, "lock_conflict");
    assert.deepEqual(forkBody.head, { seq: 1, hash: e1Hash, genesis: g1Hash });
    assert.equal(forkBody.entries.length, 2);

    // Station presence: authoritative person_lock.get reads Account DO directly (incremental on matching genesis, full on mismatch).
    st1.socket.send(JSON.stringify({ type: "person_lock.get", sub: aliceSub, genesis: g1Hash, after: 0 }));
    const deltaFrame = await st1.next((f) => f.type === "person_lock" && Array.isArray(f.entries));
    assert.deepEqual(deltaFrame.entries, [e1], "incremental slice after seq=0");
    assert.deepEqual(deltaFrame.head, { seq: 1, hash: e1Hash, genesis: g1Hash });

    st1.socket.send(JSON.stringify({ type: "person_lock.get", sub: aliceSub, genesis: "ff".repeat(32), after: 5 }));
    const fullFrame = await st1.next((f) => f.type === "person_lock" && Array.isArray(f.entries));
    assert.deepEqual(fullFrame.entries, [g1, e1], "genesis mismatch returns full chain");

    st2.socket.send(JSON.stringify({ type: "person_lock.get", sub: aliceSub }));
    assert.equal((await st2.drain()).filter((f) => f.type === "person_lock").length, 0, "non-member station cannot read personal lock");

    // Explicit replace with matching current genesis succeeds and pushes new head.
    const replaced = await alice("POST", "/v1/me/personal-lock", { entries: [g2], cas: true, replace: g1Hash });
    assert.equal(replaced.status, 200);
    const g2Hash = pHash(g2);
    assert.deepEqual(((await replaced.json()) as any).head, { seq: 0, hash: g2Hash, genesis: g2Hash });
    const afterReplace = await aliceEvents.take();
    assert.ok(afterReplace.some((e) => e.type === "personal_lock" && e.head?.genesis === g2Hash));
    await st1.drain();

    // Even after a second spam replace (g2 -> g3), live device k1 on original chain g1 reclaims active!
    const g3 = pEntry(aliceSub, k3, 0, null, "genesis", { sub: aliceSub, device: pDevice(k3, "33".repeat(32)) });
    assert.equal((await alice("POST", "/v1/me/personal-lock", { entries: [g3], cas: true, replace: g2Hash })).status, 200);
    await aliceEvents.take();
    await st1.drain();

    const e2Reclaim = pEntry(aliceSub, k1, 2, e1Hash, "device", pDevice(k4, "44".repeat(32)));
    const reclaimed = await alice("POST", "/v1/me/personal-lock", { entries: [e2Reclaim], cas: true });
    assert.equal(reclaimed.status, 200);
    const reclaimedJson = (await reclaimed.json()) as any;
    assert.equal(reclaimedJson.reclaimed, true);
    assert.equal(reclaimedJson.head.genesis, g1Hash);
    assert.equal(reclaimedJson.head.seq, 2);
    const afterReclaim = await aliceEvents.take();
    assert.ok(afterReclaim.some((e) => e.type === "personal_lock" && e.head?.genesis === g1Hash && e.head?.seq === 2));
    const st1AfterReclaim = await st1.drain();
    assert.ok(st1AfterReclaim.some((f) => f.type === "person_lock" && f.sub === aliceSub));
  } finally {
    await h.close();
  }
});

test("workspace lock cas: true latches lock_strict (blocking keep: true forks), returns 409 conflict chain, and survives move import", async () => {
  const h = await harness();
  const into = await harness({ moving: true, signingKey: h.signingKey });
  try {
    const aliceTok = await h.login("alice");
    const alice = h.as(aliceTok);
    const ws1 = ((await (await alice("POST", "/v1/workspaces", { name: "WS1" })).json()) as any).id as string;
    const st1 = await enrollAndConnectStation(h, alice, ws1, "st1");
    await st1.drain();

    const owner = signer("alice");
    const g = await owner.genesis(ws1);
    const e1 = await owner.entry(ws1, g, "member", { sub: "bob", email: "bob@example.test", role: "member" });
    const competing = await owner.entry(ws1, g, "member", { sub: "carol", email: "carol@example.test", role: "member" });

    // Commit [g, e1] with cas: true -> latches lock_strict for genesis g.
    assert.equal((await alice("POST", `/v1/workspaces/${ws1}/lock`, { entries: [g, e1], cas: true })).status, 200);
    await st1.next((f) => f.type === "state" && f.lock?.seq === 1);

    // Competing fork without keep returns 409 lock_fork + current { head, entries }.
    const forkRes = await alice("POST", `/v1/workspaces/${ws1}/lock`, { entries: [competing], cas: true });
    assert.equal(forkRes.status, 409);
    const forkBody = (await forkRes.json()) as any;
    assert.equal(forkBody.error, "lock_fork");
    assert.equal(forkBody.head.seq, 1);
    assert.equal(forkBody.entries.length, 2);

    // Legacy keep: true over HTTP CANNOT fork-switch a strict-latched workspace lock.
    const keepHttp = await alice("POST", `/v1/workspaces/${ws1}/lock`, { entries: [g, competing], keep: true });
    assert.equal(keepHttp.status, 409);
    assert.equal(((await keepHttp.json()) as any).error, "lock_fork");

    // Legacy station lock.put with keep: true CANNOT fork-switch either.
    st1.socket.send(JSON.stringify({ type: "lock.put", entries: [g, competing], keep: true }));
    const stateAfterPut = await st1.next((f) => f.type === "state");
    assert.equal(stateAfterPut.lock.hash, entryHash(e1 as unknown as Entry));

    // Full cloud move export -> import preserves lock_strict and keeps destination strict.
    const exported = await (await h.fetch("/v1/admin/move/export", { method: "POST", headers: { authorization: `Bearer ${h.adminToken}` } })).json() as any;
    assert.equal(exported.directory.lock_strict.length, 1);
    const imported = await into.fetch("/v1/admin/move/import", {
      method: "POST",
      headers: { authorization: `Bearer ${into.adminToken}`, "content-type": "application/json" },
      body: JSON.stringify(exported),
    });
    assert.equal(imported.status, 200);
    const dirInto = await into.object("DIRECTORY", "primary");
    const keepAfterMove = await dirInto.appendLock(aliceTok.subject, ws1, [g, competing], true, false) as { refused?: string; status?: number };
    assert.equal(keepAfterMove.status, 409, "lock_strict remains enforced after cloud move import");
    assert.equal(keepAfterMove.refused, "lock_fork");
  } finally {
    await h.close();
    await into.close();
  }
});
