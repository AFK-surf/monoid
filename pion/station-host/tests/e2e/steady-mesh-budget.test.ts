// A station of five workspaces (a home and four joined, each with its signed lock), a 50 KB person-chains.json and
// 200 chats past `autoArchiveDays`, under asks of its agents' door and members' connections refused for want of a
// credential: once warm, it opens none of its mesh files, and what it reads and spends stays within a budget for each
// ask. Linux only (`/proc` and inotify). The budgets are per ask, never per second of the wall, so no wait decides
// them: a station that read its mesh files on every message spun at a core and megabytes a second of reads (W61); one
// that re-archived on every pass spun as well (W58).
import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, randomBytes, sign as nodeSign } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type Entry, entryHash, genesis, signedBytes } from "../../../../shared/lock.ts";
import { Store } from "../../../../station/src/store/store.ts";
import { binOf, fresh, given, launch, plane, readJson, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";
import { LineReader, makeGrantKeysAndSigner, writeLine } from "./member-door.ts";

setupRetireHarness();

const JOINED = ["w2", "w3", "w4", "w5"];
const WARM_ASKS = 200;
const ASKS = 800;
// What one ask may cost the station once warm, with whatever its own rounds, the presence socket and the refused
// connections beside it cost meanwhile: about 0.6 KB, 2 read calls and 2 ms of CPU here, where reading the mesh files
// once a message cost 30 KB and 72 calls. The CPU budget is a ceiling against a spinning loop, for slower runners.
const RCHAR_PER_ASK = 4096;
const SYSCR_PER_ASK = 16;
const CPU_MS_PER_ASK = 10;

function ed() {
  const key = generateKeyPairSync("ed25519").privateKey;
  const hex = Buffer.from(createPublicKey(key).export({ format: "jwk" }).x as string, "base64url").toString("hex");
  return { hex, id: `ed25519:${hex}`, sign: (bytes: Buffer) => nodeSign(null, bytes, key).toString("hex") };
}

function signed(e: Omit<Entry, "sig">, k: ReturnType<typeof ed>): Entry {
  return { ...e, sig: { key: k.id, alg: "Ed25519" as const, sig: k.sign(signedBytes(entryHash(e as Entry))) } } as Entry;
}

function workspaceLock(ws: string, station: string, cloudKeys: unknown) {
  const owner = ed();
  const body = {
    owner: "lin", origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: cloudKeys,
    members: [{ sub: "lin", email: "lin@example.com", role: "owner" }],
    devices: [{ id: ed().hex, sub: "lin", kind: "app", label: "Mac", sign_key: owner.id }],
    passkeys: [], stations: [{ key: station, name: "steady" }], gateways: [],
  };
  const entry = signed({ v: 1, ws, seq: 0, prev: null, at: 1000, kind: "genesis", body } as Omit<Entry, "sig">, owner);
  genesis(entry);
  return { entries: [entry] };
}

// Person chains as a station keeps them (`chains`: each person's log by its genesis), about 50 KB.
function personChains() {
  const chains: Record<string, Entry[]> = {};
  let i = 0;
  while (Buffer.byteLength(JSON.stringify({ chains })) < 50_000) {
    const k = ed();
    const g = signed({
      v: 1, ws: `person:p${i}`, seq: 0, prev: null, at: 1000 + i, kind: "genesis",
      body: { sub: `p${i}`, device: { key: k.id, id: ed().hex, label: `Device ${i}`, sign_key: k.id } },
    } as Omit<Entry, "sig">, k);
    chains[entryHash(g)] = [g];
    i++;
  }
  return { chains, heard: {}, aside: {} };
}

test("steady: a station of five workspaces opens no mesh file and stays within its read and CPU budget", {
  skip: process.platform !== "linux" ? "Linux only (/proc and inotify)" : skip, timeout: 60_000,
}, async () => {
  const { cpu, io, observeFiles, sample } = await import("../steady/linux.ts");
  const { grantKeys } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en", autoArchiveDays: 3 });
  const peers = [{ id: a.id, name: "steady", ips: [] as string[] }];
  const joined = JOINED.map(ws => ({ workspace: ws, workspace_name: "Joined " + ws, name: "steady", peers, revocations: [], grant_keys: grantKeys }));
  const membership = { workspace: "w1", workspace_name: "Home", name: "steady", peers, grant_keys: grantKeys, joined };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  const mesh = join(a.data, "mesh");
  mkdirSync(join(mesh, "locks"), { recursive: true });
  writeFileSync(join(mesh, "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const files: Record<string, string> = {
    cloud: join(mesh, "cloud.json"), lock: join(mesh, "lock.json"), personChains: join(mesh, "person-chains.json"),
  };
  writeFileSync(files.lock!, JSON.stringify(workspaceLock("w1", a.id, grantKeys)));
  for (const ws of JOINED) {
    files["lock-" + ws] = join(mesh, "locks", ws + ".json");
    writeFileSync(files["lock-" + ws]!, JSON.stringify(workspaceLock(ws, a.id, grantKeys)));
  }
  const chains = JSON.stringify(personChains());
  writeFileSync(files.personChains!, chains);
  assert.ok(chains.length >= 50_000 && chains.length < 60_000, String(chains.length));

  const station = await launch(a.data, a.app, { PATH: binOf("steady"), FAKE_OUT: fresh("out"), FAKE_STATION: "steady", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  let addon: any = null;
  let ep: any = null;
  try {
    const meshPort = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const now = Date.now();
    const store = Store.open(join(a.data, "stillfail.db"), join(a.data, "archive"), { currentTimeMillisUnsafe: () => Date.now() } as never);
    try {
      store.insertSession({ key: "s1", connect: "ember", runtime: "claude", profile: "cc", workspace: fresh("work"), token: "t1", createdAt: now, lastActiveAt: now });
      // Chats past autoArchiveDays: archived once, never again each pass.
      for (let i = 0; i < 200; i++) {
        const at = now - (5 + (i % 20)) * 86_400_000;
        store.insertSession({ key: `old${i}`, connect: "ember", runtime: "claude", profile: "cc", workspace: fresh("w"), token: `old-${i}`, createdAt: at, lastActiveAt: at });
      }
    } finally { store.close(); }

    let id = 0;
    const ask = async () => {
      const r = await fetch(`http://127.0.0.1:${station.door}/mcp`, {
        method: "POST", headers: { "content-type": "application/json", authorization: "Bearer t1" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: "station_list", arguments: {} } }),
        signal: AbortSignal.timeout(10_000),
      });
      assert.equal(r.status, 200);
      await r.arrayBuffer();
    };
    if (process.env.STILLFAIL_MESH_NATIVE) {
      const { loadAddon } = await import("../../../../station/test/support/mesh/endpoint.ts");
      addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE]);
      ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
    }
    // A member's device with no credential: refused at the hello, again and again.
    const refused = async () => {
      if (!ep) return;
      let conn: any = null;
      try {
        conn = await ep.connect({ id: a.id, relays: [], ips: [`127.0.0.1:${meshPort}`] }, Buffer.from("stillfail/admin/1"));
        const ctrl = await conn.openBi();
        await writeLine(ctrl, { credential: "not-a-credential" });
        await new LineReader(ctrl).line();
      } catch {
        // (refused: what the station answers, or how it closes, is not this test's)
      } finally { conn?.close(0, ""); }
    };
    // Two askers until `n` asks were answered, a refused member's connection after another beside them.
    let refusals = 0;
    const run = async (n: number) => {
      let left = n;
      let done = false;
      const asker = async () => { while (left > 0) { left--; await ask(); } };
      const refuser = async () => { while (!done) { await refused(); refusals++; } };
      const r = ep ? refuser() : Promise.resolve();
      await Promise.all([asker(), asker()]);
      done = true;
      await r;
    };
    await run(WARM_ASKS);
    const opens = await observeFiles(files);
    try {
      const pid = station.child.pid!;
      const before = await opens.read();
      const [s0, i0, r0] = [sample(pid), io(pid), refusals];
      await run(ASKS);
      const [s1, i1] = [sample(pid), io(pid)];
      const after = await opens.read();
      const secs = (i1.ms - i0.ms) / 1000;
      const opened = Object.fromEntries(Object.keys(files).map(k => [k, after[k]! - before[k]!]));
      const cpuMs = cpu(s0, s1) * (s1.ms - s0.ms) / 100;
      const result = {
        opened, asks: ASKS, refusals: refusals - r0, secs: Number(secs.toFixed(2)),
        rcharPerAsk: Math.round((i1.rchar - i0.rchar) / ASKS), syscrPerAsk: Number(((i1.syscr - i0.syscr) / ASKS).toFixed(1)),
        cpuMsPerAsk: Number((cpuMs / ASKS).toFixed(3)), cpuPercent: Number(cpu(s0, s1).toFixed(1)),
        rcharPerSec: Math.round((i1.rchar - i0.rchar) / secs), syscrPerSec: Math.round((i1.syscr - i0.syscr) / secs),
        readBytes: i1.readBytes - i0.readBytes, personChainsBytes: chains.length,
      };
      console.log("steady mesh budget " + JSON.stringify(result));
      assert.deepEqual(opened, Object.fromEntries(Object.keys(files).map(k => [k, 0])), "no mesh file opened once warm: " + JSON.stringify(result));
      assert.ok(result.rcharPerAsk < RCHAR_PER_ASK, "bytes read an ask: " + JSON.stringify(result));
      assert.ok(result.syscrPerAsk < SYSCR_PER_ASK, "read calls an ask: " + JSON.stringify(result));
      assert.ok(result.cpuMsPerAsk < CPU_MS_PER_ASK, "CPU an ask: " + JSON.stringify(result));
    } finally { await opens.close(); }
  } finally {
    await ep?.close();
    await station.stop();
  }
});
