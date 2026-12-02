// Wave 6A offline device explicit PAKE-anchored new-root recovery (`lock.adoptNewRoot` & `LockView.replacedGenesis`):
// verifies fail-closed automatic reads, O(stations) replacement detection (including refusal heads, permanently dead
// old stations, and Pion stations omitting `"told"`), real two-Core PAKE end-to-end exchanges with zero-disclosure
// `later` hellos (unmoved unadmitted & moved already-admitted), wrong-code & biometric-cancel handling, and fail-closed
// security rejection for old-root-alive (before & during PAKE), revocation rollback (station refusal head ahead of
// Cloud), split genesis, forged/malformed/disabled Cloud chains, rogue peer / mismatched `wsRoots`, and invalid params.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { ed25519 } from "@noble/curves/ed25519.js";
import { CoreError, HostError } from "../src/error.ts";
import { hooks } from "../src/core/execute.ts";
import { type Entry, type Head, Signer, entryHash, next, signedBytes } from "../src/lock.ts";
import { bodyHash, wsTag } from "../src/lock-moved.ts";
import { hex } from "../src/util.ts";
import { held, inForceOf, movedHere, read, refusedAgain, safeNow } from "../src/views/lock.ts";
import { dialer, serveTrusted } from "../src/views/pair.ts";
import { ME, PHONE, genesis as wsGenesis, grant, pipe, rig } from "./lock-rig.ts";

const S1 = "11".repeat(32);
const S2 = "22".repeat(32);
const S3 = "33".repeat(32);
const DEV_A = "ee".repeat(32);
const ROGUE = "dd".repeat(32);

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
  | { kind: "empty"; pion?: boolean }
  | { kind: "offline" };

function meshWithSign(device: string) {
  return Effect.succeed({
    deviceId: () => device,
    sign: () => ({ publicKey: new Uint8Array(32), signature: new Uint8Array(64) }),
    link: () => Effect.fail(new CoreError("unsupported", "this fixture has no mesh")),
  } as never);
}

interface SharedCluster {
  g: ReturnType<typeof grant>;
  stationsB: Map<string, FakeStationMode>;
  stationsA: Map<string, FakeStationMode>;
  probeCountsB: Map<string, number>;
  rA: Awaited<ReturnType<typeof rig>>;
  rB: Awaited<ReturnType<typeof rig>>;
  oldChain: Entry[];
  oldGenesis: string;
  newChain: Entry[];
  newGenesis: string;
  newSigner: Signer;
  newMovedLogs?: { genesis: string; entries: Entry[] }[];
  newMovedBodies?: unknown[];
  asksA: string[];
  setAskCancelA: (cancel: boolean) => void;
  setCloudOverrideB: (fn: ((method: string, path: string) => unknown) | null) => void;
  runReadA: () => Promise<void>;
  runReadB: () => Promise<void>;
  lockTopicB: () => Promise<any>;
  promptsA: () => Promise<any>;
  helloCaptured: Map<string, Record<string, unknown>>;
  laterCaptured: Map<string, Record<string, unknown>>;
  setPeerOverride: (fn: ((id: string, there: Awaited<ReturnType<typeof pipe>>[1]) => void) | null) => void;
  cleanup: () => void;
}

function installStationInterceptor(
  r: Awaited<ReturnType<typeof rig>>,
  stations: Map<string, FakeStationMode>,
  probeCounts?: Map<string, number>,
  onPost?: (id: string, body: Record<string, unknown>) => void,
) {
  const inner = r.core.inner;
  const originalCall = inner.stations.requests.call.bind(inner.stations.requests);
  inner.stations.requests.call = ((addr: { toString(): string }, method: string, path: string, body: unknown, ...rest: unknown[]) => {
    const [ws, id] = addr.toString().split("/");
    if (ws === "ws" && id !== undefined && stations.has(id) && path.startsWith("/lock")) {
      return Effect.suspend((): Effect.Effect<unknown, CoreError> => {
        const waits = hooks.lockWaiting?.(inner, ws, id);
        if (waits) return Effect.fail(waits);
        probeCounts?.set(id, (probeCounts.get(id) ?? 0) + 1);
        const mode = stations.get(id)!;
        if (mode.kind === "offline") return Effect.fail(new CoreError("network", "station unreachable"));
        if (mode.kind === "refuse") {
          const err = hooks.lockRefused?.(inner, ws, id, mode.head, mode.left ? { left: mode.left } : undefined)
            ?? new CoreError("lock_unconfirmed", "refused");
          return Effect.fail(err);
        }
        const serves = (mode.kind === "admit" || mode.kind === "empty") && mode.pion
          ? ["person", "device-keys", "devices", "forks", "bodies", "heads", "builds"]
          : ["person", "devices", "told", "bodies", "logs", "builds"];
        if (method === "POST" && path === "/lock") {
          const payload = (body ?? {}) as Record<string, unknown>;
          onPost?.(id, payload);
          const incoming = Array.isArray(payload.entries) ? (payload.entries as Entry[]) : [];
          if (mode.kind === "admit" && incoming.length > 0) {
            const cur = mode.chain;
            const last = incoming[incoming.length - 1]!;
            if (last.seq >= cur.length && incoming[0]!.seq <= cur.length) {
              mode.chain = [...cur.slice(0, incoming[0]!.seq), ...incoming];
            }
          }
          return Effect.succeed({ head: mode.kind === "admit" ? headOf(mode.chain) : null });
        }
        if (method === "GET" && (path === "/lock" || path.startsWith("/lock?after="))) {
          if (mode.kind === "empty") return Effect.succeed({ head: null, entries: [], serves });
          const after = path === "/lock" ? -1 : Number(path.split("=")[1]);
          return Effect.succeed({ head: headOf(mode.chain), entries: mode.chain.filter((e) => e.seq > after), serves });
        }
        if (method === "GET" && path === "/lock/devices") return Effect.succeed({ devices: [] });
        if (method === "GET" && path === "/lock/bodies") return Effect.succeed({ bodies: mode.kind === "admit" ? (mode.bodies ?? []) : [], lacking: [] });
        if (method === "GET" && path === "/lock/logs") return Effect.succeed({ chains: mode.kind === "admit" ? (mode.logs ?? []) : [] });
        if (method === "GET" && path === "/lock/heads") {
          const logs = mode.kind === "admit" ? (mode.logs ?? []) : [];
          const bodies = mode.kind === "admit" ? (mode.bodies ?? []) : [];
          return Effect.succeed({
            logs: logs.map((l) => [l.genesis, entryHash(l.entries[l.entries.length - 1]!)]),
            bodies: bodies.map((b) => bodyHash(b)).filter((h): h is string => h !== null),
            lacking: [],
          });
        }
        if (method === "POST" && path === "/lock/given") {
          const want = (body ?? {}) as { logs?: string[]; bodies?: string[] };
          const wantLogs = new Set(Array.isArray(want.logs) ? want.logs : []);
          const wantBodies = new Set(Array.isArray(want.bodies) ? want.bodies : []);
          const logs = mode.kind === "admit" ? (mode.logs ?? []).filter((l) => wantLogs.has(l.genesis)) : [];
          const bodies = mode.kind === "admit" ? (mode.bodies ?? []).filter((b) => { const h = bodyHash(b); return h !== null && wantBodies.has(h); }) : [];
          return Effect.succeed({ chains: logs, bodies });
        }
        if (method === "GET" && path === "/lock/person") return Effect.succeed({ chains: [] });
        return Effect.fail(new CoreError("http_404", "no route", 404));
      });
    }
    return (originalCall as (...a: unknown[]) => unknown)(addr, method, path, body, ...rest);
  }) as typeof inner.stations.requests.call;
}

function buildMovedPayload(
  ws: string,
  signer: { id: string; signBytes(b: Uint8Array): string },
  rootSigner: { id: string; signBytes(b: Uint8Array): string },
  gKeys: unknown,
  stationIds: string[],
  devices: { key: string; id: string; label: string; sign_key?: string }[],
  saltOffset: number,
) {
  const firstDev = devices[0]!;
  const p0 = signEntry(rootSigner, next("person:s1", null, 1000, "genesis", {
    sub: "s1",
    device: { key: firstDev.key, id: firstDev.id, label: firstDev.label, ...(firstDev.sign_key ? { sign_key: firstDev.sign_key } : {}) },
  }));
  const pRoot = entryHash(p0);
  const pChain: Entry[] = [p0];
  for (let i = 1; i < devices.length; i++) {
    const dev = devices[i]!;
    pChain.push(signEntry(rootSigner, next("person:s1", headOf(pChain), 1000 + i, "device", {
      key: dev.key,
      id: dev.id,
      label: dev.label,
      ...(dev.sign_key ? { sign_key: dev.sign_key } : {}),
    })));
  }
  const openBody = {
    ws,
    kind: "open",
    origins: ["https://stillfail.test"],
    rp_id: "stillfail.test",
    cloud_keys: gKeys,
    email: "a@x.com",
    prev: null as string | null,
    salt: (saltOffset + 1).toString(16).padStart(2, "0").repeat(16),
  };
  const stBodies = stationIds.map((key, i) => ({
    ws,
    kind: "station",
    key,
    prev: null as string | null,
    salt: (saltOffset + i + 2).toString(16).padStart(2, "0").repeat(16),
  }));
  const allBodies: Record<string, unknown>[] = [openBody, ...stBodies];
  for (let i = 1; i < allBodies.length; i++) {
    allBodies[i]!.prev = bodyHash(allBodies[i - 1]!);
  }
  for (const b of allBodies) {
    pChain.push(signEntry(rootSigner, next("person:s1", headOf(pChain), 1010, "ws", { t: wsTag(ws, pRoot), h: bodyHash(b)! })));
  }
  const g0 = wsGenesis(
    ws,
    signer,
    true,
    stationIds.map((key, i) => ({ key, name: `st-${i + 1}` })),
    gKeys,
    firstDev.id,
    [],
  );
  const m1 = signEntry(signer, next(ws, headOf([g0]), 1015, "moved", { root: pRoot }));
  return {
    chain: [g0, m1] as Entry[],
    pRoot,
    pChain,
    logs: [{ genesis: pRoot, entries: pChain }],
    bodies: allBodies,
  };
}

/// Sets up a real two-Core PAKE cluster:
/// - Device B (`ME`) starts station-confirmed on `oldGenesis` (`oldChain`).
/// - Device A (`DEV_A`) starts station-confirmed on `newGenesis` (`newChain`).
/// - `dialer.open` intercepts Device B dialing `DEV_A` and connects it to Device A's real `serveTrusted` via `pipe()`,
///   recording the exact raw `hello` frame sent on the wire before PAKE confirmation.
async function setupTwoCoreCluster(opts: {
  stationIds?: string[];
  listedIds?: string[];
  moved?: boolean;
  newIncludesB?: boolean;
  alsoA?: Record<string, unknown>;
} = {}): Promise<SharedCluster> {
  const stationIds = opts.stationIds ?? [S1, S2];
  const listedIds = opts.listedIds ?? stationIds;
  const g = grant();
  const asksA: string[] = [];
  let cancelAskA = false;
  let newSigner!: Signer;
  let oldChain: Entry[] = [];
  let newChain: Entry[] = [];
  let oldMovedLogs: { genesis: string; entries: Entry[] }[] | undefined;
  let oldMovedBodies: unknown[] | undefined;
  let newMovedLogs: { genesis: string; entries: Entry[] }[] | undefined;
  let newMovedBodies: unknown[] | undefined;
  const oldRootSigner = makeSigner(0x41);
  const newRootSigner = makeSigner(0x52);
  let newPersonalRoot = "";
  let newPersonalChain: Entry[] = [];

  // Device A: trusted device on `newGenesis` (mesh ID = DEV_A).
  const rA = await rig(
    (signerA) => {
      newSigner = signerA;
      if (opts.moved) {
        const built = buildMovedPayload(
          "ws",
          signerA,
          newRootSigner,
          g.keys,
          stationIds,
          [
            { key: newRootSigner.id, id: DEV_A, label: "Trusted Mac", sign_key: signerA.id },
            ...(opts.newIncludesB ? [{ key: makeSigner(0x63).id, id: ME, label: "Offline Laptop" }] : []),
          ],
          0x20,
        );
        newChain = built.chain;
        newMovedLogs = built.logs;
        newMovedBodies = built.bodies;
        newPersonalRoot = built.pRoot;
        newPersonalChain = built.pChain;
        return { ws: built.chain[0]! };
      }
      const gNew = wsGenesis(
        "ws",
        signerA,
        true,
        stationIds.map((key, i) => ({ key, name: `st-${i + 1}` })),
        g.keys,
        DEV_A,
        opts.newIncludesB ? [{ id: ME, sub: "s1", kind: "app", label: "Offline Laptop" }] : [],
      );
      newChain = [gNew];
      return { ws: gNew };
    },
    (host) => {
      host.secureAsk = (reason: string) =>
        Effect.suspend(() => {
          asksA.push(reason);
          if (cancelAskA) return Effect.fail(new HostError("user_cancelled"));
          return Effect.void;
        });
    },
    listedIds,
    [],
    undefined,
    [],
    opts.alsoA ?? {},
  );
  rA.core.inner.mesh = () => meshWithSign(DEV_A);
  rA.cloud.chains.set("ws", [...newChain]);

  // If moved, pin Device A onto `newPersonalChain` so `inForceOf` and `adoptRootAsked` see Device A as an active personal signer.
  if (opts.moved) {
    const realPersonalA = rA.core.inner.adb.personal();
    const overA: Record<string, unknown> = {
      root: (sub: string) => (sub === "s1" ? newPersonalRoot : realPersonalA.root(sub)),
      standing: (sub: string) => (sub === "s1" ? "member" : realPersonalA.standing(sub)),
      keyId: (sub: string) => (sub === "s1" ? newRootSigner.id : realPersonalA.keyId(sub)),
      chain: (sub: string) => (sub === "s1" ? { devices: new Map([[newRootSigner.id, { id: DEV_A }]]) } : realPersonalA.chain(sub)),
      entries: (sub: string) => (sub === "s1" ? newPersonalChain : realPersonalA.entries(sub)),
      entriesWithPending: (sub: string) => (sub === "s1" ? newPersonalChain : realPersonalA.entriesWithPending(sub)),
      pinnedOf: (sub: string) => (sub === "s1" ? newPersonalChain : realPersonalA.pinnedOf(sub)),
    };
    const proxyA = new Proxy(realPersonalA, {
      get: (t, p) => (p in overA ? overA[p as string] : typeof (t as any)[p] === "function" ? (t as any)[p].bind(t) : (t as any)[p]),
    });
    rA.core.inner.adb.personal = () => proxyA as never;
  }

  const stationsA = new Map<string, FakeStationMode>(
    listedIds.map((id) => [
      id,
      stationIds.includes(id)
        ? { kind: "admit", chain: [...newChain], ...(opts.moved ? { logs: newMovedLogs, bodies: newMovedBodies } : {}) }
        : { kind: "empty" },
    ]),
  );
  installStationInterceptor(rA, stationsA);

  const runReadA = async () => {
    let done = false;
    let failed: unknown;
    rA.core.inner.runner.fork(Effect.match(read(rA.core.inner, "ws"), { onSuccess: () => { done = true; }, onFailure: (e) => { failed = e; done = true; } }));
    await rA.host.time.passUntil(10_000, () => done);
    assert.ok(done, "Device A read timed out");
    if (failed !== undefined) throw failed;
    await rA.host.time.pass(50);
  };
  await runReadA();
  assert.equal(held(rA.core.inner, "ws")?.head?.genesis, entryHash(newChain[0]!));
  assert.notEqual(held(rA.core.inner, "ws")?.cloudOnly, true);
  if (opts.moved) assert.equal(movedHere(rA.core.inner, "ws"), true);
  const promptsA = await rA.watch({ topic: "lockPrompts" });

  // Device B: offline device initially pinned to `oldGenesis` (mesh ID = ME).
  const rB = await rig(
    (signerB) => {
      if (opts.moved) {
        const built = buildMovedPayload(
          "ws",
          signerB,
          oldRootSigner,
          g.keys,
          stationIds,
          [{ key: oldRootSigner.id, id: ME, label: "Offline Laptop", sign_key: signerB.id }],
          0x01,
        );
        oldChain = built.chain;
        oldMovedLogs = built.logs;
        oldMovedBodies = built.bodies;
        return { ws: built.chain[0]! };
      }
      const gOld = wsGenesis(
        "ws",
        signerB,
        true,
        stationIds.map((key, i) => ({ key, name: `st-${i + 1}` })),
        g.keys,
        ME,
        [{ id: PHONE, sub: "s2", kind: "app", label: "Pixel 8" }],
      );
      oldChain = [gOld];
      return { ws: gOld };
    },
    undefined,
    listedIds,
  );
  rB.core.inner.mesh = () => meshWithSign(ME);
  rB.cloud.chains.set("ws", [...oldChain]);

  const stationsB = new Map<string, FakeStationMode>(
    listedIds.map((id) => [
      id,
      stationIds.includes(id)
        ? { kind: "admit", chain: [...oldChain], ...(opts.moved ? { logs: oldMovedLogs, bodies: oldMovedBodies } : {}) }
        : { kind: "empty" },
    ]),
  );
  const probeCountsB = new Map<string, number>();
  installStationInterceptor(rB, stationsB, probeCountsB);

  // Device B fetches credentials signed by `g.keys` (the active `cloud_keys` on `newGenesis`).
  rB.core.inner.cloudSync.credential = (ws: string) =>
    Effect.succeed({ credential: g.credential(ws, ME, "s1"), issued_at: 1000, expires_at: 4102444800, relay_url: "https://relay.example" });

  // Forward Device B's Cloud lock GETs to Device A's live shared Cloud (unless overridden by a security test).
  let cloudOverrideB: ((method: string, path: string) => unknown) | null = null;
  let useSharedCloudForB = false;
  const origReqB = rB.core.inner.provider.request.bind(rB.core.inner.provider);
  rB.core.inner.provider.request = ((sub: string, method: string, path: string, body: unknown, ctx?: unknown) => {
    if (cloudOverrideB !== null && path.includes("/v1/workspaces/ws/lock")) {
      const out = cloudOverrideB(method, path);
      if (out instanceof CoreError) return Effect.fail(out);
      if (out !== undefined) return Effect.succeed(out);
    }
    if (useSharedCloudForB && method === "GET" && path.includes("/v1/workspaces/ws/lock")) {
      const cur = rA.cloud.chains.get("ws") ?? [];
      return Effect.succeed({ head: rA.cloud.head("ws"), entries: [...cur] });
    }
    return origReqB(sub, method, path, body, ctx as never);
  }) as typeof rB.core.inner.provider.request;

  const runReadB = async () => {
    let done = false;
    let failed: unknown;
    rB.core.inner.runner.fork(Effect.match(read(rB.core.inner, "ws"), { onSuccess: () => { done = true; }, onFailure: (e) => { failed = e; done = true; } }));
    await rB.host.time.passUntil(10_000, () => done);
    assert.ok(done, "Device B read timed out");
    if (failed !== undefined) throw failed;
    await rB.host.time.pass(50);
  };

  // Pin `oldChain` as station-confirmed on Device B.
  await runReadB();
  assert.equal(held(rB.core.inner, "ws")?.head?.genesis, entryHash(oldChain[0]!));
  assert.notEqual(held(rB.core.inner, "ws")?.cloudOnly, true);
  assert.equal(safeNow(rB.core.inner, "ws"), true);
  if (opts.moved) assert.equal(movedHere(rB.core.inner, "ws"), true);

  // Now switch Device B's view of Cloud to the shared Cloud (where stations were reset & re-opened on `newGenesis`).
  useSharedCloudForB = true;
  const lockTopicB = await rB.watch({ topic: "lock", workspace: "ws" });

  // Wire `dialer.open` between Device B and Device A, capturing the raw `hello` and `confirm.later` frames.
  const helloCaptured = new Map<string, Record<string, unknown>>();
  const laterCaptured = new Map<string, Record<string, unknown>>();
  let peerOverride: ((id: string, there: Awaited<ReturnType<typeof pipe>>[1]) => void) | null = null;
  const origOpen = dialer.open;
  dialer.open = (_inner, id) =>
    Effect.flatMap(Effect.promise(() => pipe()), ([here, there]) =>
      Effect.sync(() => {
        if (peerOverride !== null) {
          peerOverride(id, there);
          return here;
        }
        if (id === DEV_A) {
          let firstMsg = true;
          const wrappedThere = {
            ...there,
            next: () =>
              Effect.tap(there.next(), (msg) =>
                Effect.sync(() => {
                  if (msg !== null && typeof msg === "object") {
                    const m = msg as Record<string, unknown>;
                    if (firstMsg) {
                      firstMsg = false;
                      helloCaptured.set(id, m);
                    } else if (m.t === "confirm" && m.later !== undefined && typeof m.later === "object" && m.later !== null) {
                      laterCaptured.set(id, m.later as Record<string, unknown>);
                    }
                  }
                }),
              ),
          };
          rA.core.inner.runner.fork(serveTrusted(rA.core.inner, ME, DEV_A, wrappedThere));
        } else {
          rB.core.inner.runner.fork(Effect.ignore(Effect.andThen(there.next(), there.send({ t: "no", error: "not_here", adoptRoot: true }))));
        }
        return here;
      }),
    );

  // Pump both virtual clocks together whenever awaiting cross-Core PAKE messages.
  return {
    g,
    stationsB,
    stationsA,
    probeCountsB,
    rA,
    rB,
    oldChain,
    oldGenesis: entryHash(oldChain[0]!),
    newChain,
    newGenesis: entryHash(newChain[0]!),
    newSigner,
    newMovedLogs,
    newMovedBodies,
    asksA,
    setAskCancelA: (c) => { cancelAskA = c; },
    setCloudOverrideB: (fn) => { cloudOverrideB = fn; },
    runReadA,
    runReadB,
    lockTopicB,
    promptsA,
    helloCaptured,
    laterCaptured,
    setPeerOverride: (fn) => { peerOverride = fn; },
    cleanup: () => { dialer.open = origOpen; },
  };
}

/// Pumps both Device A and Device B virtual clocks until `pred()` holds.
async function pumpBoth(c: SharedCluster, pred: () => boolean, ms = 10_000): Promise<void> {
  for (let elapsed = 0; elapsed < ms && !pred(); elapsed += 25) {
    await c.rA.host.time.pass(25);
    await c.rB.host.time.pass(25);
  }
}

/// Runs an RPC on Device B while pumping both Device A and Device B clocks so PAKE frames flow end-to-end.
async function askB(c: SharedCluster, method: string, params: Record<string, unknown>): Promise<{ ok?: any; error?: { code: string; message: string } }> {
  let result: { ok?: any; error?: { code: string; message: string } } = {};
  let done = false;
  const p = c.rB.ask(method, params).then(
    (ok) => { result = { ok }; done = true; },
    (e: any) => { result = { error: { code: String(e?.code ?? "unknown"), message: String(e?.message ?? e) } }; done = true; },
  );
  await pumpBoth(c, () => done, 15_000);
  assert.ok(done, `RPC ${method} on Device B timed out`);
  await p;
  return result;
}

test("unmoved offline device (unadmitted): real two-Core PAKE E2E adopts new root with zero-disclosure hello, wrong-code rejection, and atomic pin swap", async () => {
  const c = await setupTwoCoreCluster({ moved: false, newIncludesB: false });
  try {
    // Stations S1 & S2 were reset and re-opened on `newGenesis` without Device B: they refuse Device B with `newHead`.
    const newHead = headOf(c.newChain);
    c.stationsB.set(S1, { kind: "refuse", head: newHead });
    c.stationsB.set(S2, { kind: "refuse", head: newHead });

    // 1. Automatic reads remain strictly fail-closed on `oldGenesis`, while surfacing `replacedGenesis`.
    await c.runReadB();
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis, "auto read MUST NOT auto-switch pin");
    assert.equal(safeNow(c.rB.core.inner, "ws"), true, "safeNow stays true while old pin stands");
    assert.equal((await c.lockTopicB()).replacedGenesis, c.newGenesis, "replacedGenesis surfaced");

    // 2. Calling `lock.adoptNewRoot` starts PAKE WITHOUT touching local pin!
    const started = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(started.error, undefined, started.error?.message);
    assert.equal(started.ok?.started, true);
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis, "adoptNewRoot alone MUST NOT swap pin");

    // Wait for Device B to dial Device A and Device A to show its 6-digit PAKE code.
    let pairingA: any[] = [];
    await pumpBoth(c, () => c.helloCaptured.has(DEV_A));
    for (let i = 0; i < 40; i++) {
      pairingA = (await c.promptsA()).pairing;
      if (pairingA.length === 1) break;
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.equal(pairingA.length, 1, "Device A must show 6-digit PAKE code");
    const code = pairingA[0].code as string;
    assert.match(code, /^[0-9]{6}$/);

    // 3. Zero-disclosure wire check: `hello` sent BEFORE PAKE confirmation leaks zero credentials/keys/labels/logs,
    //    and carries only `{ ws, genesis, sub }` so the approver renders honest requester identity & `willSign`.
    const rawHello = c.helloCaptured.get(DEV_A)!;
    assert.deepEqual(rawHello.workspaces, [], "zero credentials in hello");
    assert.deepEqual(rawHello.adoptRoot, { ws: "ws", genesis: c.newGenesis, sub: "s1" });
    assert.equal(rawHello.label, "", "zero device label before PAKE");
    assert.equal(rawHello.sign_key, null, "zero sign_key before PAKE");
    assert.equal(rawHello.boxCerts, undefined, "zero boxCerts before PAKE");
    assert.equal(rawHello.log, undefined, "zero personal log before PAKE");
    assert.equal(pairingA[0].ownRequest, true);
    assert.equal(pairingA[0].willSign, true);

    // 4. Device B's `lock` topic exposes `me.pair` in state `"code"`.
    const viewDuring = await c.lockTopicB();
    assert.equal(viewDuring.me?.pair?.state, "code");

    // 5. Typing a WRONG 6-digit code fails cleanly and leaves `oldGenesis` pin untouched!
    const badCode = code === "000000" ? "111111" : "000000";
    const wrong = await askB(c, "lock.pairCode", { workspace: "ws", code: badCode });
    assert.equal(wrong.error?.code, "pair_wrong");
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis, "wrong code MUST NOT swap pin");

    // 6. Typing the REAL 6-digit code authenticates PAKE, Device A signs Device B onto `newGenesis` via Cloud CAS,
    //    and Device B atomically swaps pin to `newGenesis` (minimal disclosure: unmoved `later` omits personal log!).
    const ok = await askB(c, "lock.pairCode", { workspace: "ws", code });
    assert.equal(ok.error, undefined, ok.error?.message);
    const later = c.laterCaptured.get(DEV_A)!;
    assert.ok(later !== undefined, "m.later sent after PAKE confirmation");
    assert.equal(later.log, undefined, "unmoved adoptRoot MUST NOT disclose personal log in m.later");
    assert.equal(later.personal, undefined, "unmoved adoptRoot MUST NOT disclose personal key in m.later");

    // Device A appended `device` for ME on shared Cloud (`seq: 1`).
    const sharedChain = c.rA.cloud.chains.get("ws")!;
    assert.equal(sharedChain.length, 2, "Device A admitted Device B onto newGenesis via Cloud CAS");
    assert.equal(sharedChain[1]!.kind, "device");
    assert.equal((sharedChain[1]!.body as any).id, ME);

    // Device B atomically swapped its pin to `newGenesis` at `seq: 1`, cleared `replacedGenesis`, and preserved `safeNow`.
    const adopted = held(c.rB.core.inner, "ws");
    assert.equal(adopted?.head?.genesis, c.newGenesis);
    assert.equal(adopted?.head?.seq, 1);
    assert.equal(adopted?.head?.hash, entryHash(sharedChain[1]!));
    assert.notEqual(adopted?.cloudOnly, true);
    assert.equal(safeNow(c.rB.core.inner, "ws"), true);

    // Stations now admit Device B on the updated `sharedChain`; `lock` view settles as confirmed & signing.
    c.stationsB.set(S1, { kind: "admit", chain: [...sharedChain] });
    c.stationsB.set(S2, { kind: "admit", chain: [...sharedChain] });
    await c.runReadB();
    const afterView = await c.lockTopicB();
    assert.equal(afterView.replacedGenesis, undefined);
    assert.equal(afterView.me?.confirmed, true);
    assert.equal(afterView.signs, true);
  } finally {
    c.cleanup();
  }
});

test("moved workspace lock (already-admitted): real two-Core PAKE E2E prompts askPerson on Device A, retries after cancel, commits & wipes stale lockLogs/lockBodies", async () => {
  const c = await setupTwoCoreCluster({ moved: true, newIncludesB: true });
  try {
    // Device B already had stale `lockLogs`/`lockBodies` from moved `oldGenesis`.
    assert.ok(c.rB.core.inner.data.record("lockLogs", "ws") !== undefined);
    assert.ok(c.rB.core.inner.data.record("lockBodies", "ws") !== undefined);

    // Stations switched to moved `newGenesis` (Device B is already in `newPersonalChain`, so stations admit with `newChain`).
    c.stationsB.set(S1, { kind: "admit", chain: [...c.newChain], logs: c.newMovedLogs, bodies: c.newMovedBodies });
    c.stationsB.set(S2, { kind: "admit", chain: [...c.newChain], logs: c.newMovedLogs, bodies: c.newMovedBodies });

    await c.runReadB();
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis, "moved auto read stays fail-closed");
    assert.equal((await c.lockTopicB()).replacedGenesis, c.newGenesis);

    const started = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(started.error, undefined, started.error?.message);

    let code = "";
    for (let i = 0; i < 40; i++) {
      const pairing = (await c.promptsA()).pairing;
      if (pairing.length === 1) { code = pairing[0].code; break; }
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.match(code, /^[0-9]{6}$/);

    // 1. User cancels biometric confirmation on Device A -> retryable rejection, zero pin change!
    c.setAskCancelA(true);
    const cancelled = await askB(c, "lock.pairCode", { workspace: "ws", code });
    assert.equal(cancelled.error?.code, "pair_wrong", "cancelled biometric on Device A returns retryable error");
    assert.equal(c.asksA.length, 1, "Device A prompted askPerson once");
    assert.match(c.asksA[0]!, /批准|Approve/, "Device A prompt says approving another device, not self-switching");
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis, "cancel MUST NOT swap pin");

    // 2. User confirms biometric on Device A -> commits without redundant lock writes & wipes stale logs/bodies!
    c.setAskCancelA(false);
    const postedBefore = c.rA.cloud.posted.length;
    const ok = await askB(c, "lock.pairCode", { workspace: "ws", code });
    assert.equal(ok.error, undefined, ok.error?.message);
    assert.equal(c.rA.cloud.posted.length, postedBefore, "already-admitted device needs zero redundant Cloud writes");
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.newGenesis);
    assert.equal(movedHere(c.rB.core.inner, "ws"), true);
    assert.equal(safeNow(c.rB.core.inner, "ws"), true);

    await c.runReadB();
    const afterView = await c.lockTopicB();
    assert.equal(afterView.replacedGenesis, undefined);
    // Verify stale old personal log root was wiped and replaced by `newMovedLogs`.
    const keptRec = c.rB.core.inner.data.record("lockLogs", "ws") as { logs?: { genesis: string }[] } | undefined;
    assert.deepEqual(keptRec?.logs?.map((l) => l.genesis), [c.newMovedLogs![0]!.genesis], "stale old moved log wiped and new moved log synced");
  } finally {
    c.cleanup();
  }
});

test("permanently dead old station (Opus P2-5): S1 on newGenesis + S2 permanently offline still surfaces replacedGenesis and recovers via PAKE E2E", async () => {
  const c = await setupTwoCoreCluster({ moved: false, newIncludesB: false });
  try {
    c.stationsB.set(S1, { kind: "refuse", head: headOf(c.newChain) });
    c.stationsB.set(S2, { kind: "offline" });
    c.stationsA.set(S2, { kind: "offline" });

    await c.runReadB();
    assert.equal((await c.lockTopicB()).replacedGenesis, c.newGenesis, "dead old station must not block detection");

    const started = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(started.error, undefined, started.error?.message);

    let code = "";
    for (let i = 0; i < 40; i++) {
      const pairing = (await c.promptsA()).pairing;
      if (pairing.length === 1) { code = pairing[0].code; break; }
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.match(code, /^[0-9]{6}$/);

    const ok = await askB(c, "lock.pairCode", { workspace: "ws", code });
    assert.equal(ok.error, undefined, ok.error?.message);
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.newGenesis);
  } finally {
    c.cleanup();
  }
});

test("Pion station omitting 'told' (Astra P2-1): records foreign head and clears replacedGenesis on revert to head: null or oldGenesis", async () => {
  const c = await setupTwoCoreCluster({ stationIds: [S1], listedIds: [S1], moved: false });
  try {
    c.stationsB.set(S1, { kind: "admit", chain: [...c.newChain], pion: true });
    await c.runReadB();
    assert.equal((await c.lockTopicB()).replacedGenesis, c.newGenesis, "Pion foreign head surfaces replacedGenesis");

    // Pion station reverts to empty (`head: null`): stale foreign head MUST be cleared!
    c.stationsB.set(S1, { kind: "empty", pion: true });
    await c.runReadB();
    assert.equal((await c.lockTopicB()).replacedGenesis, undefined, "head: null clears stale Pion foreign head");

    // Pion station reports foreign head again, then reverts to `oldGenesis`: MUST clear!
    c.stationsB.set(S1, { kind: "admit", chain: [...c.newChain], pion: true });
    await c.runReadB();
    assert.equal((await c.lockTopicB()).replacedGenesis, c.newGenesis);

    c.stationsB.set(S1, { kind: "admit", chain: [...c.oldChain], pion: true });
    await c.runReadB();
    assert.equal((await c.lockTopicB()).replacedGenesis, undefined, "oldGenesis clears stale Pion foreign head");
  } finally {
    c.cleanup();
  }
});

test("security: any station holding oldGenesis blocks both adoptNewRoot and commitAdoptedRoot (including mid-PAKE revert)", async () => {
  const c = await setupTwoCoreCluster({ moved: false, newIncludesB: false });
  try {
    // Case A: S1 on newGenesis, S2 still on oldGenesis -> replacedGenesis undefined, adoptNewRoot rejects lock_old_root_alive.
    c.stationsB.set(S1, { kind: "refuse", head: headOf(c.newChain) });
    c.stationsB.set(S2, { kind: "admit", chain: [...c.oldChain] });
    await c.runReadB();
    assert.equal((await c.lockTopicB()).replacedGenesis, undefined);
    const blocked = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(blocked.error?.code, "lock_old_root_alive");
    assert.match(blocked.error?.message ?? "", /studio 2/, "error names the station still holding old root");
    assert.match(blocked.error?.message ?? "", /stillfail lock reset/, "error tells user how to recover");
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis);

    // Case B: S1 & S2 start on newGenesis, PAKE code shown, THEN S2 reverts to oldGenesis before pairCode commits!
    c.stationsB.set(S2, { kind: "refuse", head: headOf(c.newChain) });
    const started = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(started.error, undefined, started.error?.message);

    let code = "";
    for (let i = 0; i < 40; i++) {
      const pairing = (await c.promptsA()).pairing;
      if (pairing.length === 1) { code = pairing[0].code; break; }
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.match(code, /^[0-9]{6}$/);

    // S2 comes back holding `oldGenesis` before Device B confirms the code!
    c.stationsB.set(S2, { kind: "admit", chain: [...c.oldChain] });
    const midRevert = await askB(c, "lock.pairCode", { workspace: "ws", code });
    assert.equal(midRevert.error?.code, "lock_old_root_alive");
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis, "mid-PAKE old root blocks commit");
    assert.equal((await c.lockTopicB()).me?.pair?.state, "failed", "pair state cleanly marked failed (not stuck checking)");
  } finally {
    c.cleanup();
  }
});

test("security (Astra P1-2): revocation rollback where station refusal head is ahead of Cloud rejects at commitAdoptedRoot with zero pin change", async () => {
  const c = await setupTwoCoreCluster({ moved: false, newIncludesB: false });
  try {
    c.stationsB.set(S1, { kind: "refuse", head: headOf(c.newChain) });
    c.stationsB.set(S2, { kind: "refuse", head: headOf(c.newChain) });

    const started = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(started.error, undefined, started.error?.message);

    let code = "";
    for (let i = 0; i < 40; i++) {
      const pairing = (await c.promptsA()).pairing;
      if (pairing.length === 1) { code = pairing[0].code; break; }
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.match(code, /^[0-9]{6}$/);

    // Station S1 now refuses with a newer `seq: 2` head (e.g. a revocation entry), while malicious Cloud only returns
    // truncated `[seq: 0, seq: 1]` without `seq: 2`!
    const revokedHead: Head = { seq: 2, hash: "99".repeat(32), genesis: c.newGenesis };
    c.stationsB.set(S1, { kind: "refuse", head: revokedHead });

    const rolledBack = await askB(c, "lock.pairCode", { workspace: "ws", code });
    assert.equal(rolledBack.error?.code, "lock_refused", "station head ahead of Cloud MUST reject rollback");
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis, "rollback rejection leaves old pin untouched");
    assert.equal((await c.lockTopicB()).me?.pair?.state, "failed");
  } finally {
    c.cleanup();
  }
});

test("security: malformed/forged/disabled Cloud entries, split genesis, rogue peer wsRoots, extra S3, and invalid params all fail closed", async () => {
  const c = await setupTwoCoreCluster({ stationIds: [S1, S2], listedIds: [S1, S2, S3], moved: false, newIncludesB: false });
  try {
    // 1. Invalid `expectedGenesis` rejected before touching network.
    const badParam = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: "not-a-hex-hash" });
    assert.equal(badParam.error?.code, "invalid_params");

    // 2. Extra unprotected station S3 holding `oldGenesis` blocks with `lock_old_root_alive`.
    c.stationsB.set(S1, { kind: "refuse", head: headOf(c.newChain) });
    c.stationsB.set(S2, { kind: "refuse", head: headOf(c.newChain) });
    c.stationsB.set(S3, { kind: "admit", chain: [...c.oldChain] });
    const s3Old = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(s3Old.error?.code, "lock_old_root_alive");

    // S3 empty (`head: null`) does NOT block.
    c.stationsB.set(S3, { kind: "empty" });

    // 3. Split genesis across stations (S1 on newGenesis, S2 on third genesis) -> `lock_refused`.
    const thirdSigner = makeSigner(0x77);
    const thirdGenesisEntry = wsGenesis("ws", thirdSigner, false, [{ key: S2, name: "st-2" }], c.g.keys, ROGUE, []);
    c.stationsB.set(S2, { kind: "refuse", head: headOf([thirdGenesisEntry]) });
    refusedAgain(c.rB.core.inner, "ws");
    await c.runReadB();
    assert.equal((await c.lockTopicB()).replacedGenesis, undefined);
    const split = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(split.error?.code, "lock_refused");

    c.stationsB.set(S2, { kind: "refuse", head: headOf(c.newChain) });

    // 4. Malicious Cloud returning malformed/null entries (Astra P2-2): fails closed with `lock_refused`, zero crash!
    c.setCloudOverrideB(() => ({ head: headOf(c.newChain), entries: [null] }));
    const malformed = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(malformed.error?.code, "lock_refused");

    // 5. Malicious Cloud returning tampered/forged signature: `lock_refused`.
    const forged = [{ ...c.newChain[0]!, sig: { ...c.newChain[0]!.sig, sig: "00".repeat(64) } }];
    c.setCloudOverrideB(() => ({ head: headOf(c.newChain), entries: forged }));
    const badSig = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(badSig.error?.code, "lock_refused");

    // 6. Malicious Cloud returning disabled `newGenesis`: `lock_refused`.
    const disabledChain: Entry[] = [
      ...c.newChain,
      signEntry(c.newSigner, next("ws", headOf(c.newChain), 2001, "disable", { reason: "turned off" })),
    ];
    c.setCloudOverrideB(() => ({ head: headOf(disabledChain), entries: disabledChain }));
    const disabled = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(disabled.error?.code, "lock_refused");
    c.setCloudOverrideB(null);

    // 7. Rogue peer returning mismatched `wsRoots` hash (or wrong genesis) after PAKE -> `commitAdoptedRoot` rejects!
    const { pairSession, pakeKeys, pakeStart } = await import("../src/pair.ts");
    const fixedCode = "654321";
    c.setPeerOverride((id, there) => {
      c.rB.core.inner.runner.fork(Effect.gen(function* () {
        const hello = yield* there.next();
        if (!hello) return;
        yield* there.send({ t: "code", workspaces: ["ws"], adoptRoot: true });
        const p1 = yield* there.next();
        if (!p1 || (p1 as any).t !== "pake") return;
        const session = pairSession(ME, id, ["ws"]);
        const st = pakeStart(fixedCode, session, (b) => { for (let i = 0; i < b.length; i++) b[i] = i + 1; });
        const keys = pakeKeys(st, Uint8Array.from(String((p1 as any).y).match(/../g)!.map((x) => parseInt(x, 16))), "trusted")!;
        yield* there.send({ t: "pake", y: hex(st.share), mac: hex(keys.mine) });
        const conf = yield* there.next();
        if (!conf || (conf as any).t !== "confirm") return;
        // Return a mismatched hash in `wsRoots`!
        yield* there.send({
          t: "approved",
          workspaces: ["ws"],
          failed: [],
          wsRoots: { ws: { seq: 0, hash: "00".repeat(32), genesis: c.newGenesis } },
        });
      }));
    });
    const rogueStart = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(rogueStart.error, undefined, rogueStart.error?.message);
    await pumpBoth(c, () => false, 200);
    const rogueCommit = await askB(c, "lock.pairCode", { workspace: "ws", code: fixedCode });
    assert.equal(rogueCommit.error?.code, "lock_refused", "mismatched wsRoots MUST fail closed");
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis, "old pin untouched after rogue peer");
  } finally {
    c.cleanup();
  }
});

test("Pion-only moved workspace (Astra P1 #3): recovers via /lock/heads + /lock/given without 'told' and immediately lands inForce 'on' (never waiting)", async () => {
  const c = await setupTwoCoreCluster({ stationIds: [S1], listedIds: [S1], moved: true, newIncludesB: true });
  try {
    // Only station S1 is a Pion station omitting `"told"`, serving `heads` + `bodies` via `/lock/heads` + `/lock/given`.
    c.stationsB.set(S1, { kind: "admit", chain: [...c.newChain], pion: true, logs: c.newMovedLogs, bodies: c.newMovedBodies });

    await c.runReadB();
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis);
    assert.equal((await c.lockTopicB()).replacedGenesis, c.newGenesis);

    const started = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(started.error, undefined, started.error?.message);

    let code = "";
    for (let i = 0; i < 40; i++) {
      const pairing = (await c.promptsA()).pairing;
      if (pairing.length === 1) { code = pairing[0].code; break; }
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.match(code, /^[0-9]{6}$/);

    const ok = await askB(c, "lock.pairCode", { workspace: "ws", code });
    assert.equal(ok.error, undefined, ok.error?.message);
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.newGenesis);
    // Immediately after commit (even before any subsequent read), `inForceOf` MUST be `"on"`, NEVER `"waiting"`!
    assert.equal(inForceOf(c.rB.core.inner, "ws").said, "on", "Pion-only moved recovery must immediately compute inForce 'on'");
    const keptRec = c.rB.core.inner.data.record("lockLogs", "ws") as { logs?: { genesis: string }[] } | undefined;
    assert.deepEqual(keptRec?.logs?.map((l) => l.genesis), [c.newMovedLogs![0]!.genesis]);

    // Subsequent normal read against the Pion-only station keeps `inForceOf === "on"`.
    await c.runReadB();
    assert.equal(inForceOf(c.rB.core.inner, "ws").said, "on");
  } finally {
    c.cleanup();
  }
});

test("security (Astra P1 #2): moved workspace revocation rollback where station omits PAKE movedRoots head rejects with zero pin change", async () => {
  const c = await setupTwoCoreCluster({ moved: true, newIncludesB: true });
  try {
    // Stations serve a TRUNCATED personal log (only seq 0..1, missing the newer head committed by Device A's `movedRoots`!).
    const fullLog = c.newMovedLogs![0]!;
    const truncatedLogs = [{ genesis: fullLog.genesis, entries: fullLog.entries.slice(0, 2) }];
    c.stationsB.set(S1, { kind: "admit", chain: [...c.newChain], logs: truncatedLogs, bodies: c.newMovedBodies });
    c.stationsB.set(S2, { kind: "admit", chain: [...c.newChain], logs: truncatedLogs, bodies: c.newMovedBodies });

    const started = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(started.error, undefined, started.error?.message);

    let code = "";
    for (let i = 0; i < 40; i++) {
      const pairing = (await c.promptsA()).pairing;
      if (pairing.length === 1) { code = pairing[0].code; break; }
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.match(code, /^[0-9]{6}$/);

    const rolledBack = await askB(c, "lock.pairCode", { workspace: "ws", code });
    assert.equal(rolledBack.error?.code, "lock_refused", "rolled-back moved personal log MUST reject");
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis, "old pin untouched on moved rollback");
  } finally {
    c.cleanup();
  }
});

test("security (Astra P1 #4 & P1 #5): failed adoptRoot never mutates personal lock, and mid-commit pairCancel aborts with zero pin change", async () => {
  const c = await setupTwoCoreCluster({ moved: false, newIncludesB: false });
  try {
    c.stationsB.set(S1, { kind: "refuse", head: headOf(c.newChain) });
    c.stationsB.set(S2, { kind: "refuse", head: headOf(c.newChain) });

    // Spy on `personal.joined` to prove a failed adoptRoot NEVER mutates the personal lock!
    const realPersonalB = c.rB.core.inner.adb.personal();
    let joinedCalls = 0;
    const proxyB = new Proxy(realPersonalB, {
      get: (t, p) => {
        if (p === "joined") {
          return (...args: unknown[]) => {
            joinedCalls++;
            return (t as any).joined(...args);
          };
        }
        return typeof (t as any)[p] === "function" ? (t as any)[p].bind(t) : (t as any)[p];
      },
    });
    c.rB.core.inner.adb.personal = () => proxyB as never;

    // 1. Rogue peer sends `workspaces: ["ws", "person:s1"]` + a valid personal chain + mismatched `wsRoots` -> MUST reject
    //    AND NEVER call `personal.joined`!
    const { pairSession, pakeKeys, pakeStart } = await import("../src/pair.ts");
    const foreignSigner = makeSigner(0x88);
    const p0 = signEntry(foreignSigner, next("person:s1", null, 1000, "genesis", {
      sub: "s1",
      device: { key: foreignSigner.id, id: DEV_A, label: "A" },
    }));
    const p1 = signEntry(foreignSigner, next("person:s1", headOf([p0]), 1001, "device", {
      key: makeSigner(0x89).id,
      id: ME,
      label: "B",
    }));
    const fixedCode = "135790";
    c.setPeerOverride((id, there) => {
      c.rB.core.inner.runner.fork(Effect.gen(function* () {
        const hello = yield* there.next();
        if (!hello) return;
        yield* there.send({ t: "code", workspaces: ["ws"], adoptRoot: true });
        const pk = yield* there.next();
        if (!pk || (pk as any).t !== "pake") return;
        const session = pairSession(ME, id, ["ws"]);
        const st = pakeStart(fixedCode, session, (b) => { for (let i = 0; i < b.length; i++) b[i] = i + 2; });
        const keys = pakeKeys(st, Uint8Array.from(String((pk as any).y).match(/../g)!.map((x) => parseInt(x, 16))), "trusted")!;
        yield* there.send({ t: "pake", y: hex(st.share), mac: hex(keys.mine) });
        const conf = yield* there.next();
        if (!conf || (conf as any).t !== "confirm") return;
        yield* there.send({
          t: "approved",
          workspaces: ["ws", "person:s1"],
          failed: [],
          chains: { s1: [p0, p1] },
          wsRoots: { ws: { seq: 0, hash: "00".repeat(32), genesis: c.newGenesis } },
        });
      }));
    });
    const s1 = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(s1.error, undefined, s1.error?.message);
    await pumpBoth(c, () => false, 200);
    const r1 = await askB(c, "lock.pairCode", { workspace: "ws", code: fixedCode });
    assert.equal(r1.error?.code, "lock_refused");
    assert.equal(joinedCalls, 0, "failed adoptRoot MUST NOT call personal.joined");
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis);

    // 2. Mid-commit `lock.pairCancel` while awaiting Cloud GET in `commitAdoptedRoot` aborts with zero pin change!
    c.setPeerOverride(null);
    const s2 = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(s2.error, undefined, s2.error?.message);
    let code2 = "";
    for (let i = 0; i < 40; i++) {
      const pairing = (await c.promptsA()).pairing;
      if (pairing.length === 1) { code2 = pairing[0].code; break; }
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.match(code2, /^[0-9]{6}$/);

    // Cancel pairing right when `commitAdoptedRoot` hits Cloud GET!
    let cancelTriggered = false;
    c.setCloudOverrideB(() => {
      if (!cancelTriggered) {
        cancelTriggered = true;
        c.rB.core.inner.runner.fork(Effect.ignore(Effect.tryPromise(() => c.rB.ask("lock.pairCancel", { workspace: "ws" }))));
      }
      const cur = c.rA.cloud.chains.get("ws") ?? [];
      return { head: c.rA.cloud.head("ws"), entries: [...cur] };
    });
    const r2 = await askB(c, "lock.pairCode", { workspace: "ws", code: code2 });
    assert.equal(cancelTriggered, true);
    assert.equal(r2.error?.code, "pair_ended", "cancelled pairing aborts commit cleanly");
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis, "cancelled commit MUST NOT swap pin");
  } finally {
    c.cleanup();
  }
});

test("security (Astra P1 #1): cross-member adoptRoot displays real member identity (ownRequest=false) before PAKE and rejects post-PAKE sub swap", async () => {
  const c = await setupTwoCoreCluster({
    moved: false,
    newIncludesB: false,
    alsoA: {
      members: [
        { sub: "s1", email: "a@x.com", name: "Owner A", role: "owner" },
        { sub: "s2", email: "b@x.com", name: "Member B", role: "member" },
      ],
    },
  });
  try {
    const [trusted, remote] = await pipe();
    c.rA.core.inner.runner.fork(serveTrusted(c.rA.core.inner, PHONE, DEV_A, trusted));

    // Send hello claiming `sub: "s2"` (another member, NOT Device A's own `s1`).
    await Effect.runPromise(remote.send({
      t: "hello",
      v: 1,
      workspaces: [],
      adoptRoot: { ws: "ws", genesis: c.newGenesis, sub: "s2" },
      kind: "app",
      build: "0.1.0",
      label: "",
      sign_key: null,
    }));
    let ans: any = null;
    c.rA.core.inner.runner.fork(Effect.map(remote.next(), (m) => { ans = m; }));
    await pumpBoth(c, () => ans !== null);
    assert.deepEqual(ans, { t: "code", workspaces: ["ws"], adoptRoot: true });

    // Device A's prompt MUST show `ownRequest: false` and `s2`'s real email & name BEFORE PAKE!
    const pairing = (await c.promptsA()).pairing;
    assert.equal(pairing.length, 1);
    assert.equal(pairing[0].ownRequest, false, "cross-member adoptRoot MUST show ownRequest=false");
    assert.equal(pairing[0].email, "b@x.com");
    assert.equal(pairing[0].name, "Member B");

    // Attempt a post-PAKE credential swap (`c.sub === "s1"` instead of `"s2"` shown on prompt) -> MUST deny!
    const { pairSession, pakeKeys, pakeStart } = await import("../src/pair.ts");
    const session = pairSession(PHONE, DEV_A, ["ws"]);
    const st = pakeStart(pairing[0].code, session, (b) => { for (let i = 0; i < b.length; i++) b[i] = i + 3; });
    await Effect.runPromise(remote.send({ t: "pake", y: hex(st.share) }));
    let pReply: any = null;
    c.rA.core.inner.runner.fork(Effect.map(remote.next(), (m) => { pReply = m; }));
    await pumpBoth(c, () => pReply !== null);
    const keys = pakeKeys(st, Uint8Array.from(String(pReply.y).match(/../g)!.map((x) => parseInt(x, 16))), "new")!;
    await Effect.runPromise(remote.send({
      t: "confirm",
      mac: hex(keys.mine),
      waitAsk: true,
      later: {
        label: "Spoofed",
        sign_key: "ed25519:" + "11".repeat(32),
        build: "0.1.0",
        credentials: { ws: c.g.credential("ws", PHONE, "s1") }, // Wrong sub ("s1" != "s2")!
      },
    }));
    let finalMsg: any = null;
    c.rA.core.inner.runner.fork(Effect.gen(function* () {
      let m = yield* remote.next();
      while (m && (m as any).t === "asking") m = yield* remote.next();
      finalMsg = m;
    }));
    await pumpBoth(c, () => finalMsg !== null);
    assert.deepEqual(finalMsg, { t: "no", error: "denied" }, "post-PAKE sub mismatch MUST be denied");
  } finally {
    c.cleanup();
  }
});
