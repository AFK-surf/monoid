// Wave 6A offline device explicit new-root recovery (`lock.adoptNewRoot` & `LockView.replacedGenesis`):
// verifies fail-closed automatic reads, unanimous station replacement detection (including refusal heads and Pion
// stations omitting `"told"`), live station re-probe bypassing cached refusals, Cloud signature verification,
// single-station-still-on-old (`lock_old_root_alive`) / split-genesis / offline / Cloud-mismatch / forged-chain /
// disabled-chain / biometric-cancel rejection, and clean transition into pairing or immediate sync for both unmoved
// and moved workspace locks.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { ed25519 } from "@noble/curves/ed25519.js";
import { CoreError, HostError } from "../src/error.ts";
import { hooks } from "../src/core/execute.ts";
import { type Entry, type Head, Signer, entryHash, next, signedBytes } from "../src/lock.ts";
import { bodyHash, wsTag } from "../src/lock-moved.ts";
import { hex } from "../src/util.ts";
import { held, movedHere, read, safeNow } from "../src/views/lock.ts";
import { ME, PHONE, elsewhere, genesis as wsGenesis, grant, rig } from "./lock-rig.ts";

const S1 = "11".repeat(32);
const S2 = "22".repeat(32);
const S3 = "33".repeat(32);

function makeSigner(byte: number) {
  const seed = new Uint8Array(32).fill(byte);
  return {
    id: `ed25519:${hex(ed25519.getPublicKey(seed))}`,
    signBytes: (b: Uint8Array) => hex(ed25519.sign(b, seed)),
  };
}

function signEntry(signer: { id: string; signBytes(b: Uint8Array): string }, base: Omit<Entry, "sig">): Entry {
  return { ...base, sig: { key: signer.id, alg: "Ed25519", sig: signer.signBytes(signedBytes(entryHash(base))) } };
}

function headOf(chain: readonly Entry[]): Head {
  return { seq: chain.length - 1, hash: entryHash(chain[chain.length - 1]!), genesis: entryHash(chain[0]!) };
}

type FakeStationMode =
  | { kind: "admit"; chain: Entry[]; pion?: boolean; logs?: { genesis: string; entries: Entry[] }[]; bodies?: unknown[] }
  | { kind: "refuse"; head: Head | null; left?: { approvers: string[]; apps: boolean; first: boolean; v: number } }
  | { kind: "empty" }
  | { kind: "offline" };

interface AdoptWorld {
  r: Awaited<ReturnType<typeof rig>>;
  oldChain: Entry[];
  oldGenesis: string;
  stations: Map<string, FakeStationMode>;
  probeCounts: Map<string, number>;
  asks: string[];
  setAskCancel: (cancel: boolean) => void;
  setCloudOverride: (fn: ((method: string, path: string) => unknown) | null) => void;
  runRead: () => Promise<void>;
  lockTopic: () => Promise<any>;
}

async function setupAdoptWorld(opts: {
  stationIds?: string[];
  listedIds?: string[];
  moved?: boolean;
  oldIncludesMe?: boolean;
} = {}): Promise<AdoptWorld> {
  const stationIds = opts.stationIds ?? [S1, S2];
  const listedIds = opts.listedIds ?? stationIds;
  const g = grant();
  const asks: string[] = [];
  let cancelAsk = false;
  let ownerSigner: Signer | null = null;
  let oldChain: Entry[] = [];
  const rootSigner = makeSigner(0x41);
  let movedLogs: { genesis: string; entries: Entry[] }[] = [];
  let movedBodies: unknown[] = [];

  const r = await rig(
    (signer) => {
      ownerSigner = signer;
      const g0 = wsGenesis(
        "ws",
        signer,
        opts.oldIncludesMe ?? true,
        stationIds.map((key, i) => ({ key, name: `st-${i + 1}` })),
        g.keys,
        ME,
        [{ id: PHONE, sub: "s2", kind: "app", label: "Pixel 8" }],
      );
      if (!opts.moved) {
        oldChain = [g0];
        return { ws: g0 };
      }
      const p0 = signEntry(rootSigner, next("person:s1", null, 1000, "genesis", {
        sub: "s1",
        device: { key: rootSigner.id, id: "aa".repeat(32), label: "root-app" },
      }));
      const pRoot = entryHash(p0);
      const openBody = {
        ws: "ws",
        kind: "open",
        origins: ["https://stillfail.test"],
        rp_id: "stillfail.test",
        cloud_keys: g.keys,
        email: "a@x.com",
        prev: null,
        salt: "01".repeat(16),
      };
      const stBodies = stationIds.map((key, i) => ({
        ws: "ws",
        kind: "station",
        key,
        prev: null as string | null,
        salt: (i + 2).toString(16).padStart(2, "0").repeat(16),
      }));
      const allBodies: Record<string, unknown>[] = [openBody, ...stBodies];
      for (let i = 1; i < allBodies.length; i++) {
        allBodies[i]!.prev = bodyHash(allBodies[i - 1]!);
      }
      const pChain: Entry[] = [p0];
      for (const b of allBodies) {
        pChain.push(signEntry(rootSigner, next("person:s1", headOf(pChain), 1001, "ws", { t: wsTag("ws", pRoot), h: bodyHash(b)! })));
      }
      movedLogs = [{ genesis: pRoot, entries: pChain }];
      movedBodies = allBodies;
      const m1 = signEntry(signer, next("ws", headOf([g0]), 1002, "moved", { root: pRoot }));
      oldChain = [g0, m1];
      return { ws: g0 };
    },
    (host) => {
      host.secureAsk = (reason: string) =>
        Effect.suspend(() => {
          asks.push(reason);
          if (cancelAsk) return Effect.fail(new HostError("user_cancelled"));
          return Effect.void;
        });
    },
    listedIds,
  );
  assert.ok(ownerSigner !== null);
  r.cloud.chains.set("ws", [...oldChain]);

  const inner = r.core.inner;
  const stations = new Map<string, FakeStationMode>(
    listedIds.map((id) => [
      id,
      stationIds.includes(id)
        ? { kind: "admit", chain: [...oldChain], ...(opts.moved ? { logs: movedLogs, bodies: movedBodies } : {}) }
        : { kind: "empty" },
    ]),
  );
  const probeCounts = new Map<string, number>();

  // Intercept station requests while preserving real `hooks.lockWaiting` + `hooks.lockRefused` semantics!
  const originalCall = inner.stations.requests.call.bind(inner.stations.requests);
  inner.stations.requests.call = ((addr: { toString(): string }, method: string, path: string, body: unknown, ...rest: unknown[]) => {
    const [ws, id] = addr.toString().split("/");
    if (ws === "ws" && id !== undefined && stations.has(id) && path.startsWith("/lock")) {
      return Effect.suspend((): Effect.Effect<unknown, CoreError> => {
        const waits = hooks.lockWaiting?.(inner, ws, id);
        if (waits) return Effect.fail(waits);
        probeCounts.set(id, (probeCounts.get(id) ?? 0) + 1);
        const mode = stations.get(id)!;
        if (mode.kind === "offline") return Effect.fail(new CoreError("network", "station unreachable"));
        if (mode.kind === "refuse") {
          const err = hooks.lockRefused?.(inner, ws, id, mode.head, mode.left ? { left: mode.left } : undefined)
            ?? new CoreError("lock_unconfirmed", "refused");
          return Effect.fail(err);
        }
        const serves = mode.kind === "admit" && mode.pion ? ["person", "devices", "forks", "bodies", "heads", "builds"] : ["person", "devices", "told", "bodies", "logs"];
        if (method === "GET" && (path === "/lock" || path.startsWith("/lock?after="))) {
          if (mode.kind === "empty") return Effect.succeed({ head: null, entries: [], serves });
          const after = path === "/lock" ? -1 : Number(path.split("=")[1]);
          return Effect.succeed({ head: headOf(mode.chain), entries: mode.chain.filter((e) => e.seq > after), serves });
        }
        if (method === "GET" && path === "/lock/devices") return Effect.succeed({ devices: [] });
        if (method === "GET" && path === "/lock/bodies") return Effect.succeed({ bodies: mode.kind === "admit" ? (mode.bodies ?? []) : [], lacking: [] });
        if (method === "GET" && path === "/lock/logs") return Effect.succeed({ chains: mode.kind === "admit" ? (mode.logs ?? []) : [] });
        if (method === "GET" && path === "/lock/person") return Effect.succeed({ chains: [] });
        return Effect.fail(new CoreError("http_404", "no route", 404));
      });
    }
    return (originalCall as (...a: unknown[]) => unknown)(addr, method, path, body, ...rest);
  }) as typeof inner.stations.requests.call;

  let cloudOverride: ((method: string, path: string) => unknown) | null = null;
  const origReq = inner.provider.request.bind(inner.provider);
  inner.provider.request = ((sub: string, method: string, path: string, body: unknown, ctx?: unknown) => {
    if (cloudOverride !== null && path.includes("/v1/workspaces/ws/lock")) {
      const out = cloudOverride(method, path);
      if (out instanceof CoreError) return Effect.fail(out);
      if (out !== undefined) return Effect.succeed(out);
    }
    return origReq(sub, method, path, body, ctx as never);
  }) as typeof inner.provider.request;

  const runRead = async () => {
    let done = false;
    let failed: unknown;
    inner.runner.fork(Effect.match(read(inner, "ws"), { onSuccess: () => { done = true; }, onFailure: (e) => { failed = e; done = true; } }));
    await r.host.time.passUntil(10_000, () => done);
    assert.ok(done, "read timed out");
    if (failed !== undefined) throw failed;
    await r.host.time.pass(50);
  };

  // Pin oldChain as station-confirmed on Device B.
  await runRead();
  const initial = held(inner, "ws");
  assert.equal(initial?.head?.genesis, entryHash(oldChain[0]!));
  assert.notEqual(initial?.cloudOnly, true);
  assert.equal(safeNow(inner, "ws"), true);
  if (opts.moved) assert.equal(movedHere(inner, "ws"), true);

  const lockTopic = await r.watch({ topic: "lock", workspace: "ws" });
  return {
    r,
    oldChain,
    oldGenesis: entryHash(oldChain[0]!),
    stations,
    probeCounts,
    asks,
    setAskCancel: (c) => { cancelAsk = c; },
    setCloudOverride: (fn) => { cloudOverride = fn; },
    runRead,
    lockTopic,
  };
}

function makeNewChain(opts: { stationIds?: string[]; withMe?: boolean; extraDevice?: boolean; disabled?: boolean; signerByte?: number } = {}) {
  const s = opts.signerByte !== undefined ? makeSigner(opts.signerByte) : elsewhere();
  const g = grant();
  const stationIds = opts.stationIds ?? [S1, S2];
  const g0 = wsGenesis(
    "ws",
    s,
    opts.withMe ?? false,
    stationIds.map((key, i) => ({ key, name: `st-${i + 1}` })),
    g.keys,
    ME,
    [{ id: "ee".repeat(32), sub: "s1", kind: "app", label: "Owner New Mac", sign_key: s.id }],
  );
  const chain: Entry[] = [g0];
  if (opts.extraDevice) {
    chain.push(signEntry(s, next("ws", headOf(chain), 2000, "device", { id: PHONE, sub: "s2", kind: "app", label: "Pixel 9" })));
  }
  if (opts.disabled) {
    chain.push(signEntry(s, next("ws", headOf(chain), 2001, "disable", { reason: "turned off" })));
  }
  return { signer: s, chain, genesis: entryHash(g0), head: headOf(chain) };
}

test("unmoved offline device: unanimous refusal surfaces replacedGenesis, auto-read stays fail-closed, explicit adoptNewRoot recovers into pairing", async () => {
  const w = await setupAdoptWorld();
  const inner = w.r.core.inner;
  const fresh = makeNewChain({ withMe: false });
  w.r.cloud.chains.set("ws", [...fresh.chain]);

  // Only S1 switched to newGenesis while S2 is still on oldGenesis -> NOT replaced, auto-read keeps oldGenesis.
  w.stations.set(S1, { kind: "refuse", head: fresh.head });
  await w.runRead();
  assert.equal(held(inner, "ws")?.head?.genesis, w.oldGenesis);
  assert.equal((await w.lockTopic()).replacedGenesis, undefined);

  // Now S2 also switches to newGenesis (both refuse Device B on hello with newGenesis head).
  w.stations.set(S2, { kind: "refuse", head: fresh.head });
  await w.runRead();
  // Automatic reads MUST remain strictly fail-closed!
  assert.equal(held(inner, "ws")?.head?.genesis, w.oldGenesis);
  assert.equal((await w.lockTopic()).replacedGenesis, fresh.genesis);

  // Biometric cancel must reject with zero state mutation.
  w.setAskCancel(true);
  await assert.rejects(
    w.r.ask("lock.adoptNewRoot", { workspace: "ws", expectedGenesis: fresh.genesis }),
    (e: any) => e.code === "user_cancelled",
  );
  assert.equal(held(inner, "ws")?.head?.genesis, w.oldGenesis);
  assert.equal(w.asks.length, 1);

  // Confirm adoption: must perform a FRESH live probe (bypassing cached p.refused) on both stations.
  w.setAskCancel(false);
  const s1Before = w.probeCounts.get(S1) ?? 0;
  const s2Before = w.probeCounts.get(S2) ?? 0;
  const res = await w.r.ask("lock.adoptNewRoot", { workspace: "ws", expectedGenesis: fresh.genesis });
  assert.equal(res.adopted, true);
  assert.equal(res.genesis, fresh.genesis);
  assert.equal(res.head.hash, fresh.head.hash);
  assert.ok((w.probeCounts.get(S1) ?? 0) > s1Before, "S1 must be freshly probed despite cached refusal");
  assert.ok((w.probeCounts.get(S2) ?? 0) > s2Before, "S2 must be freshly probed despite cached refusal");

  // Local pin switched atomically, safeNow never dropped, replacedGenesis cleared, device enters waiting/pairing.
  assert.equal(held(inner, "ws")?.head?.genesis, fresh.genesis);
  assert.notEqual(held(inner, "ws")?.cloudOnly, true);
  assert.equal(safeNow(inner, "ws"), true);
  const viewAfter = await w.lockTopic();
  assert.equal(viewAfter.replacedGenesis, undefined);
  assert.equal(viewAfter.me.confirmed, false);
  assert.equal(viewAfter.me.waiting, true);

  // Idempotent repeat does NOT prompt biometrics again.
  const asksBefore = w.asks.length;
  const again = await w.r.ask("lock.adoptNewRoot", { workspace: "ws", expectedGenesis: fresh.genesis });
  assert.equal(again.adopted, false);
  assert.equal(again.genesis, fresh.genesis);
  assert.equal(w.asks.length, asksBefore);
});

test("fail-closed matrix: old root alive, offline required station, empty station, split genesis, stale cache, Cloud mismatch/forgery/disabled all rejected", async () => {
  const w = await setupAdoptWorld({ stationIds: [S1, S2] });
  const inner = w.r.core.inner;
  const fresh = makeNewChain({ withMe: false, signerByte: 0x51 });
  const third = makeNewChain({ withMe: false, signerByte: 0x52 });
  w.r.cloud.chains.set("ws", [...fresh.chain]);

  // First let both stations report newGenesis so p.heads & replacedGenesis are populated (testing stale-cache defense!).
  w.stations.set(S1, { kind: "refuse", head: fresh.head });
  w.stations.set(S2, { kind: "refuse", head: fresh.head });
  await w.runRead();
  assert.equal((await w.lockTopic()).replacedGenesis, fresh.genesis);

  // 1. S2 reverts to oldGenesis BEFORE adoptNewRoot -> live probe catches it and fails with lock_old_root_alive!
  w.stations.set(S2, { kind: "admit", chain: [...w.oldChain] });
  await assert.rejects(
    w.r.ask("lock.adoptNewRoot", { workspace: "ws", expectedGenesis: fresh.genesis }),
    (e: any) => e.code === "lock_old_root_alive",
  );
  assert.equal(held(inner, "ws")?.head?.genesis, w.oldGenesis);
  assert.equal((await w.lockTopic()).replacedGenesis, undefined);

  // 2. S2 offline -> lock_station_offline.
  w.stations.set(S2, { kind: "offline" });
  await assert.rejects(
    w.r.ask("lock.adoptNewRoot", { workspace: "ws", expectedGenesis: fresh.genesis }),
    (e: any) => e.code === "lock_station_offline",
  );
  assert.equal(held(inner, "ws")?.head?.genesis, w.oldGenesis);

  // 3. S2 empty (head: null) -> lock_station_offline.
  w.stations.set(S2, { kind: "empty" });
  await assert.rejects(
    w.r.ask("lock.adoptNewRoot", { workspace: "ws", expectedGenesis: fresh.genesis }),
    (e: any) => e.code === "lock_station_offline",
  );
  assert.equal(held(inner, "ws")?.head?.genesis, w.oldGenesis);

  // 4. Split genesis (S1=fresh, S2=third) -> lock_refused.
  w.stations.set(S2, { kind: "refuse", head: third.head });
  await assert.rejects(
    w.r.ask("lock.adoptNewRoot", { workspace: "ws", expectedGenesis: fresh.genesis }),
    (e: any) => e.code === "lock_refused",
  );
  assert.equal(held(inner, "ws")?.head?.genesis, w.oldGenesis);

  // Restore unanimous S1 + S2 on fresh for Cloud attack checks.
  w.stations.set(S2, { kind: "refuse", head: fresh.head });

  // 5. Cloud disagrees (serves thirdGenesis instead of fresh) -> lock_refused.
  w.r.cloud.chains.set("ws", [...third.chain]);
  await assert.rejects(
    w.r.ask("lock.adoptNewRoot", { workspace: "ws", expectedGenesis: fresh.genesis }),
    (e: any) => e.code === "lock_refused",
  );
  assert.equal(held(inner, "ws")?.head?.genesis, w.oldGenesis);

  // 6. Cloud unreachable -> lock_refused.
  w.setCloudOverride(() => new CoreError("network", "cloud down", 503));
  await assert.rejects(
    w.r.ask("lock.adoptNewRoot", { workspace: "ws", expectedGenesis: fresh.genesis }),
    (e: any) => e.code === "lock_refused",
  );
  assert.equal(held(inner, "ws")?.head?.genesis, w.oldGenesis);

  // 7. Malicious Cloud serves forged/tampered signature matching expectedGenesis hash -> lock_refused.
  const tampered: Entry = {
    ...fresh.chain[0]!,
    sig: { ...fresh.chain[0]!.sig, sig: "00".repeat(64) },
  };
  w.setCloudOverride(() => ({ head: { seq: 0, hash: entryHash(tampered), genesis: entryHash(tampered) }, entries: [tampered] }));
  await assert.rejects(
    w.r.ask("lock.adoptNewRoot", { workspace: "ws", expectedGenesis: entryHash(tampered) }),
    (e: any) => e.code === "lock_refused",
  );
  assert.equal(held(inner, "ws")?.head?.genesis, w.oldGenesis);

  // 8. Cloud serves a disabled newGenesis -> lock_refused.
  const disabledFresh = makeNewChain({ withMe: false, disabled: true, signerByte: 0x53 });
  w.stations.set(S1, { kind: "refuse", head: disabledFresh.head });
  w.stations.set(S2, { kind: "refuse", head: disabledFresh.head });
  w.setCloudOverride(() => ({ head: disabledFresh.head, entries: disabledFresh.chain }));
  await assert.rejects(
    w.r.ask("lock.adoptNewRoot", { workspace: "ws", expectedGenesis: disabledFresh.genesis }),
    (e: any) => e.code === "lock_refused",
  );
  assert.equal(held(inner, "ws")?.head?.genesis, w.oldGenesis);

  // 9. Invalid expectedGenesis format fails immediately before prompting biometrics.
  const asksBefore = w.asks.length;
  await assert.rejects(
    w.r.ask("lock.adoptNewRoot", { workspace: "ws", expectedGenesis: "not-a-hex64" }),
    (e: any) => e.code === "invalid_params",
  );
  assert.equal(w.asks.length, asksBefore);
});

test("moved workspace lock: clears stale lockLogs/lockBodies on adoption and handles admitted + Pion stations + linear extension", async () => {
  const w = await setupAdoptWorld({ stationIds: [S1, S2], moved: true });
  const inner = w.r.core.inner;
  // Confirm stale moved logs & bodies exist before adoption.
  assert.ok(Array.isArray((inner.data.record("lockLogs", "ws") as any)?.logs));
  assert.ok(((inner.data.record("lockLogs", "ws") as any).logs as unknown[]).length > 0);
  assert.ok(((inner.data.record("lockBodies", "ws") as any).bodies as unknown[]).length > 0);

  // New root admits Device B (`withMe: true`), Cloud at seq 0, admitted Pion station S1 & Node station S2 at seq 1.
  const freshFull = makeNewChain({ stationIds: [S1, S2], withMe: true, extraDevice: true, signerByte: 0x61 });
  w.r.cloud.chains.set("ws", [freshFull.chain[0]!]);
  w.stations.set(S1, { kind: "admit", chain: [...freshFull.chain], pion: true });
  w.stations.set(S2, { kind: "admit", chain: [...freshFull.chain] });

  await w.runRead();
  // Even admitted stations on newGenesis MUST NOT auto-replace pinned moved oldGenesis!
  assert.equal(held(inner, "ws")?.head?.genesis, w.oldGenesis);
  assert.equal((await w.lockTopic()).replacedGenesis, freshFull.genesis);

  // Explicit adoptNewRoot succeeds, adopts linear seq-1 chain from admitted station, and wipes stale moved logs/bodies.
  const res = await w.r.ask("lock.adoptNewRoot", { workspace: "ws", expectedGenesis: freshFull.genesis });
  assert.equal(res.adopted, true);
  assert.equal(res.genesis, freshFull.genesis);
  assert.equal(res.head.seq, 1);
  assert.equal(res.head.hash, freshFull.head.hash);
  assert.equal(held(inner, "ws")?.head?.genesis, freshFull.genesis);
  assert.equal(held(inner, "ws")?.head?.seq, 1);
  assert.equal(inner.data.record("lockLogs", "ws"), undefined);
  assert.equal(inner.data.record("lockBodies", "ws"), undefined);
  assert.equal((await w.lockTopic()).replacedGenesis, undefined);
  assert.equal((await w.lockTopic()).me.confirmed, true);
});

test("unprotected extra station: head:null does not block adoption, but holding oldGenesis still triggers lock_old_root_alive", async () => {
  // S1 and S2 are protected by oldGenesis; S3 is listed by workspace view as an unprotected station.
  const w = await setupAdoptWorld({ stationIds: [S1, S2], listedIds: [S1, S2, S3] });
  const inner = w.r.core.inner;

  const fresh = makeNewChain({ stationIds: [S1, S2], withMe: false, signerByte: 0x71 });
  w.r.cloud.chains.set("ws", [...fresh.chain]);
  w.stations.set(S1, { kind: "refuse", head: fresh.head });
  w.stations.set(S2, { kind: "refuse", head: fresh.head });
  w.stations.set(S3, { kind: "admit", chain: [...w.oldChain] });

  // S3 still holds oldGenesis -> MUST refuse with lock_old_root_alive!
  await assert.rejects(
    w.r.ask("lock.adoptNewRoot", { workspace: "ws", expectedGenesis: fresh.genesis }),
    (e: any) => e.code === "lock_old_root_alive",
  );
  assert.equal(held(inner, "ws")?.head?.genesis, w.oldGenesis);

  // Once S3 is empty (unprotected), S1 + S2 unanimous on fresh succeeds!
  w.stations.set(S3, { kind: "empty" });
  const res = await w.r.ask("lock.adoptNewRoot", { workspace: "ws", expectedGenesis: fresh.genesis });
  assert.equal(res.adopted, true);
  assert.equal(held(inner, "ws")?.head?.genesis, fresh.genesis);
});
