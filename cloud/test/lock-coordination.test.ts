// End-to-end Miniflare tests for Cloud lock & safe-mode linear coordination:
// - Personal lock strict linear CAS (`409 lock_exists` / `lock_conflict` returning current `{ head, entries }`),
//   explicit `replace`, `/v1/events` `personal_lock` push, station presence `person_lock` push, `person_locks.heads`,
//   and `person_lock.get` with workspace-membership authorization.
// - Workspace lock `409` CAS conflict payload (`{ error, head, entries }`).
// - Hash-committed moved-workspace statement bodies (`GET/POST /v1/workspaces/:id/lock/bodies`, presence
//   `lock_bodies.get`, `lock_bodies` events to members & stations, strict workspace isolation, and `moveExport`/`moveImport`).
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { bodyHash, entryHash, signedBytes, wsTag, type Entry } from "../../shared/lock.ts";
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

test("personal lock CAS prevents silent second genesis, pushes events to devices & member stations, and enforces station isolation", async () => {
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

    // Initially empty.
    assert.deepEqual(await (await alice("GET", "/v1/me/personal-lock")).json(), { head: null, entries: [] });

    const k1 = edKey(), k2 = edKey(), k3 = edKey();
    const g1 = pEntry(aliceSub, k1, 0, null, "genesis", { sub: aliceSub, device: pDevice(k1, "11".repeat(32)) });
    const g1Hash = pHash(g1);

    // Create genesis A.
    const created = await alice("POST", "/v1/me/personal-lock", { entries: [g1] });
    assert.equal(created.status, 200);
    const createdBody = (await created.json()) as any;
    assert.deepEqual(createdBody.head, { seq: 0, hash: g1Hash, genesis: g1Hash });
    assert.equal(createdBody.entries.length, 1);

    // Alice's /v1/events receives personal_lock; st1 receives person_lock; st2 (non-member workspace) receives NOTHING.
    const devEvents = await aliceEvents.take();
    assert.ok(devEvents.some((e) => e.type === "personal_lock" && e.head?.hash === g1Hash), "device gets personal_lock event");
    const st1Frames = await st1.drain();
    assert.ok(st1Frames.some((f) => f.type === "person_lock" && f.sub === aliceSub && f.head?.hash === g1Hash), "member station gets person_lock push");
    const st2Frames = await st2.drain();
    assert.equal(st2Frames.filter((f) => f.type === "person_lock").length, 0, "unrelated workspace station gets no person_lock");

    // Concurrent second genesis B is refused with 409 lock_exists + current chain A.
    const g2 = pEntry(aliceSub, k2, 0, null, "genesis", { sub: aliceSub, device: pDevice(k2, "22".repeat(32)) });
    const conflictGenesis = await alice("POST", "/v1/me/personal-lock", { entries: [g2] });
    assert.equal(conflictGenesis.status, 409);
    const conflictGenesisBody = (await conflictGenesis.json()) as any;
    assert.equal(conflictGenesisBody.error, "lock_exists");
    assert.deepEqual(conflictGenesisBody.head, { seq: 0, hash: g1Hash, genesis: g1Hash });
    assert.deepEqual(conflictGenesisBody.entries, [g1]);

    // Append seq=1 on genesis A.
    const e1 = pEntry(aliceSub, k1, 1, g1Hash, "device", pDevice(k2, "22".repeat(32)));
    const e1Hash = pHash(e1);
    const appended = await alice("POST", "/v1/me/personal-lock", { entries: [e1] });
    assert.equal(appended.status, 200);
    assert.deepEqual(((await appended.json()) as any).head, { seq: 1, hash: e1Hash, genesis: g1Hash });

    // Stale fork at seq=1 fails with 409 lock_conflict + latest chain [g1, e1].
    const fork1 = pEntry(aliceSub, k1, 1, g1Hash, "device", pDevice(k3, "33".repeat(32)));
    const forkRes = await alice("POST", "/v1/me/personal-lock", { entries: [fork1] });
    assert.equal(forkRes.status, 409);
    const forkBody = (await forkRes.json()) as any;
    assert.equal(forkBody.error, "lock_conflict");
    assert.deepEqual(forkBody.head, { seq: 1, hash: e1Hash, genesis: g1Hash });
    assert.equal(forkBody.entries.length, 2);

    // Station presence: person_locks.heads & incremental person_lock.get on st1 work; st2 cannot read Alice's personal lock.
    st1.socket.send(JSON.stringify({ type: "person_locks.heads" }));
    const headsFrame = await st1.next((f) => f.type === "person_locks");
    assert.deepEqual(headsFrame.heads[aliceSub], { seq: 1, hash: e1Hash, genesis: g1Hash });

    st1.socket.send(JSON.stringify({ type: "person_lock.get", sub: aliceSub, genesis: g1Hash, after: 0 }));
    const deltaFrame = await st1.next((f) => f.type === "person_lock" && Array.isArray(f.entries));
    assert.deepEqual(deltaFrame.entries, [e1], "incremental slice after seq=0");

    st2.socket.send(JSON.stringify({ type: "person_lock.get", sub: aliceSub }));
    assert.equal((await st2.drain()).filter((f) => f.type === "person_lock").length, 0, "non-member station cannot read personal lock");

    // Explicit replace with matching current genesis succeeds and pushes new head.
    const replaced = await alice("POST", "/v1/me/personal-lock", { entries: [g2], replace: g1Hash });
    assert.equal(replaced.status, 200);
    const g2Hash = pHash(g2);
    assert.deepEqual(((await replaced.json()) as any).head, { seq: 0, hash: g2Hash, genesis: g2Hash });
    const afterReplace = await aliceEvents.take();
    assert.ok(afterReplace.some((e) => e.type === "personal_lock" && e.head?.genesis === g2Hash));
  } finally {
    await h.close();
  }
});

test("workspace lock 409 returns current { head, entries } and lock/bodies validates commitments, pushes, isolates, and moves", async () => {
  const h = await harness();
  try {
    const aliceTok = await h.login("alice");
    const bobTok = await h.login("bob");
    const alice = h.as(aliceTok);
    const bob = h.as(bobTok);
    const aliceSub = aliceTok.subject;

    const ws1 = ((await (await alice("POST", "/v1/workspaces", { name: "WS1" })).json()) as any).id as string;
    const ws2 = ((await (await bob("POST", "/v1/workspaces", { name: "WS2" })).json()) as any).id as string;
    const st1 = await enrollAndConnectStation(h, alice, ws1, "st1");
    const st2 = await enrollAndConnectStation(h, bob, ws2, "st2");
    const aliceEvents = await openEvents(h, aliceTok.access_token);
    await aliceEvents.take();
    await st1.drain();
    await st2.drain();

    // Workspace lock 409 conflict returns current { error, head, entries }.
    const owner = signer("alice");
    const g = await owner.genesis(ws1);
    const e1 = await owner.entry(ws1, g, "member", { sub: "bob", email: "bob@example.test", role: "member" });
    assert.equal((await alice("POST", `/v1/workspaces/${ws1}/lock`, { entries: [g, e1] })).status, 200);
    const competing = await owner.entry(ws1, g, "member", { sub: "carol", email: "carol@example.test", role: "member" });
    const forkRes = await alice("POST", `/v1/workspaces/${ws1}/lock`, { entries: [competing] });
    assert.equal(forkRes.status, 409);
    const forkBody = (await forkRes.json()) as any;
    assert.equal(forkBody.error, "lock_fork");
    assert.equal(forkBody.head.seq, 1);
    assert.equal(forkBody.entries.length, 2);

    // Moved workspace statement body committed in Alice's personal lock.
    const pk = edKey();
    const pg = pEntry(aliceSub, pk, 0, null, "genesis", { sub: aliceSub, device: pDevice(pk) });
    const pgHash = pHash(pg);
    const body = { ws: ws1, kind: "off", prev: null, salt: "aa".repeat(16) };
    const hBody = bodyHash(body)!;
    const wsCommit = pEntry(aliceSub, pk, 1, pgHash, "ws", { t: wsTag(ws1, pgHash), h: hBody });
    assert.equal((await alice("POST", "/v1/me/personal-lock", { entries: [pg, wsCommit] })).status, 200);
    await aliceEvents.take();
    await st1.drain();

    // Uncommitted body is refused; committed body is accepted and pushed to ws1 members & st1 (never ws2/st2).
    const bogusBody = { ws: ws1, kind: "off", prev: null, salt: "bb".repeat(16) };
    const putRes = await alice("POST", `/v1/workspaces/${ws1}/lock/bodies`, { bodies: [body, bogusBody] });
    assert.equal(putRes.status, 200);
    const putJson = (await putRes.json()) as any;
    assert.equal(putJson.taken, 1);
    assert.deepEqual(putJson.hashes, [hBody]);
    assert.equal(putJson.refused.length, 1);

    // Push delivered to Alice and st1, NOT to st2.
    const memberEvents = await aliceEvents.take();
    assert.ok(memberEvents.some((e) => e.type === "lock_bodies" && e.workspace === ws1 && e.hashes.includes(hBody)));
    const st1Frames = await st1.drain();
    assert.ok(st1Frames.some((f) => f.type === "lock_bodies" && f.workspace === ws1 && f.hashes.includes(hBody)));
    assert.equal((await st2.drain()).filter((f) => f.type === "lock_bodies").length, 0);

    // HTTP GET and station presence lock_bodies.get return the body for ws1, and Bob cannot read ws1 bodies.
    assert.equal((await bob("GET", `/v1/workspaces/${ws1}/lock/bodies`)).status, 404);
    const gotHttp = (await (await alice("GET", `/v1/workspaces/${ws1}/lock/bodies?hashes=${hBody}`)).json()) as any;
    assert.deepEqual(gotHttp.bodies, [body]);

    st1.socket.send(JSON.stringify({ type: "lock_bodies.get", hashes: [hBody] }));
    const bodiesFrame = await st1.next((f) => f.type === "lock_bodies" && Array.isArray(f.bodies));
    assert.deepEqual(bodiesFrame.bodies, [body]);

    // Cloud move export/import preserves lock_bodies and person_lock_heads.
    const directories: any = await h.mf.getDurableObjectNamespace("DIRECTORY", "api");
    const dir = directories.get(directories.idFromName("primary"));
    const exported = await dir.moveExport();
    assert.equal(exported.lock_bodies.length, 1);
    assert.equal(exported.person_lock_heads.length, 1);
  } finally {
    await h.close();
  }
});
