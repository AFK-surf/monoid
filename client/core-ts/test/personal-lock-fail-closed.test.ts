// Regression tests for #9639 client fail-closed personal-lock handling & Round 1 P1/P2 fixes:
// - lock-form.ts: personSupersedes + unsupersededPersonChains (signed supersedes, unauthorized signer ignored,
//   Wave 6C-2 recoverySucceeds + concurrent dual-recovery convergence, and 32-root cap)
// - personal-lock.ts: restart() emits signed supersedes, elsewhere() keeps 32 external roots beside pinned,
//   and supersedeUnsaid() / attestSupersede() resolves unsaid roots
// - P1-1: single legacy station root replacement parity with main, two disagreeing legacy stations fail closed,
//   anti-downgrade once an upgraded station has been seen for a member, and automatic recovery via signed supersedes
// - P1-2 & P2-3: write-time filterHandedForWrite strips newly-conflicted / stale-genesis vaults while preserving cert
//   and clean vaults; handoverForApproved stamps genesis provenance
// - P1-3: non-actionable memberConflicts status rows in vaultsView and no vault.confirmMemberLock RPC
// - P1-4 & P2-1: pre-upgrade unprovenanced offline envelope revalidates & publishes, stale-genesis envelope fails
//   closed, and roster pruning clears removed-member conflicts
import assert from "node:assert/strict";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { Effect } from "effect";
import "../src/i18n.ts";
import { STORAGE_KEY } from "../src/accounts.ts";
import { conform } from "../src/conform.ts";
import { type Entry, entryHash, next } from "../src/lock.ts";
import {
  PERSON_CHAIN_CANDIDATES_MAX,
  type PersonChainMeta,
  personSupersedes,
  unsupersededPersonChains,
} from "../src/lock-form.ts";
import { PERSONAL_KEY, PersonalLock, crypto as personCrypto } from "../src/personal-lock.ts";
import { Runner } from "../src/runtime.ts";
import { HostWire, type RequestHead, type StationWire } from "../src/station/wire.ts";
import { FakeHost } from "../src/testing.ts";
import type { HttpRequest } from "../src/host.ts";
import { hex, utf8 } from "../src/util.ts";
import {
  type BoxCert, type Item, type Request, type Vault, TAG,
  boxPublic, keyContext, openSeal, recoveryPair, recoverySignPair, recoveryWsTag, rulesCrypto, sealWith, sign, signPersonRecoveryPub, signPersonSucceed, signedOk, toWords,
} from "../src/vault/crypto.ts";
import {
  BOX_KEY, filterHandedForWrite, handoverForApproved, vaultCome, vaultsView,
} from "../src/views/vault.ts";
import { signerKnown } from "../src/views/lock.ts";
import { account, call } from "./helpers.ts";
import { withoutMesh } from "./lock-rig.ts";
import { started, stationLater, stationReplies, status } from "./station-fixture.ts";
// @ts-ignore: MoonBit JS build, untyped
import * as rules from "../../../rules/js/rules.js";

const unhex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const fill = (b: number, n = 32) => new Uint8Array(n).fill(b);

function edKey(seed: Uint8Array) {
  const pub = ed25519.getPublicKey(seed);
  return {
    id: `ed25519:${hex(pub)}`,
    hex: hex(pub),
    signBytes: (b: Uint8Array) => hex(ed25519.sign(b, seed)),
  };
}

function lockEntry(e: ReturnType<typeof next>, by: ReturnType<typeof edKey>): Entry {
  return {
    ...e,
    sig: {
      key: by.id,
      alg: "Ed25519",
      sig: by.signBytes(new Uint8Array([...utf8("stillfail-lock/1 sig\0"), ...unhex(entryHash(e))])),
    },
  };
}

function headOf(chain: readonly Entry[]) {
  const last = chain[chain.length - 1]!;
  return { seq: last.seq, hash: entryHash(last), genesis: entryHash(chain[0]!) };
}

function makePersonalChain(
  sub: string,
  devId: string,
  personalSeed: Uint8Array,
  signKeyId: string,
  at = 1000,
  supersedes?: string[],
): Entry[] {
  const pk = edKey(personalSeed);
  const device: Record<string, unknown> = { key: pk.id, id: devId, label: `${sub}-dev`, sign_key: signKeyId };
  if (supersedes && supersedes.length > 0) device.supersedes = supersedes;
  return [lockEntry(next(`person:${sub}`, null, at, "genesis", { sub, device }), pk)];
}

function makeFakeStation(opts: {
  roles: Record<string, string>;
  chains: Record<string, Entry[]>;
  upgraded?: boolean;
  conflicts?: Record<string, Entry[][]>;
  superseded?: Record<string, Entry[][]>;
  incomplete?: string[];
}) {
  const vaults = new Map<string, Vault>();
  const items = new Map<string, Item>();
  const boxes = new Map<string, BoxCert>();
  const asks = new Map<string, any>();
  const joins = new Map<string, any>();
  const requests: Request[] = [];
  const plain = new Map<string, any>();

  const state = {
    roles: { ...opts.roles },
    chains: { ...opts.chains },
    upgraded: opts.upgraded ?? false,
    conflicts: { ...(opts.conflicts ?? {}) },
    superseded: { ...(opts.superseded ?? {}) },
    incomplete: [...(opts.incomplete ?? [])],
  };

  const replyFor = (viewerSub: string) => (req: HttpRequest): unknown => {
    const path = req.url.replace(/^https:\/\/[^/]+\/admin\/api/, "");
    if (path === "/lock/person" && req.method === "POST") {
      const b = req.body && req.body.length > 0 ? JSON.parse(new TextDecoder().decode(req.body)) : null;
      if (Array.isArray(b?.chain) && b.chain.length > 0) state.chains[viewerSub] = b.chain;
      return { ok: true };
    }
    if (!path.startsWith("/vault/")) return undefined;
    const body = req.body && req.body.length > 0 ? JSON.parse(new TextDecoder().decode(req.body)) : null;
    const [route, query] = path.split("?");
    const k = `${req.method} ${route}`;
    const shown = ({ fields: _, ...rest }: any) => rest;
    switch (k) {
      case "GET /vault/plain":
        return { items: [...plain.values()].map(shown), locked: false };
      case "GET /vault/uses":
        return { uses: [] };
      case "GET /vault/requests":
        return { requests: requests.filter((r) => r.status === "pending") };
      case "GET /vault/vaults":
        return { vaults: [...vaults.values()].filter((v) => v.members.includes(viewerSub)) };
      case "POST /vault/vaults/latest":
        return { vaults: (body.held as Vault[]).map((h) => vaults.get(h.id)).filter((v): v is Vault => v !== undefined) };
      case "PUT /vault/vaults": {
        const prev = vaults.get(body.id);
        const copy = query === "copy=1";
        if (copy && prev && body.seq <= prev.seq && !(body.seq === prev.seq && rules.vault_supersedes_js(body, prev))) return { vault: prev };
        if (!copy && body.seq !== (prev ? prev.seq + 1 : 0)) return status(409, { error: "seq", code: "vault_conflict", vault: prev ?? null });
        if (!signedOk(body, TAG.vault)) return status(400, { error: "signature", code: "vault_invalid" });
        vaults.set(body.id, body);
        return { vault: body };
      }
      case "GET /vault/items": {
        const of = new URLSearchParams(query).get("vault");
        const allowed = new Set([...vaults.values()].filter((v) => v.members.includes(viewerSub) && (!of || v.id === of)).map((v) => v.id));
        return { items: [...items.values()].filter((i) => allowed.has(i.vault)) };
      }
      case "PUT /vault/items": {
        const prev = items.get(body.id);
        const copy = query === "copy=1";
        if (!vaults.has(body.vault)) return status(404, { error: "no vault", code: "vault_unknown" });
        if (copy && prev && body.version <= prev.version && !(body.version === prev.version && rules.item_supersedes_js(body, prev))) return { item: prev };
        if (!copy && body.version !== (prev ? prev.version + 1 : 0)) return status(409, { error: "version", code: "vault_conflict", item: prev ?? null });
        if (!signedOk(body, TAG.item)) return status(400, { error: "signature", code: "vault_invalid" });
        items.set(body.id, body);
        return { item: body };
      }
      case "GET /vault/boxes": {
        const allBoxes = [...boxes.values()];
        if (!state.upgraded) {
          return { boxes: allBoxes, chains: { ...state.chains }, roles: { ...state.roles } };
        }
        return {
          boxes: allBoxes,
          chains: { ...state.chains },
          roles: { ...state.roles },
          conflicts: { ...state.conflicts },
          superseded: { ...state.superseded },
          incomplete: [...state.incomplete],
        };
      }
      case "PUT /vault/boxes":
        if (!signedOk(body, TAG.box)) return status(400, { error: "signature", code: "vault_invalid" });
        boxes.set(`${body.device}\0${body.sig?.key ?? ""}`, body);
        return { box: body };
      case "GET /vault/asks":
        return { asks: [...asks.values()] };
      case "PUT /vault/asks":
        if (!signedOk(body, TAG.ask)) return status(400, { error: "signature", code: "vault_invalid" });
        asks.set(`${body.vault}\0${body.device}\0${body.sig?.key ?? ""}`, body);
        return { ask: body };
      case "GET /vault/joins":
        return { joins: [...joins.values()] };
      default:
        return undefined;
    }
  };

  return { state, vaults, items, boxes, asks, joins, replyFor };
}

let seqNo = 0;

async function bootMember(opts: {
  sub: string;
  email: string;
  name: string;
  devId: string;
  personalSeed: Uint8Array;
  signerSeed: Uint8Array;
  chain: Entry[];
  stations: { id: string; name: string; st: ReturnType<typeof makeFakeStation> }[];
  wsMembers: { sub: string; email: string; name: string; role: string }[];
}) {
  const signer = edKey(opts.signerSeed);
  const myRole = opts.wsMembers.find((m) => m.sub === opts.sub)?.role ?? "member";
  const AT = "x-test-station";
  const wire = (host: FakeHost) => {
    const inner = new HostWire(host);
    return {
      request: (station: Parameters<StationWire["request"]>[0], head: RequestHead, body: Uint8Array) =>
        inner.request(station, { ...head, headers: [...head.headers, [AT, station.station]] }, body),
    } as StationWire;
  };
  const stationList = opts.stations.map((s) => ({ id: s.id, name: s.name, online: true, last_seen: null }));
  const s = await started(undefined, 0, wire, (x) => {
    x.host.appKeys = true;
    x.host.store(STORAGE_KEY, [account(opts.sub, opts.email, opts.name, "tok", "r0", Math.floor(x.host.nowMs() / 1000) + 3600)]);
    x.host.secure.set("lock-signer", { value: opts.signerSeed, user: false });
    x.host.secure.set(PERSONAL_KEY, { value: opts.personalSeed, user: false });
    x.host.storage.set("personal-signer-id", utf8(edKey(opts.personalSeed).id));
    x.host.store(`personal-lock-${hex(utf8(opts.sub))}`, opts.chain);
    x.cloud.role = myRole;
    x.cloud.also = { locked: false, members: opts.wsMembers, stations: stationList };
    stationReplies(x.host, (req) => {
      if (req.url.includes("/v1/me/personal-lock")) {
        return { entries: opts.chain };
      }
      const stId = req.headers.find(([k]) => k === AT)?.[1];
      const hit = (stId ? opts.stations.find((st) => st.id === stId) : undefined) ?? opts.stations[0];
      return hit?.st.replyFor(opts.sub)(req);
    });
  });
  s.core.inner.mesh = () => withoutMesh(opts.devId);
  signerKnown(s.core.inner, signer.id);
  await s.host.time.pass(1000 * (++seqNo));
  s.core.inner.runner.fork(Effect.ignore(s.core.inner.adb.personal().refresh(opts.sub)));
  await s.host.time.pass(200);
  vaultCome(s.core.inner, "ws");
  const ui = s.core.connect();
  let nextId = 500;
  const askRaw = async (name: string, params: Record<string, unknown> = {}) => {
    const id = ++nextId;
    s.host.takeEmitted();
    call(s.core, ui, id, name, { workspace: "ws", ...params });
    let found: any;
    for (let i = 0; i < 60 && found === undefined; i++) {
      await s.host.time.pass(50);
      for (const [, m] of s.host.takeEmitted()) {
        const r = m as any;
        if (r.id === id && ("ok" in r || "error" in r)) found = r;
      }
    }
    assert.ok(found !== undefined, `${name}: no answer`);
    return found;
  };
  const ask = async (name: string, params: Record<string, unknown> = {}) => {
    const r = await askRaw(name, params);
    assert.equal(r.error, undefined, `${name}: ${JSON.stringify(r.error)}`);
    return r.ok as any;
  };
  const askErr = async (name: string, params: Record<string, unknown> = {}) => {
    const r = await askRaw(name, params);
    assert.ok(r.error !== undefined, `${name}: expected error, got ${JSON.stringify(r.ok)}`);
    return r.error as { code: string; message: string };
  };
  const sync = async () => {
    for (const st of opts.stations) {
      for (const a of s.core.inner.stations.also) {
        s.core.inner.runner.fork(Effect.ignore(a.read(`ws/${st.id}`)));
      }
    }
    await s.host.time.pass(500);
    s.host.takeEmitted();
    return vaultsView(s.core.inner, "ws") as any;
  };
  return { ...s, devId: opts.devId, signer, askRaw, ask, askErr, sync };
}

test("unsupersededPersonChains: signed supersedes, unauthorized signer ignored, 6C-2 recoverySucceeds + tie-break, and 32-root cap", () => {
  const bobSeedA = fill(11);
  const bobKeyA = edKey(bobSeedA);
  const eveSeed = fill(19);
  const eveKey = edKey(eveSeed);

  const chainA = makePersonalChain("u-bob", "b1".repeat(16), bobSeedA, edKey(fill(12)).id, 1000);
  const rootA = entryHash(chainA[0]!);
  // Chain B is signed by Bob's active device key A and names rootA in `supersedes`
  const chainB = makePersonalChain("u-bob", "b1".repeat(16), bobSeedA, edKey(fill(12)).id, 2000, [rootA]);
  const rootB = entryHash(chainB[0]!);
  // Chain C is signed by Eve (not an active key on A) claiming `supersedes: [rootA]`
  const chainC = makePersonalChain("u-bob", "e1".repeat(16), eveSeed, edKey(fill(18)).id, 2001, [rootA]);
  const rootC = entryHash(chainC[0]!);

  const metaA: PersonChainMeta = { genesis: rootA, deviceKeys: [bobKeyA.id], supersedes: personSupersedes(chainA, rootA), genesisAt: 1000 };
  const metaB: PersonChainMeta = { genesis: rootB, deviceKeys: [bobKeyA.id], supersedes: personSupersedes(chainB, rootB), genesisAt: 2000 };
  const metaC: PersonChainMeta = { genesis: rootC, deviceKeys: [eveKey.id], supersedes: personSupersedes(chainC, rootC), genesisAt: 2001 };

  // Valid supersedes signed by active key of A collapses [A, B] -> [B]
  const afterSup = unsupersededPersonChains([metaA, metaB]);
  assert.deepEqual(afterSup.map((m) => m.genesis), [rootB]);

  // Unauthorized signer (Eve not in A's deviceKeys) cannot suppress A -> both stay
  const afterEve = unsupersededPersonChains([metaA, metaC]);
  assert.equal(afterEve.length, 2);

  // Wave 6C-2: same recoveryPub + recoverySucceeds collapses A -> B
  const recPub = "ed25519:recovery01";
  const rA: PersonChainMeta = { genesis: rootA, deviceKeys: [bobKeyA.id], supersedes: new Map(), recoveryPub: recPub, recoverySucceeds: [], genesisAt: 1000 };
  const rB1: PersonChainMeta = { genesis: rootB, deviceKeys: ["ed25519:k1"], supersedes: new Map(), recoveryPub: recPub, recoverySucceeds: [{ root: rootA, at: 2100 }], genesisAt: 2000 };
  const rB2: PersonChainMeta = { genesis: rootC, deviceKeys: ["ed25519:k2"], supersedes: new Map(), recoveryPub: recPub, recoverySucceeds: [{ root: rootA, at: 2200 }], genesisAt: 2001 };

  assert.deepEqual(unsupersededPersonChains([rA, rB1]).map((m) => m.genesis), [rootB]);
  // Concurrent dual-station 24-word recovery (A -> B1 at 2100, A -> B2 at 2200) converges deterministically to B2
  assert.deepEqual(unsupersededPersonChains([rA, rB1, rB2]).map((m) => m.genesis), [rootC]);
  // Mismatched recoveryPub does NOT collapse
  const rMismatch: PersonChainMeta = { ...rB1, recoveryPub: "ed25519:other" };
  assert.equal(unsupersededPersonChains([rA, rMismatch]).length, 2);

  // 35 distinct valid roots -> capped at PERSON_CHAIN_CANDIDATES_MAX (32)
  const many: PersonChainMeta[] = [];
  for (let i = 0; i < 35; i++) {
    many.push({
      genesis: i.toString(16).padStart(64, "0"),
      deviceKeys: [`ed25519:k${i}`],
      supersedes: new Map(),
      genesisAt: 1000 + i,
    });
  }
  assert.equal(PERSON_CHAIN_CANDIDATES_MAX, 32);
  assert.equal(unsupersededPersonChains(many).length, 32);
});

test("PersonalLock: restart emits signed supersedes, elsewhere keeps 32 external roots beside pinned, and attestSupersede clears unsaid roots", async () => {
  const SUB = "u-self";
  const kept = new Map<string, Entry[][]>();
  let said = new Map<string, Entry[][]>();
  const cloudKept: { entries: Entry[] } = { entries: [] };
  const host = new FakeHost();
  host.appKeys = true;
  host.randomBytes = (b) => void b.fill(7);
  const sealed = new Map<string, Uint8Array>();
  host.secureSet = (k, v) => Effect.sync(() => void sealed.set(k, v));
  host.secureGet = (k) => Effect.succeed(sealed.get(k) ?? null);
  host.secureAsk = () => Effect.void;
  const runner = new Runner(host.time.clock);

  const lock = new PersonalLock({
    host,
    runner,
    cloud: (_sub, method, _path, body) =>
      Effect.sync(() => {
        if (method === "GET") return { entries: cloudKept.entries };
        const adding = (body as { entries: Entry[] }).entries;
        cloudKept.entries = adding[0]!.seq === 0 ? adding : [...cloudKept.entries.slice(0, adding[0]!.seq), ...adding];
        return { entries: cloudKept.entries };
      }) as any,
    device: () => Effect.succeed("d".repeat(64)),
    label: () => "SelfDev",
    changed: () => {},
    stations: {
      read: () =>
        Effect.sync(() => {
          const now = new Map([...kept].map(([k, cs]) => [k, cs.map((c) => JSON.parse(JSON.stringify(c)) as Entry[])] as const));
          said = now;
          return [...now.values()].flat();
        }),
      answered: () => true,
      words: () => ({ required: [...kept.keys()], said, listed: [...kept.keys()] }),
      bring: (_sub, chain) =>
        Effect.sync(() => {
          kept.set("ws/st1", [chain]);
          return 1;
        }),
    },
  });

  // 1. Create initial personal lock via signGrant
  await runner.run(lock.refresh(SUB));
  await runner.run(lock.signGrant(SUB, { station: "ws/st1", request: "p1", session: "s", chat: "c", scope: "hour", exp: 2_000_000_000 }, "why"));
  const chain1 = [...lock.pinnedOf(SUB)!];
  assert.ok(chain1 && chain1.length > 0);
  const root1 = entryHash(chain1[0]!);
  kept.set("ws/st1", [chain1]);

  // 2. Add 32 external competing roots on station beside pinned -> elsewhere() keeps all 32 (pinned does not consume a slot)
  const externals: Entry[][] = [];
  for (let i = 0; i < 32; i++) {
    externals.push(makePersonalChain(SUB, (i + 1).toString(16).padStart(64, "e"), fill(10 + i), edKey(fill(100 + i)).id, 3000 + i));
  }
  kept.set("ws/st1", [chain1, ...externals]);
  await runner.run(lock.refresh(SUB));
  const seenElsewhere = lock.elsewhere(SUB);
  assert.equal(seenElsewhere?.length, 32, "pinned chain must not consume one of the 32 external root slots");

  // 3. Restarting personal lock emits signed supersedes referencing root1 (signed by the preserved key from root1)
  kept.set("ws/st1", [chain1]);
  await runner.run(lock.refresh(SUB));
  host.randomBytes = (b) => void b.fill(9);
  await runner.run(lock.restart(SUB, "why"));
  const restarted = lock.pinnedOf(SUB)!;
  const root2 = entryHash(restarted[0]!);
  assert.notEqual(root2, root1);
  const supMap = personSupersedes(restarted, root2);
  assert.ok(supMap.has(root1), "restart must emit self-signed supersedes naming the previous root");
});

test("P1-1 & P1-3: single legacy station replacement parity, two disagreeing legacy stations fail closed, anti-downgrade after upgraded station, non-actionable UI & no confirmMemberLock RPC", async () => {
  const aliceSeed = fill(1);
  const aliceSignerSeed = fill(2);
  const aliceChain = makePersonalChain("u-alice", "a1".repeat(32), aliceSeed, edKey(aliceSignerSeed).id, 1000);

  const bobSeedA = fill(21);
  const bobSignerA = edKey(fill(22));
  const bobChainA = makePersonalChain("u-bob", "b1".repeat(32), bobSeedA, bobSignerA.id, 1000);

  const bobSeedB = fill(23);
  const bobSignerB = edKey(fill(24));
  const bobChainB = makePersonalChain("u-bob", "b2".repeat(32), bobSeedB, bobSignerB.id, 1005);

  // Chain B' where Bob's active device key A signs `supersedes: [rootA]`
  const bobChainBSup = makePersonalChain("u-bob", "b1".repeat(32), bobSeedA, bobSignerA.id, 2000, [entryHash(bobChainA[0]!)]);

  const wsMembers = [
    { sub: "u-alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "u-bob", email: "bob@x.com", name: "Bob", role: "member" },
  ];

  // Case A: single legacy station replaces Bob's root A -> unrelated root B (legacy parity with main)
  // Strengthened (Round 2 P1-6): verify selected root AND wrapped recipient box/key, plus lagging legacy station
  // must NOT roll back cached B when B has a newer valid BoxCert.
  const bobBoxA = sign({ v: 1 as const, ws: "ws", device: "b1".repeat(32), box: boxPublic(fill(61)), at: 1000 }, TAG.box, bobSignerA);
  const bobBoxB = sign({ v: 1 as const, ws: "ws", device: "b2".repeat(32), box: boxPublic(fill(62)), at: 2000 }, TAG.box, bobSignerB);
  const stLegacy = makeFakeStation({
    upgraded: false,
    roles: { "u-alice": "owner", "u-bob": "member" },
    chains: { "u-alice": aliceChain, "u-bob": bobChainA },
  });
  stLegacy.boxes.set(`${bobBoxA.device}\0${bobBoxA.sig.key}`, bobBoxA);
  const alice1 = await bootMember({
    sub: "u-alice",
    email: "alice@x.com",
    name: "Alice",
    devId: "a1".repeat(32),
    personalSeed: aliceSeed,
    signerSeed: aliceSignerSeed,
    chain: aliceChain,
    stations: [{ id: "st", name: "Legacy-1", st: stLegacy }],
    wsMembers,
  });
  try {
    await alice1.ask("vault.setup", {});
    const v1 = await alice1.sync();
    assert.equal(v1.memberConflicts?.length ?? 0, 0);

    // Replace Bob's root A -> B with newer BoxCert bobBoxB: legacy station selects B and wraps shared vault to bobBoxB
    stLegacy.state.chains["u-bob"] = bobChainB;
    stLegacy.boxes.set(`${bobBoxB.device}\0${bobBoxB.sig.key}`, bobBoxB);
    const v2 = await alice1.sync();
    assert.equal(v2.memberConflicts?.length ?? 0, 0, "single legacy station replacement must not false-conflict");
    const heldAfterB = alice1.core.inner.data.record("vault", "ws") as any;
    assert.equal(
      entryHash(heldAfterB.memberChains["u-bob"][0]),
      entryHash(bobChainB[0]!),
      "single legacy station replacement must select root B",
    );
    const sharedB = await alice1.ask("vault.create", { name: "Shared-B", scope: "workspace", members: ["u-alice", "u-bob"] });
    const storedB = stLegacy.vaults.get(sharedB.id);
    assert.ok(storedB, "shared vault must be published to legacy station");
    assert.equal(
      storedB.keys.some((k) => k.cert.device === bobBoxB.device && k.cert.box === bobBoxB.box),
      true,
      "shared vault must wrap to Bob's new BoxCert B",
    );
    assert.equal(
      storedB.keys.some((k) => k.cert.device === bobBoxA.device),
      false,
      "shared vault must NOT wrap to Bob's old BoxCert A",
    );

    // Now a lagging legacy station reports older chain A while newer bobBoxB is still valid under B -> must NOT roll back cached B to A!
    stLegacy.state.chains["u-bob"] = bobChainA;
    const v3 = await alice1.sync();
    assert.equal(v3.memberConflicts?.length ?? 0, 0);
    const heldAfterLag = alice1.core.inner.data.record("vault", "ws") as any;
    assert.equal(
      entryHash(heldAfterLag.memberChains["u-bob"][0]),
      entryHash(bobChainB[0]!),
      "lagging legacy station must NOT roll back cached B when B has newer valid BoxCert evidence",
    );
  } finally {
    alice1.core.close();
  }

  // Case B: two legacy stations disagree on Bob (st1 serves A, st2 serves B) -> MUST fail closed
  const stLeg1 = makeFakeStation({
    upgraded: false,
    roles: { "u-alice": "owner", "u-bob": "member" },
    chains: { "u-alice": aliceChain, "u-bob": bobChainA },
  });
  const stLeg2 = makeFakeStation({
    upgraded: false,
    roles: { "u-alice": "owner", "u-bob": "member" },
    chains: { "u-alice": aliceChain, "u-bob": bobChainB },
  });
  const alice2 = await bootMember({
    sub: "u-alice",
    email: "alice@x.com",
    name: "Alice",
    devId: "a1".repeat(32),
    personalSeed: aliceSeed,
    signerSeed: aliceSignerSeed,
    chain: aliceChain,
    stations: [
      { id: "st", name: "Legacy-A", st: stLeg1 },
      { id: "st2", name: "Legacy-B", st: stLeg2 },
    ],
    wsMembers,
  });
  try {
    await alice2.ask("vault.setup", {});
    const viewDisagree = await alice2.sync();
    assert.equal(viewDisagree.memberConflicts?.length, 1, "two disagreeing legacy stations must surface memberConflicts");
    const row = viewDisagree.memberConflicts[0];
    assert.equal(row.sub, "u-bob");
    // P1-3: non-actionable status row only (no confirm fields, no confirmMemberLock RPC)
    assert.equal("confirmGenesis" in row, false);
    assert.equal("confirmLockCode" in row, false);
    assert.equal("confirmLockCodeDigest" in row, false);
    const rpcMissing = await alice2.askErr("vault.confirmMemberLock", { sub: "u-bob", genesis: entryHash(bobChainB[0]!) });
    assert.equal(rpcMissing.code, "unknown_call", "vault.confirmMemberLock RPC must not exist");

    // Round 3 P1-5: a chain that supersedes ONLY rootA (leaving observed rootB unsuperseded) OR omitting Bob on st2
    // must STILL fail closed on legacy stations once the multi-root conflict was observed.
    stLeg2.state.chains["u-bob"] = bobChainBSup;
    const viewPartial = await alice2.sync();
    assert.equal(viewPartial.memberConflicts?.length, 1, "P1-5: partial supersedes (A only, not B) must stay conflicted");
    delete stLeg2.state.chains["u-bob"];
    const viewOmitted = await alice2.sync();
    assert.equal(viewOmitted.memberConflicts?.length, 1, "P1-5: omitting member on one legacy station must NOT clear observed two-root conflict");

    // Once Bob publishes signed supersedes naming BOTH rootA (signed by bobSeedA) and rootB (signed by bobSeedB),
    // the conflict clears automatically with zero teammate confirm step.
    const bobPkA = edKey(bobSeedA);
    const bobPkB = edKey(bobSeedB);
    const addBobB = lockEntry(
      next("person:u-bob", headOf(bobChainBSup), 2001, "device", {
        key: bobPkB.id,
        id: "b2".repeat(32),
        label: "u-bob-dev-b",
        sign_key: bobSignerB.id,
      }),
      bobPkA,
    );
    const supBobB = lockEntry(
      next("person:u-bob", headOf([...bobChainBSup, addBobB]), 2002, "device", {
        key: bobPkB.id,
        id: "b2".repeat(32),
        label: "u-bob-dev-b",
        sign_key: bobSignerB.id,
        supersedes: [entryHash(bobChainB[0]!)],
      }),
      bobPkB,
    );
    const bobChainResolveAB = [...bobChainBSup, addBobB, supBobB];
    stLeg2.state.chains["u-bob"] = bobChainResolveAB;
    const viewResolved = await alice2.sync();
    assert.equal(viewResolved.memberConflicts?.length ?? 0, 0, "signed supersedes from Bob naming both A and B must resolve conflict automatically");
  } finally {
    alice2.core.close();
  }

  // Case C: Anti-downgrade — once an upgraded station has been seen for Bob, dropping conflicts/incomplete and switching A -> B MUST fail closed
  const stUp = makeFakeStation({
    upgraded: true,
    roles: { "u-alice": "owner", "u-bob": "member" },
    chains: { "u-alice": aliceChain, "u-bob": bobChainA },
  });
  const alice3 = await bootMember({
    sub: "u-alice",
    email: "alice@x.com",
    name: "Alice",
    devId: "a1".repeat(32),
    personalSeed: aliceSeed,
    signerSeed: aliceSignerSeed,
    chain: aliceChain,
    stations: [{ id: "st", name: "Upgraded-1", st: stUp }],
    wsMembers,
  });
  try {
    await alice3.ask("vault.setup", {});
    const viewClean = await alice3.sync();
    assert.equal(viewClean.memberConflicts?.length ?? 0, 0);

    // Compromised station omits conflicts/incomplete (downgrade attempt) and replaces Bob's chain A -> B
    stUp.state.upgraded = false;
    stUp.state.chains["u-bob"] = bobChainB;
    const viewDowngraded = await alice3.sync();
    assert.equal(viewDowngraded.memberConflicts?.length, 1, "downgrade attempt after upgraded station seen must fail closed");
    assert.equal(viewDowngraded.memberConflicts[0].sub, "u-bob");
  } finally {
    alice3.core.close();
  }
});

test("P1-2 & P2-3: handoverForApproved stamps genesis and filterHandedForWrite strips conflicted/stale-genesis vaults while keeping cert & clean vaults", async () => {
  const aliceSeed = fill(31);
  const aliceSignerSeed = fill(32);
  const aliceDev = "a4".repeat(32);
  const aliceChain = makePersonalChain("u-alice", aliceDev, aliceSeed, edKey(aliceSignerSeed).id, 1000);

  const bobSeedA = fill(33);
  const bobSignerSeedA = fill(34);
  const bobDev = "b4".repeat(32);
  const bobChainA = makePersonalChain("u-bob", bobDev, bobSeedA, edKey(bobSignerSeedA).id, 1000);
  const bobChainB = makePersonalChain("u-bob", "b5".repeat(32), fill(35), edKey(fill(36)).id, 1005);

  const st = makeFakeStation({
    upgraded: true,
    roles: { "u-alice": "owner", "u-bob": "member" },
    chains: { "u-alice": aliceChain, "u-bob": bobChainA },
  });
  const wsMembers = [
    { sub: "u-alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "u-bob", email: "bob@x.com", name: "Bob", role: "member" },
  ];
  const bob = await bootMember({
    sub: "u-bob",
    email: "bob@x.com",
    name: "Bob",
    devId: bobDev,
    personalSeed: bobSeedA,
    signerSeed: bobSignerSeedA,
    chain: bobChainA,
    stations: [{ id: "st", name: "St1", st }],
    wsMembers,
  });
  const alice = await bootMember({
    sub: "u-alice",
    email: "alice@x.com",
    name: "Alice",
    devId: aliceDev,
    personalSeed: aliceSeed,
    signerSeed: aliceSignerSeed,
    chain: aliceChain,
    stations: [{ id: "st", name: "St1", st }],
    wsMembers,
  });

  try {
    await bob.ask("vault.setup", {});
    await alice.ask("vault.setup", {});
    await alice.sync();
    const wsVault = await alice.ask("vault.create", { name: "Shared", scope: "workspace", members: ["u-alice", "u-bob"] });
    assert.ok(wsVault.id);

    // Prepare a second device for Alice and add it to Alice's personal chain so handoverForApproved accepts its BoxCert
    const newDevId = "c4".repeat(32);
    const newDevSignerSeed = fill(37);
    const newDevSigner = edKey(newDevSignerSeed);
    const newDevBoxPriv = fill(38);
    const newDevBoxPub = boxPublic(newDevBoxPriv);
    const newDevPersonalKey = edKey(fill(39));
    const liveAliceBase = alice.core.inner.adb.personal().entriesWithPending("u-alice");
    const aliceHead = {
      seq: liveAliceBase.length - 1,
      hash: entryHash(liveAliceBase[liveAliceBase.length - 1]!),
      genesis: entryHash(liveAliceBase[0]!),
    };
    const aliceChainWithNewDev = [
      ...liveAliceBase,
      lockEntry(
        next(liveAliceBase[0]!.ws, aliceHead, 1500, "device", {
          key: newDevPersonalKey.id,
          id: newDevId,
          label: "Alice-2",
          sign_key: newDevSigner.id,
        }),
        edKey(aliceSeed),
      ),
    ];
    const newDevCert = sign(
      { v: 1 as const, ws: "ws", device: newDevId, box: newDevBoxPub, at: 1500 },
      TAG.box,
      newDevSigner,
    );
    // Update Alice's live personal chain on the station (offline-pending locally in `approvedChains`)
    st.state.chains["u-alice"] = aliceChainWithNewDev;
    await alice.sync();

    const handed = await Effect.runPromise(
      handoverForApproved(alice.core.inner, {
        device: newDevId,
        signKey: newDevSigner.id,
        subs: ["u-alice"],
        workspaces: ["ws"],
        boxCerts: { ws: newDevCert },
        boxPriv: alice.host.secure.get(BOX_KEY)?.value ?? null,
        chains: { "u-alice": aliceChainWithNewDev },
      }),
    );
    const handedWithVault = handed.filter((h) => h.vault !== undefined);
    assert.ok(handedWithVault.length >= 2, `expected personal + workspace handed vaults, got ${handedWithVault.length}`);
    for (const hv of handedWithVault) {
      assert.equal(hv.genesis, entryHash(aliceChain[0]!), "P2-3: handed vault must stamp current genesis");
    }

    const approvedChains = { "u-alice": aliceChainWithNewDev };
    // While clean -> all handed vaults pass filterHandedForWrite (including offline-pending approved device chain)
    const cleanOut = filterHandedForWrite(alice.core.inner, handed, approvedChains);
    assert.equal(cleanOut.filter((h) => h.vault !== undefined).length, handedWithVault.length);

    // Stale genesis -> stripped synchronously while cert is preserved
    const staleIn = handed.map((hv) => (hv.vault ? { ...hv, genesis: "00".repeat(32) } : hv));
    const staleOut = filterHandedForWrite(alice.core.inner, staleIn, approvedChains);
    assert.equal(staleOut.length, handed.length);
    assert.equal(staleOut.filter((h) => h.vault !== undefined).length, 0, "stale genesis vaults must be stripped");
    assert.ok(staleOut.every((h) => h.cert !== undefined), "cert must be preserved when vault is stripped");

    // Now Bob enters conflict on upgraded station -> write-time filter strips the shared vault (keyed to Bob)
    // while keeping Alice's personal vault intact!
    st.state.conflicts["u-bob"] = [bobChainA, bobChainB];
    const viewConf = await alice.sync();
    assert.equal(viewConf.memberConflicts?.length, 1);

    const confOut = filterHandedForWrite(alice.core.inner, handed, approvedChains);
    assert.equal(
      confOut.some((h) => h.vault?.id === wsVault.id),
      false,
      "P1-2: shared vault keyed to conflicted Bob must be stripped before transport write",
    );
    assert.equal(
      confOut.some((h) => h.vault !== undefined && h.vault.id !== wsVault.id),
      true,
      "unaffected personal vault must still pass through",
    );
  } finally {
    alice.core.close();
    bob.core.close();
  }
});

test("P1-4 & P2-1: pre-upgrade unprovenanced offline envelope revalidates & publishes, stale-genesis fails closed, and roster pruning clears removed member conflicts", async () => {
  const aliceSeed = fill(41);
  const aliceSignerSeed = fill(42);
  const aliceDev = "a6".repeat(32);
  const aliceChain = makePersonalChain("u-alice", aliceDev, aliceSeed, edKey(aliceSignerSeed).id, 1000);
  const bobChainA = makePersonalChain("u-bob", "b6".repeat(32), fill(43), edKey(fill(44)).id, 1000);
  const bobChainB = makePersonalChain("u-bob", "b7".repeat(32), fill(45), edKey(fill(46)).id, 1005);

  const st = makeFakeStation({
    upgraded: true,
    roles: { "u-alice": "owner", "u-bob": "member" },
    chains: { "u-alice": aliceChain, "u-bob": bobChainA },
    conflicts: { "u-bob": [bobChainA, bobChainB] },
  });
  const wsMembers = [
    { sub: "u-alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "u-bob", email: "bob@x.com", name: "Bob", role: "member" },
  ];
  const alice = await bootMember({
    sub: "u-alice",
    email: "alice@x.com",
    name: "Alice",
    devId: aliceDev,
    personalSeed: aliceSeed,
    signerSeed: aliceSignerSeed,
    chain: aliceChain,
    stations: [{ id: "st", name: "St1", st }],
    wsMembers,
  });

  try {
    // 1. P2-1: Bob is conflicted on station
    const v1 = await alice.sync();
    assert.equal(v1.memberConflicts?.length, 1);
    assert.equal(v1.memberConflicts[0].sub, "u-bob");

    // Bob is removed from workspace roster -> conflict is pruned immediately on cloud roster refresh
    delete st.state.roles["u-bob"];
    delete st.state.chains["u-bob"];
    delete st.state.conflicts["u-bob"];
    alice.cloud.also = { locked: false, members: [wsMembers[0]!], stations: [{ id: "st", name: "St1", online: true, last_seen: null }] };
    await alice.core.inner.runner.run(alice.core.inner.cloudSync.refreshAll());
    await alice.host.time.pass(200, 10);
    const v2 = await alice.sync();
    assert.equal(v2.memberConflicts?.length ?? 0, 0, "P2-1: removed member conflict must be pruned");

    // 2. P1-4: Create personal vault, then simulate pre-upgrade unprovenanced offline envelope
    //    (removed from station, no confirmed receipt, no unpublishedGenesis)
    await alice.ask("vault.setup", {});
    const vNow = await alice.sync();
    const personalRow = vNow.vaults.find((v: any) => v.scope === "personal");
    assert.ok(personalRow, "expected personal vault");
    const vaultId = personalRow.id as string;
    assert.ok(st.vaults.has(vaultId));

    st.vaults.delete(vaultId);
    const rawHeld = structuredClone(alice.core.inner.data.record("vault", "ws") as any);
    assert.ok(rawHeld?.vaults?.[vaultId]);
    delete rawHeld.confirmed?.[vaultId];
    delete rawHeld.unpublishedGenesis?.[vaultId];
    delete rawHeld.on?.[vaultId];
    alice.core.inner.data.put("vault", "ws", rawHeld);

    // Trigger spread via sync -> P1-4 revalidates pre-upgrade unprovenanced envelope and publishes it!
    await alice.sync();
    assert.ok(st.vaults.has(vaultId), "P1-4: pre-upgrade unprovenanced offline envelope must revalidate and publish");

    // 3. Stale-genesis offline envelope (unpublishedGenesis != current genesis) MUST fail closed and NOT publish
    const keptVault = st.vaults.get(vaultId)!;
    st.vaults.delete(vaultId);
    const rawHeld2 = structuredClone(alice.core.inner.data.record("vault", "ws") as any);
    delete rawHeld2.confirmed?.[vaultId];
    delete rawHeld2.on?.[vaultId];
    rawHeld2.unpublishedGenesis = {
      [vaultId]: { seq: keptVault.seq, sig: keptVault.sig.sig, genesis: "ff".repeat(32) },
    };
    alice.core.inner.data.put("vault", "ws", rawHeld2);

    await alice.sync();
    assert.equal(st.vaults.has(vaultId), false, "stale-genesis unpublished envelope must fail closed and not publish");
  } finally {
    alice.core.close();
  }
});

test("Round 2 P1-1 & P1-2: filterHandedForWrite honors live revocation after pendingChain and handover preserves unconfirmed provenance", async () => {
  const aliceSeed = fill(71);
  const aliceSignerSeed = fill(72);
  const aliceDev = "a7".repeat(32);
  let cloudAliceChain = makePersonalChain("u-alice", aliceDev, aliceSeed, edKey(aliceSignerSeed).id, 1000);

  const st = makeFakeStation({
    upgraded: true,
    roles: { "u-alice": "owner" },
    chains: { "u-alice": cloudAliceChain },
  });
  const wsMembers = [{ sub: "u-alice", email: "alice@x.com", name: "Alice", role: "owner" }];
  const alice = await bootMember({
    sub: "u-alice",
    email: "alice@x.com",
    name: "Alice",
    devId: aliceDev,
    personalSeed: aliceSeed,
    signerSeed: aliceSignerSeed,
    chain: cloudAliceChain,
    stations: [{ id: "st", name: "St1", st }],
    wsMembers,
  });
  // Allow personal-lock refresh to read updated cloudAliceChain
  stationReplies(alice.host, (req) => {
    if (req.url.includes("/v1/me/personal-lock")) return { entries: cloudAliceChain };
    return st.replyFor("u-alice")(req);
  });

  try {
    await alice.ask("vault.setup", {});
    await alice.sync();

    const newDevId = "c7".repeat(32);
    const newDevSigner = edKey(fill(73));
    const newDevPersonal = edKey(fill(74));
    const newDevBoxPub = boxPublic(fill(75));
    const newDevCert = sign(
      { v: 1 as const, ws: "ws", device: newDevId, box: newDevBoxPub, at: 1500 },
      TAG.box,
      newDevSigner,
    );

    const liveBase = alice.core.inner.adb.personal().entriesWithPending("u-alice");
    const addHead = {
      seq: liveBase.length - 1,
      hash: entryHash(liveBase[liveBase.length - 1]!),
      genesis: entryHash(liveBase[0]!),
    };
    const chainWithNewDev = [
      ...liveBase,
      lockEntry(
        next(liveBase[0]!.ws, addHead, 1500, "device", {
          key: newDevPersonal.id,
          id: newDevId,
          label: "Alice-New",
          sign_key: newDevSigner.id,
        }),
        edKey(aliceSeed),
      ),
    ];

    const handed = await Effect.runPromise(
      handoverForApproved(alice.core.inner, {
        device: newDevId,
        signKey: newDevSigner.id,
        subs: ["u-alice"],
        workspaces: ["ws"],
        boxCerts: { ws: newDevCert },
        boxPriv: alice.host.secure.get(BOX_KEY)?.value ?? null,
        chains: { "u-alice": chainWithNewDev },
      }),
    );
    const handedVaults = handed.filter((h) => h.vault !== undefined);
    assert.ok(handedVaults.length >= 1, "expected handed personal vault");

    // Round 2 P1-2: if the vault already contains `newDevCert` (early return in handover) AND is unconfirmed with
    // stale or missing `unpublishedGenesis`, handover MUST NOT stamp the current live genesis onto it!
    const vaultId = handedVaults[0]!.vault!.id;
    const rawHeld = structuredClone(alice.core.inner.data.record("vault", "ws") as any);
    delete rawHeld.confirmed?.[vaultId];
    delete rawHeld.on?.[vaultId];
    rawHeld.unpublishedGenesis = {
      [vaultId]: { seq: handedVaults[0]!.vault!.seq, sig: handedVaults[0]!.vault!.sig.sig, genesis: "ee".repeat(32) },
    };
    alice.core.inner.data.put("vault", "ws", rawHeld);

    const handedStaleExisting = await Effect.runPromise(
      handoverForApproved(alice.core.inner, {
        device: newDevId,
        signKey: newDevSigner.id,
        subs: ["u-alice"],
        workspaces: ["ws"],
        boxCerts: { ws: newDevCert },
        boxPriv: alice.host.secure.get(BOX_KEY)?.value ?? null,
        chains: { "u-alice": chainWithNewDev },
      }),
    );
    const staleEntry = handedStaleExisting.find((h) => h.vault?.id === vaultId);
    assert.ok(staleEntry, "early-return entry should be present before filter");
    assert.equal(staleEntry.genesis, "ee".repeat(32), "P1-2: must preserve stale unpublishedGenesis, never overwrite with current genesis");
    const filteredStale = filterHandedForWrite(alice.core.inner, handedStaleExisting, { "u-alice": chainWithNewDev });
    assert.equal(filteredStale.some((h) => h.vault?.id === vaultId), false, "P1-2: stale-genesis early-return vault must be stripped");

    // Also test missing provenance (no confirmed, no unpublishedGenesis) -> genesis must be omitted & stripped
    const rawHeldMissing = structuredClone(alice.core.inner.data.record("vault", "ws") as any);
    delete rawHeldMissing.confirmed?.[vaultId];
    delete rawHeldMissing.on?.[vaultId];
    delete rawHeldMissing.unpublishedGenesis?.[vaultId];
    alice.core.inner.data.put("vault", "ws", rawHeldMissing);

    const handedUnprov = await Effect.runPromise(
      handoverForApproved(alice.core.inner, {
        device: newDevId,
        signKey: newDevSigner.id,
        subs: ["u-alice"],
        workspaces: ["ws"],
        boxCerts: { ws: newDevCert },
        boxPriv: alice.host.secure.get(BOX_KEY)?.value ?? null,
        chains: { "u-alice": chainWithNewDev },
      }),
    );
    const unprovEntry = handedUnprov.find((h) => h.vault?.id === vaultId);
    assert.ok(unprovEntry);
    assert.equal(unprovEntry.genesis, undefined, "P1-2: unprovenanced unconfirmed existing vault must NOT get current genesis stamped");
    const filteredUnprov = filterHandedForWrite(alice.core.inner, handedUnprov, { "u-alice": chainWithNewDev });
    assert.equal(filteredUnprov.some((h) => h.vault?.id === vaultId), false, "P1-2: unprovenanced unconfirmed vault must be stripped");

    // Round 2 P1-1: live personal chain advances past `chainWithNewDev` to REVOKE `newDevId`.
    // `filterHandedForWrite` MUST evaluate against the live chain (NOT the stale saved `pendingChain`) and strip the vault!
    const revHead = {
      seq: chainWithNewDev.length - 1,
      hash: entryHash(chainWithNewDev[chainWithNewDev.length - 1]!),
      genesis: entryHash(chainWithNewDev[0]!),
    };
    const chainRevokedNewDev = [
      ...chainWithNewDev,
      lockEntry(next(liveBase[0]!.ws, revHead, 1600, "device.remove", { key: newDevPersonal.id }), edKey(aliceSeed)),
    ];
    cloudAliceChain = chainRevokedNewDev;
    st.state.chains["u-alice"] = chainRevokedNewDev;
    await alice.core.inner.runner.run(Effect.ignore(alice.core.inner.adb.personal().refresh("u-alice")));
    await alice.host.time.pass(100);
    assert.equal(
      alice.core.inner.adb.personal().entriesWithPending("u-alice").length,
      chainRevokedNewDev.length,
      "live personal lock should advance to include revocation",
    );

    const revokedOut = filterHandedForWrite(alice.core.inner, handed, { "u-alice": chainWithNewDev });
    assert.equal(
      revokedOut.filter((h) => h.vault !== undefined).length,
      0,
      "P1-1: once live chain advances and revokes newDev, saved pendingChain must NOT override live removal",
    );
    assert.ok(revokedOut.every((h) => h.cert !== undefined), "cert should remain when vault is stripped");
  } finally {
    alice.core.close();
  }
});

test("Round 2 P1-3, P1-4, P1-5 & P2-7: live PUT/spread/askLatest guards, immediate boxes apply under slow asks, sticky incomplete conflict, and VaultsView shape", async () => {
  const aliceSeed = fill(81);
  const aliceSignerSeed = fill(82);
  const aliceDev = "a8".repeat(32);
  const aliceChain = makePersonalChain("u-alice", aliceDev, aliceSeed, edKey(aliceSignerSeed).id, 1000);

  const bobSeedA = fill(83);
  const bobSignerSeedA = fill(84);
  const bobDevA = "b8".repeat(32);
  const bobChainA = makePersonalChain("u-bob", bobDevA, bobSeedA, edKey(bobSignerSeedA).id, 1000);
  const bobChainB = makePersonalChain("u-bob", "b9".repeat(32), bobSeedA, edKey(fill(86)).id, 1005);
  const bobChainBSup = makePersonalChain("u-bob", bobDevA, bobSeedA, edKey(bobSignerSeedA).id, 2000, [
    entryHash(bobChainA[0]!),
    entryHash(bobChainB[0]!),
  ]);

  const st = makeFakeStation({
    upgraded: true,
    roles: { "u-alice": "owner", "u-bob": "member" },
    chains: { "u-alice": aliceChain, "u-bob": bobChainA },
  });
  const wsMembers = [
    { sub: "u-alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "u-bob", email: "bob@x.com", name: "Bob", role: "member" },
  ];
  const bob = await bootMember({
    sub: "u-bob",
    email: "bob@x.com",
    name: "Bob",
    devId: bobDevA,
    personalSeed: bobSeedA,
    signerSeed: bobSignerSeedA,
    chain: bobChainA,
    stations: [{ id: "st", name: "St1", st }],
    wsMembers,
  });
  const alice = await bootMember({
    sub: "u-alice",
    email: "alice@x.com",
    name: "Alice",
    devId: aliceDev,
    personalSeed: aliceSeed,
    signerSeed: aliceSignerSeed,
    chain: aliceChain,
    stations: [{ id: "st", name: "St1", st }],
    wsMembers,
  });

  try {
    await bob.ask("vault.setup", {});
    await alice.ask("vault.setup", {});
    await alice.sync();

    // --- Round 2 P1-4 & P2-7: GET /vault/boxes applies immediately even while GET /vault/asks hangs,
    //     and VaultsView conforms to shape with `memberConflicts` preserved ---
    let releaseAsks: (() => void) | null = null;
    const asksGate = new Promise<void>((resolve) => {
      releaseAsks = resolve;
    });
    st.state.conflicts["u-bob"] = [bobChainA, bobChainB];
    stationLater(alice.host, (req) => {
      if (req.url.includes("/vault/asks")) {
        return asksGate.then(() => ({ status: 200, headers: [["content-type", "application/json"]], body: utf8(JSON.stringify({ asks: [] })) }));
      }
      return undefined;
    });

    // Trigger station read without waiting for /vault/asks to resolve
    for (const a of alice.core.inner.stations.also) {
      alice.core.inner.runner.fork(Effect.ignore(a.read("ws/st")));
    }
    await alice.host.time.pass(100);

    const viewMidSync = vaultsView(alice.core.inner, "ws") as any;
    assert.equal(viewMidSync.memberConflicts?.length, 1, "P1-4: member conflict from GET /vault/boxes must apply before slow GET /vault/asks resolves");
    assert.equal(viewMidSync.memberConflicts[0].sub, "u-bob");

    // P2-7: shape conformance preserves memberConflicts
    const conformed = conform("VaultsView", viewMidSync);
    assert.ok("ok" in conformed, `VaultsView must conform to shape: ${JSON.stringify(conformed)}`);
    assert.equal((conformed.ok as any).memberConflicts?.length, 1, "P2-7: VaultsView shape must preserve memberConflicts");
    assert.equal((conformed.ok as any).memberConflicts[0].sub, "u-bob");

    // Creating a workspace vault with Bob must already be blocked before /vault/asks returns
    const createBlocked = await alice.askErr("vault.create", { name: "Blocked-MidSync", scope: "workspace", members: ["u-alice", "u-bob"] });
    assert.equal(createBlocked.code, "vault_member_conflict", "P1-4: vault.create must already fail closed while /vault/asks is still pending");

    // Release slow /vault/asks and clear stationLater
    releaseAsks!();
    await alice.host.time.pass(200);
    stationLater(alice.host, () => undefined);

    // Clear conflict temporarily via signed supersedes so Alice can create a shared workspace vault with Bob
    delete st.state.conflicts["u-bob"];
    st.state.chains["u-bob"] = bobChainBSup;
    await alice.sync();
    const shared = await alice.ask("vault.create", { name: "Team", scope: "workspace", members: ["u-alice", "u-bob"] });
    assert.ok(st.vaults.has(shared.id));

    // Now put Bob back into conflict so askLatest & spread guards are tested on `shared`
    const bobChainC0 = makePersonalChain("u-bob", "ba".repeat(32), bobSeedA, edKey(fill(88)).id, 2100);
    st.state.conflicts["u-bob"] = [bobChainBSup, bobChainC0];
    await alice.sync();

    // --- Round 2 P1-3: askLatest & spread never send conflicted shared vault ---
    const latestHeldIds: string[] = [];
    const copyPutIds: string[] = [];
    let failFirstPutVault = false;
    let putVaultCount = 0;
    const baseReply = st.replyFor("u-alice");
    stationReplies(alice.host, (req) => {
      if (req.url.includes("/v1/me/personal-lock")) return { entries: aliceChain };
      if (req.method === "POST" && req.url.includes("/vault/vaults/latest")) {
        const body = JSON.parse(new TextDecoder().decode(req.body!));
        for (const v of body.held ?? []) latestHeldIds.push(v.id);
      }
      if (req.method === "PUT" && req.url.includes("/vault/vaults?copy=1")) {
        const body = JSON.parse(new TextDecoder().decode(req.body!));
        copyPutIds.push(body.id);
      }
      if (req.method === "PUT" && req.url.endsWith("/vault/vaults")) {
        putVaultCount++;
        if (failFirstPutVault && putVaultCount === 1) {
          // Inject Bob conflict on station + locally before the retry attempt runs
          st.state.conflicts["u-bob"] = [bobChainBSup, bobChainC0];
          const hNow = structuredClone(alice.core.inner.data.record("vault", "ws") as any);
          hNow.memberConflicts = { "u-bob": { roots: [entryHash(bobChainBSup[0]!), entryHash(bobChainC0[0]!)], stations: ["st"] } };
          hNow.memberConflictsByStation = { "u-bob": { st: true } };
          alice.core.inner.data.put("vault", "ws", hNow);
          return status(503, { error: "transient" });
        }
      }
      return baseReply(req);
    });

    // Remove shared vault from station so spread/askLatest would otherwise push it
    st.vaults.delete(shared.id);
    await alice.sync();
    assert.equal(latestHeldIds.includes(shared.id), false, "P1-3: askLatest must not include conflicted shared vault");
    assert.equal(copyPutIds.includes(shared.id), false, "P1-3: spread must not PUT conflicted shared vault");
    assert.equal(st.vaults.has(shared.id), false, "P1-3: conflicted shared vault must not land on station");

    // Clear Bob conflict via signed supersedes (superseding C0 too), then verify #putVault retry guard aborts on mid-flight conflict!
    const bobChainClean = makePersonalChain("u-bob", bobDevA, bobSeedA, edKey(bobSignerSeedA).id, 2500, [
      entryHash(bobChainBSup[0]!),
      entryHash(bobChainC0[0]!),
    ]);
    delete st.state.conflicts["u-bob"];
    st.state.chains["u-bob"] = bobChainClean;
    const viewClean = await alice.sync();
    assert.equal(viewClean.memberConflicts?.length ?? 0, 0);

    // Update shared vault (`vault.setLasts` -> triggers PUT /vault/vaults), intercepting the first PUT with 503 + mid-flight conflict
    failFirstPutVault = true;
    putVaultCount = 0;
    const retryErr = await alice.askErr("vault.setLasts", { vault: shared.id, lasts: "hour" });
    assert.equal(putVaultCount, 1, "P1-3: #putVault must NOT retry PUT /vault/vaults after member enters conflict mid-flight");
    assert.equal(retryErr.code, "vault_member_conflict", "P1-3: aborted mid-flight write must fail closed with vault_member_conflict");
    failFirstPutVault = false;

    // --- Round 2 P1-5: incomplete conflict cannot be cleared by omission or replaying unchanged chain ---
    // First resolve cleanly on bobChainClean so Alice pins bobChainClean
    delete st.state.conflicts["u-bob"];
    st.state.incomplete = [];
    st.state.chains["u-bob"] = bobChainClean;
    const vPinned = await alice.sync();
    assert.equal(vPinned.memberConflicts?.length ?? 0, 0);

    // Station reports incomplete for Bob (hiding unknown rival)
    st.state.incomplete = ["u-bob"];
    const vInc = await alice.sync();
    assert.equal(vInc.memberConflicts?.length, 1, "P1-5: incomplete must flag conflict");

    // Compromised station omits Bob completely (no chains['u-bob'], no incomplete) -> MUST stay conflicted!
    st.state.incomplete = [];
    delete st.state.chains["u-bob"];
    const vOmit = await alice.sync();
    assert.equal(vOmit.memberConflicts?.length, 1, "P1-5: omitting member after incomplete must NOT clear conflict");

    // Compromised station replays unchanged bobChainClean without new signed resolution -> MUST stay conflicted!
    st.state.chains["u-bob"] = bobChainClean;
    const vReplay = await alice.sync();
    assert.equal(vReplay.memberConflicts?.length, 1, "P1-5: replaying unchanged chain after incomplete must NOT clear conflict");

    // Round 3 P1-1: rotating strictly between already-known roots (bobChainClean -> bobChainC superseding only
    // bobChainClean) must NOT clear sticky incomplete while an unknown external rival may remain!
    const bobChainC = makePersonalChain("u-bob", bobDevA, bobSeedA, edKey(bobSignerSeedA).id, 3000, [entryHash(bobChainClean[0]!)]);
    st.state.chains["u-bob"] = bobChainC;
    const vKnownRotation = await alice.sync();
    assert.equal(vKnownRotation.memberConflicts?.length, 1, "P1-1: rotation between known roots must NOT clear sticky incomplete");

    // Round 4 P1-1: a placeholder hash with NO folded rival witness chain MUST stay conflicted (zero missing-witness bypass).
    const unknownRivalRoot = "aa".repeat(32);
    const bobChainPlaceholder = makePersonalChain("u-bob", bobDevA, bobSeedA, edKey(bobSignerSeedA).id, 3100, [
      entryHash(bobChainClean[0]!),
      entryHash(bobChainC[0]!),
      unknownRivalRoot,
    ]);
    st.state.chains["u-bob"] = bobChainPlaceholder;
    const vPlaceholder = await alice.sync();
    assert.equal(vPlaceholder.memberConflicts?.length, 1, "R4 P1-1: placeholder target without folded rival witness must stay conflicted");

    // Providing an ACTUAL folded valid rival chain alongside a verified supersedes edge clears sticky incomplete cleanly.
    const bobRivalSeed = fill(201);
    const bobRivalPk = edKey(bobRivalSeed);
    const bobRivalSigner = edKey(fill(202));
    const bobRivalDev = "be".repeat(32);
    const bobRivalChain = makePersonalChain("u-bob", bobRivalDev, bobRivalSeed, bobRivalSigner.id, 2900);
    const bobChainResolveGen = makePersonalChain("u-bob", bobDevA, bobSeedA, edKey(bobSignerSeedA).id, 3200, [
      entryHash(bobChainClean[0]!),
      entryHash(bobChainC[0]!),
      entryHash(bobChainPlaceholder[0]!),
    ]);
    const bobAddRival = lockEntry(
      next("person:u-bob", headOf(bobChainResolveGen), 3204, "device", {
        key: bobRivalPk.id,
        id: bobRivalDev,
        label: "bob-rival-added",
        sign_key: bobRivalSigner.id,
      }),
      edKey(bobSeedA),
    );
    const bobChainResolveReal: Entry[] = [
      ...bobChainResolveGen,
      bobAddRival,
      lockEntry(
        next("person:u-bob", headOf([...bobChainResolveGen, bobAddRival]), 3205, "device", {
          key: bobRivalPk.id,
          id: bobRivalDev,
          label: "bob-rival-added",
          sign_key: bobRivalSigner.id,
          supersedes: [entryHash(bobRivalChain[0]!)],
        }),
        bobRivalPk,
      ),
    ];
    st.state.chains["u-bob"] = bobChainResolveReal;
    st.state.superseded["u-bob"] = [bobRivalChain, bobChainClean, bobChainC, bobChainPlaceholder];
    const vResolved = await alice.sync();
    assert.equal(vResolved.memberConflicts?.length ?? 0, 0, "R4 P1-1: actual folded rival witness + verified supersedes must clear sticky incomplete");
  } finally {
    alice.core.close();
    bob.core.close();
  }
});

test("Round 4 P1-1 & P1-2: zero missing-witness bypass, opaque conflict forms, multi-hop rotation guard, and rival discovered during warning", async () => {
  const aliceSeed = fill(111);
  const aliceSignerSeed = fill(112);
  const aliceChain = makePersonalChain("u-alice", "a7".repeat(32), aliceSeed, edKey(aliceSignerSeed).id, 1000);

  const wsTag = recoveryWsTag("u-bob", "ws");
  const bobRecSeed = fill(113);
  const bobRecPub = edKey(bobRecSeed).id;
  const wrongRecSeed = fill(114);
  const wrongRecPub = edKey(wrongRecSeed).id;

  const bobSeed1 = fill(115);
  const bobPk1 = edKey(bobSeed1);
  const bobSigner1 = edKey(fill(116));
  const bobGen1 = makePersonalChain("u-bob", "b7".repeat(32), bobSeed1, bobSigner1.id, 1000)[0]!;
  const root1 = entryHash(bobGen1);
  const bobChain1: Entry[] = [
    bobGen1,
    lockEntry(
      next("person:u-bob", headOf([bobGen1]), 1005, "device", {
        key: bobPk1.id,
        id: "b7".repeat(32),
        label: "u-bob-dev",
        sign_key: bobSigner1.id,
        recovery_pub: { t: wsTag, pub: bobRecPub, sig: signPersonRecoveryPub(bobRecSeed, "u-bob", wsTag, root1) },
      }),
      bobPk1,
    ),
  ];

  // Genuine independent rival chain B sharing Bob's 24-word recovery key (`bobRecPub`).
  const bobRivalSeed = fill(121);
  const bobRivalPk = edKey(bobRivalSeed);
  const bobRivalSigner = edKey(fill(122));
  const bobRivalGen = makePersonalChain("u-bob", "bd".repeat(32), bobRivalSeed, bobRivalSigner.id, 1100)[0]!;
  const rivalRoot = entryHash(bobRivalGen);
  const bobRivalChain: Entry[] = [
    bobRivalGen,
    lockEntry(
      next("person:u-bob", headOf([bobRivalGen]), 1105, "device", {
        key: bobRivalPk.id,
        id: "bd".repeat(32),
        label: "u-bob-rival",
        sign_key: bobRivalSigner.id,
        recovery_pub: { t: wsTag, pub: bobRecPub, sig: signPersonRecoveryPub(bobRecSeed, "u-bob", wsTag, rivalRoot) },
      }),
      bobRivalPk,
    ),
  ];

  const wsMembers = [
    { sub: "u-alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "u-bob", email: "bob@x.com", name: "Bob", role: "member" },
  ];

  // Subcase A (R4 P1-1): fresh client receives `incomplete: ["u-bob"]`.
  // Placeholder root without a real folded rival witness MUST NOT clear; actual folded rival witness + verified supersedes DOES.
  const stFresh = makeFakeStation({
    upgraded: true,
    roles: { "u-alice": "owner", "u-bob": "member" },
    chains: { "u-alice": aliceChain },
    incomplete: ["u-bob"],
  });
  const aliceFresh = await bootMember({
    sub: "u-alice",
    email: "alice@x.com",
    name: "Alice",
    devId: "a7".repeat(32),
    personalSeed: aliceSeed,
    signerSeed: aliceSignerSeed,
    chain: aliceChain,
    stations: [{ id: "st", name: "Upgraded-Fresh", st: stFresh }],
    wsMembers,
  });
  try {
    const v1 = await aliceFresh.sync();
    assert.equal(v1.memberConflicts?.length, 1, "P1-1 fresh: initial incomplete must flag conflict");

    // Plain chain without resolution -> stays conflicted.
    stFresh.state.incomplete = [];
    stFresh.state.chains["u-bob"] = bobChain1;
    const v2 = await aliceFresh.sync();
    assert.equal(v2.memberConflicts?.length, 1, "P1-1 fresh: plain chain must NOT clear sticky incomplete");

    // Multi-hop rotation: superseding only observed root1 (no witness) -> stays conflicted, AND must NOT widen baseline.
    const bobChainKnownOnly = makePersonalChain("u-bob", "b7".repeat(32), bobSeed1, bobSigner1.id, 1400, [entryHash(bobChain1[0]!)]);
    stFresh.state.chains["u-bob"] = bobChainKnownOnly;
    const v2b = await aliceFresh.sync();
    assert.equal(v2b.memberConflicts?.length, 1, "P1-1 fresh: superseding only observed root1 must stay conflicted");

    // Placeholder hash with NO folded rival witness -> MUST stay conflicted (zero missing-witness bypass!).
    const fakeHiddenRoot = "bb".repeat(32);
    const bobChainFake = makePersonalChain("u-bob", "b7".repeat(32), bobSeed1, bobSigner1.id, 1450, [
      entryHash(bobChain1[0]!),
      entryHash(bobChainKnownOnly[0]!),
      fakeHiddenRoot,
    ]);
    stFresh.state.chains["u-bob"] = bobChainFake;
    const v2c = await aliceFresh.sync();
    assert.equal(v2c.memberConflicts?.length, 1, "R4 P1-1: placeholder hash without folded rival witness MUST stay conflicted");

    // Genuine rival chain witnessed + superseded by winner clears sticky incomplete!
    const bobChainFreshGen = makePersonalChain("u-bob", "b7".repeat(32), bobSeed1, bobSigner1.id, 1500, [
      entryHash(bobChain1[0]!),
      entryHash(bobChainKnownOnly[0]!),
      entryHash(bobChainFake[0]!),
    ]);
    const bobFreshAddRival = lockEntry(
      next("person:u-bob", headOf(bobChainFreshGen), 1504, "device", {
        key: bobRivalPk.id,
        id: "bd".repeat(32),
        label: "bob-rival-fresh",
        sign_key: bobRivalSigner.id,
      }),
      bobPk1,
    );
    const bobChainFreshResolved: Entry[] = [
      ...bobChainFreshGen,
      bobFreshAddRival,
      lockEntry(
        next("person:u-bob", headOf([...bobChainFreshGen, bobFreshAddRival]), 1505, "device", {
          key: bobRivalPk.id,
          id: "bd".repeat(32),
          label: "bob-rival-fresh",
          sign_key: bobRivalSigner.id,
          supersedes: [rivalRoot],
        }),
        bobRivalPk,
      ),
    ];
    stFresh.state.chains["u-bob"] = bobChainFreshResolved;
    stFresh.state.superseded["u-bob"] = [bobRivalChain, bobChain1, bobChainKnownOnly, bobChainFake];
    const v3 = await aliceFresh.sync();
    assert.equal(v3.memberConflicts?.length ?? 0, 0, "R4 P1-1: folded rival witness + verified supersedes clears sticky incomplete");
  } finally {
    aliceFresh.core.close();
  }

  // Subcase B (R4 P1-1 + P1-2): pinned client receives `incomplete`, then:
  // 1) A multi-hop rotation chain `bobChainHop2 -> bobChainHop1 -> bobChain1` WITHOUT a folded rival witness MUST NOT
  //    masquerade as an external rival (same-key lineage + no new witness).
  // 2) An actual folded rival chain (`bobRivalChain`) + 6C-2 `recovery_succeeds` targeting BOTH `root1` and `rivalRoot`
  //    clears sticky incomplete cleanly.
  const stRec = makeFakeStation({
    upgraded: true,
    roles: { "u-alice": "owner", "u-bob": "member" },
    chains: { "u-alice": aliceChain, "u-bob": bobChain1 },
  });
  const aliceRec = await bootMember({
    sub: "u-alice",
    email: "alice@x.com",
    name: "Alice",
    devId: "a7".repeat(32),
    personalSeed: aliceSeed,
    signerSeed: aliceSignerSeed,
    chain: aliceChain,
    stations: [{ id: "st", name: "Upgraded-Rec", st: stRec }],
    wsMembers,
  });
  try {
    const vPinned = await aliceRec.sync();
    assert.equal(vPinned.memberConflicts?.length ?? 0, 0);

    stRec.state.incomplete = ["u-bob"];
    const vInc = await aliceRec.sync();
    assert.equal(vInc.memberConflicts?.length, 1);

    // Multi-hop rotation while opaque (`root1 -> hop1 -> hop2`) MUST stay conflicted even if hop1 is included in `superseded`!
    // Run on a dedicated client so `aliceRec` tests pure 6C-2 `recovery_succeeds` without unrelated hop roots in `known`.
    const stHop = makeFakeStation({
      upgraded: true,
      roles: { "u-alice": "owner", "u-bob": "member" },
      chains: { "u-alice": aliceChain, "u-bob": bobChain1 },
    });
    const aliceHop = await bootMember({
      sub: "u-alice",
      email: "alice@x.com",
      name: "Alice",
      devId: "a7".repeat(32),
      personalSeed: aliceSeed,
      signerSeed: aliceSignerSeed,
      chain: aliceChain,
      stations: [{ id: "st", name: "Upgraded-Hop", st: stHop }],
      wsMembers,
    });
    try {
      await aliceHop.sync();
      stHop.state.incomplete = ["u-bob"];
      assert.equal((await aliceHop.sync()).memberConflicts?.length, 1);
      stHop.state.incomplete = [];
      const bobHop1 = makePersonalChain("u-bob", "b7".repeat(32), bobSeed1, bobSigner1.id, 1600, [root1]);
      const bobHop2 = makePersonalChain("u-bob", "b7".repeat(32), bobSeed1, bobSigner1.id, 1700, [entryHash(bobHop1[0]!), root1]);
      stHop.state.chains["u-bob"] = bobHop2;
      stHop.state.superseded["u-bob"] = [bobHop1, bobChain1];
      const vHop = await aliceHop.sync();
      assert.equal(vHop.memberConflicts?.length, 1, "R4 P1-2: multi-hop rotation chain superseding pinned root must NOT masquerade as a rival witness");
    } finally {
      aliceHop.core.close();
    }

    // Genuine 6C-2 recovery targeting only `root1` (without rival witness) stays conflicted.
    stRec.state.incomplete = [];
    const bobSeed2 = fill(119);
    const bobPk2 = edKey(bobSeed2);
    const bobSigner2 = edKey(fill(120));
    const bobGen2 = makePersonalChain("u-bob", "b9".repeat(32), bobSeed2, bobSigner2.id, 2500)[0]!;
    const root2 = entryHash(bobGen2);
    const bobChainRecKnownOnly: Entry[] = [
      bobGen2,
      lockEntry(
        next("person:u-bob", headOf([bobGen2]), 2505, "device", {
          key: bobPk2.id,
          id: "b9".repeat(32),
          label: "u-bob-rec2",
          sign_key: bobSigner2.id,
          recovery_pub: { t: wsTag, pub: bobRecPub, sig: signPersonRecoveryPub(bobRecSeed, "u-bob", wsTag, root2) },
          recovery_succeeds: {
            t: wsTag,
            roots: [{ root: root1, sig: signPersonSucceed(bobRecSeed, "u-bob", wsTag, root1, root2) }],
          },
        }),
        bobPk2,
      ),
    ];
    stRec.state.chains["u-bob"] = bobChainRecKnownOnly;
    stRec.state.superseded["u-bob"] = [bobChain1];
    const vRecKnownOnly = await aliceRec.sync();
    assert.equal(vRecKnownOnly.memberConflicts?.length, 1, "R4 P1-1: recovery_succeeds targeting only pinned root must stay conflicted");

    // Placeholder rival root WITHOUT an actual folded rival chain stays conflicted.
    const placeholderRival = "cc".repeat(32);
    const bobChainRecPlaceholder: Entry[] = [
      ...bobChainRecKnownOnly,
      lockEntry(
        next("person:u-bob", headOf(bobChainRecKnownOnly), 2508, "device", {
          key: bobPk2.id,
          id: "b9".repeat(32),
          label: "u-bob-rec2",
          sign_key: bobSigner2.id,
          recovery_succeeds: {
            t: wsTag,
            roots: [
              { root: root1, sig: signPersonSucceed(bobRecSeed, "u-bob", wsTag, root1, root2) },
              { root: placeholderRival, sig: signPersonSucceed(bobRecSeed, "u-bob", wsTag, placeholderRival, root2) },
            ],
          },
        }),
        bobPk2,
      ),
    ];
    stRec.state.chains["u-bob"] = bobChainRecPlaceholder;
    const vRecPlaceholder = await aliceRec.sync();
    assert.equal(vRecPlaceholder.memberConflicts?.length, 1, "R4 P1-1: recovery_succeeds targeting unwitnessed placeholder root must stay conflicted");

    // Actual folded rival chain (`bobRivalChain`) + 6C-2 `recovery_succeeds` targeting BOTH `root1` and `rivalRoot` clears!
    const bobChainRecFull: Entry[] = [
      ...bobChainRecPlaceholder,
      lockEntry(
        next("person:u-bob", headOf(bobChainRecPlaceholder), 2510, "device", {
          key: bobPk2.id,
          id: "b9".repeat(32),
          label: "u-bob-rec2",
          sign_key: bobSigner2.id,
          recovery_succeeds: {
            t: wsTag,
            roots: [
              { root: root1, sig: signPersonSucceed(bobRecSeed, "u-bob", wsTag, root1, root2) },
              { root: rivalRoot, sig: signPersonSucceed(bobRecSeed, "u-bob", wsTag, rivalRoot, root2) },
            ],
          },
        }),
        bobPk2,
      ),
    ];
    stRec.state.chains["u-bob"] = bobChainRecFull;
    stRec.state.superseded["u-bob"] = [bobChain1, bobRivalChain];
    const vRecResolved = await aliceRec.sync();
    assert.equal(vRecResolved.memberConflicts?.length ?? 0, 0, "R4 P1-1/P1-2: actual folded rival witness + fold-verified recovery_succeeds clears sticky incomplete");
    const heldAfter = aliceRec.core.inner.data.record("vault", "ws") as any;
    assert.equal(entryHash(heldAfter.memberChains["u-bob"][0]), root2, "R4 P1-2: resolved chain selects recovered root2");
  } finally {
    aliceRec.core.close();
  }

  // Subcase C (R4 P1-2 forged + opaque conflict forms):
  // 1) Malformed / member-only / empty `conflicts` entry MUST be treated as sticky opaque conflict (not dropped on silence).
  // 2) Forged `recovery_succeeds` under a wrong recovery key MUST stay conflicted even with real rival witness present.
  // 3) Rival discovered ONLY when station reports explicit `conflicts` (never seen before warning) counts as witness once superseded.
  const stOpaque = makeFakeStation({
    upgraded: true,
    roles: { "u-alice": "owner", "u-bob": "member" },
    chains: { "u-alice": aliceChain, "u-bob": bobChain1 },
  });
  const aliceOpaque = await bootMember({
    sub: "u-alice",
    email: "alice@x.com",
    name: "Alice",
    devId: "a8".repeat(32),
    personalSeed: aliceSeed,
    signerSeed: aliceSignerSeed,
    chain: aliceChain,
    stations: [{ id: "st", name: "Upgraded-Opaque", st: stOpaque }],
    wsMembers,
  });
  try {
    await aliceOpaque.sync();
    // Station reports an opaque `conflicts` object with empty array (member-only / <2 distinct valid roots).
    const baseOpaque = stOpaque.replyFor("u-alice");
    let rawOpaqueMode: "empty-conflict" | "normal" = "empty-conflict";
    stationReplies(aliceOpaque.host, (req) => {
      if (req.url.includes("/v1/me/personal-lock")) return { entries: aliceChain };
      if (rawOpaqueMode === "empty-conflict" && req.method === "GET" && req.url.includes("/vault/boxes")) {
        return {
          boxes: [...stOpaque.boxes.values()],
          chains: { ...stOpaque.state.chains },
          roles: { ...stOpaque.state.roles },
          conflicts: { "u-bob": [] },
          incomplete: [],
        };
      }
      return baseOpaque(req);
    });
    const vOpaque1 = await aliceOpaque.sync();
    assert.equal(vOpaque1.memberConflicts?.length, 1, "R4 P1-2: empty conflicts entry for u-bob must flag opaque conflict");

    // Station goes silent (drops conflicts) -> MUST remain sticky conflicted!
    rawOpaqueMode = "normal";
    const vOpaqueSilent = await aliceOpaque.sync();
    assert.equal(vOpaqueSilent.memberConflicts?.length, 1, "R4 P1-2: dropping opaque conflicts entry must remain sticky conflicted");

    // Forged chain under a DIFFERENT recovery key targeting root1 + real rivalRoot MUST stay conflicted.
    const forgedSeed = fill(117);
    const forgedPk = edKey(forgedSeed);
    const forgedGen = makePersonalChain("u-bob", "b8".repeat(32), forgedSeed, edKey(fill(118)).id, 2000)[0]!;
    const forgedRoot = entryHash(forgedGen);
    const forgedChain: Entry[] = [
      forgedGen,
      lockEntry(
        next("person:u-bob", headOf([forgedGen]), 2005, "device", {
          key: forgedPk.id,
          id: "b8".repeat(32),
          label: "u-bob-forged",
          sign_key: edKey(fill(118)).id,
          recovery_pub: { t: wsTag, pub: wrongRecPub, sig: signPersonRecoveryPub(wrongRecSeed, "u-bob", wsTag, forgedRoot) },
          recovery_succeeds: {
            t: wsTag,
            roots: [
              { root: root1, sig: signPersonSucceed(wrongRecSeed, "u-bob", wsTag, root1, forgedRoot) },
              { root: rivalRoot, sig: signPersonSucceed(wrongRecSeed, "u-bob", wsTag, rivalRoot, forgedRoot) },
            ],
          },
        }),
        forgedPk,
      ),
    ];
    stOpaque.state.chains["u-bob"] = forgedChain;
    stOpaque.state.superseded["u-bob"] = [bobChain1, bobRivalChain];
    const vForged = await aliceOpaque.sync();
    assert.equal(vForged.memberConflicts?.length, 1, "R4 P1-2: recovery_succeeds with mismatched recoveryPub must stay conflicted");
  } finally {
    aliceOpaque.core.close();
  }
});

function checkPersonalVaultOk(
  ws: string,
  chains: Record<string, readonly Entry[]>,
  roles: Record<string, string>,
  prev: Vault | null,
  nextVault: Vault,
): string | null {
  const members = new Map<string, string>(Object.entries(roles));
  const devices = new Map<string, { id: string; sub: string; kind: string; label: string; sign_key: string; own: boolean }>();
  const signKeys = new Map<string, string[]>();
  const extraDevices: { device: { id: string; sub: string; kind: string; label: string; sign_key: string; own: boolean }; signKeys: string[] }[] = [];
  const signed = new Set<string>();
  let head = "";
  for (const [mSub, entries] of Object.entries(chains)) {
    if (!members.has(mSub) || entries.length === 0) continue;
    const folded = rules.person_fold_js(entries, mSub, personCrypto) as any;
    if (!folded || typeof folded !== "object" || "error" in folded) continue;
    signed.add(mSub);
    if (head === "" && typeof folded.head === "string") head = folded.head;
    for (const d of (folded.devices ?? []) as { id: string; label: string; sign_key?: string }[]) {
      const sk = d.sign_key ?? "";
      const prevKeys = (folded.sign_keys?.[d.id] as string[] | undefined) ?? [];
      const devObj = { id: d.id, sub: mSub, kind: "app", label: d.label, sign_key: sk, own: true };
      if (!devices.has(d.id)) {
        devices.set(d.id, devObj);
        if (prevKeys.length > 0) signKeys.set(d.id, prevKeys);
      } else {
        extraDevices.push({ device: devObj, signKeys: prevKeys });
      }
    }
  }
  const lock = {
    ws,
    head,
    disabled: false,
    members,
    devices,
    signKeys,
    ...(extraDevices.length > 0 ? { extraDevices } : {}),
    signed,
  };
  return rules.vault_ok_js(lock, prev, nextVault, false, rulesCrypto);
}

test("Round 4 P1-3: recovery send guard validates against real vault_ok — bumps epoch via #rekey when a member leaves mid-flight", async () => {
  const aliceSeed = fill(131);
  const aliceSignerSeed = fill(132);
  const aliceSigner = edKey(aliceSignerSeed);
  const aliceDev = "a8".repeat(32);
  const aliceChain = makePersonalChain("u-alice", aliceDev, aliceSeed, aliceSigner.id, 1000);

  const bobSeed = fill(133);
  const bobSigner = edKey(fill(134));
  const bobDev = "b8".repeat(32);
  const bobChain = makePersonalChain("u-bob", bobDev, bobSeed, bobSigner.id, 1000);

  const carolSeed = fill(135);
  const carolSigner = edKey(fill(136));
  const carolDev = "c8".repeat(32);
  const carolChain = makePersonalChain("u-carol", carolDev, carolSeed, carolSigner.id, 1000);

  const bobBoxOld = sign({ v: 1 as const, ws: "ws", device: bobDev, box: boxPublic(fill(141)), at: 1000 }, TAG.box, bobSigner);
  const bobBoxMid = sign({ v: 1 as const, ws: "ws", device: bobDev, box: boxPublic(fill(142)), at: 2000 }, TAG.box, bobSigner);
  const bobBoxLatest = sign({ v: 1 as const, ws: "ws", device: bobDev, box: boxPublic(fill(143)), at: 3000 }, TAG.box, bobSigner);
  const carolBox = sign({ v: 1 as const, ws: "ws", device: carolDev, box: boxPublic(fill(144)), at: 1000 }, TAG.box, carolSigner);

  const st = makeFakeStation({
    upgraded: true,
    roles: { "u-alice": "owner", "u-bob": "member", "u-carol": "member" },
    chains: { "u-alice": aliceChain, "u-bob": bobChain, "u-carol": carolChain },
  });
  st.boxes.set(`${bobBoxOld.device}\0${bobBoxOld.sig.key}`, bobBoxOld);
  st.boxes.set(`${carolBox.device}\0${carolBox.sig.key}`, carolBox);

  const wsMembers = [
    { sub: "u-alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "u-bob", email: "bob@x.com", name: "Bob", role: "member" },
    { sub: "u-carol", email: "carol@x.com", name: "Carol", role: "member" },
  ];

  const alice = await bootMember({
    sub: "u-alice",
    email: "alice@x.com",
    name: "Alice",
    devId: aliceDev,
    personalSeed: aliceSeed,
    signerSeed: aliceSignerSeed,
    chain: aliceChain,
    stations: [{ id: "st", name: "S1", st }],
    wsMembers,
  });
  try {
    // Seed a personal vault on the station (not wrapped to Alice's current device, so Alice cannot open it from
    // memory or device box during `alice.sync()`). Its `keys` hold Bob's stale `bobBoxOld` + Carol's `carolBox`;
    // `vault.recover` opens it via the 24-word recovery wrap and enters the ordinary recovery-update `#putVault` path.
    const vaultId = "v_01M4871Y94D6DTY4MVJVG7D9K5";
    const entropy = fill(145);
    const words = toWords(entropy);
    const { pub: recPub, priv: recPriv } = recoveryPair(entropy);
    const vaultKey = fill(146);
    const ctx = keyContext("ws", vaultId, 0);
    const aliceOldBox = sign({ v: 1 as const, ws: "ws", device: aliceDev, box: boxPublic(fill(140)), at: 900 }, TAG.box, aliceSigner);
    const seededVault: Vault = sign(
      {
        v: 1 as const,
        ws: "ws",
        id: vaultId,
        name: "Personal-Recover",
        owner: "u-alice",
        seq: 0,
        epoch: 0,
        members: ["u-alice", "u-bob", "u-carol"],
        keys: [
          { cert: aliceOldBox, wrapped: sealWith(aliceOldBox.box, vaultKey, ctx, fill(144)) },
          { cert: bobBoxOld, wrapped: sealWith(bobBoxOld.box, vaultKey, ctx, fill(147)) },
          { cert: carolBox, wrapped: sealWith(carolBox.box, vaultKey, ctx, fill(148)) },
        ],
        recovery: sealWith(recPub, vaultKey, ctx, fill(149)),
        recoveryPub: recPub,
        recoveryEpoch: 0,
        at: 1100,
      },
      TAG.vault,
      aliceSigner,
    );
    st.vaults.set(vaultId, seededVault);

    // Before recovery: Bob rotates his box (`bobBoxOld -> bobBoxMid`). Carol stays on station initially so `seededVault`
    // is trusted and enters the ordinary recovery-update `#putVault` path; then during the first PUT (503) we BOTH
    // rotate Bob (`bobBoxMid -> bobBoxLatest`) AND remove Carol from the station + held state so `#putVault` catches
    // the stale box & removed member and `recover()` rebuilds cleanly without Carol or stale boxes!
    st.boxes.set(`${bobBoxMid.device}\0${bobBoxMid.sig.key}`, bobBoxMid);
    await alice.sync();

    const baseReply = st.replyFor("u-alice");
    const putVaultPayloads: Vault[] = [];
    const vaultOkErrors: (string | null)[] = [];
    let rotatedMidFlight = false;
    stationReplies(alice.host, (req) => {
      if (req.url.includes("/v1/me/personal-lock")) return { entries: aliceChain };
      if (req.method === "PUT" && req.url.endsWith("/vault/vaults")) {
        const body = JSON.parse(new TextDecoder().decode(req.body!)) as Vault;
        putVaultPayloads.push(body);
        if (!rotatedMidFlight && body.id === vaultId) {
          const prev = st.vaults.get(body.id) ?? null;
          vaultOkErrors.push(checkPersonalVaultOk("ws", st.state.chains, st.state.roles, prev, body));
          rotatedMidFlight = true;
          st.boxes.set(`${bobBoxLatest.device}\0${bobBoxLatest.sig.key}`, bobBoxLatest);
          delete st.state.roles["u-carol"];
          delete st.state.chains["u-carol"];
          st.boxes.delete(`${carolBox.device}\0${carolBox.sig.key}`);
          alice.core.inner.data.put("vault", "ws", (() => {
            const cur = alice.core.inner.data.record("vault", "ws") as any;
            const nextBoxes = { ...(cur.boxes ?? {}), [bobDev]: bobBoxLatest };
            delete nextBoxes[carolDev];
            const nextRoles = { ...(cur.memberRoles ?? {}) };
            delete nextRoles["u-carol"];
            const nextChains = { ...(cur.memberChains ?? {}) };
            delete nextChains["u-carol"];
            return { ...cur, boxes: nextBoxes, memberRoles: nextRoles, memberChains: nextChains };
          })());
          const wsShared = alice.core.inner.data.shared({ topic: "workspace", workspace: "ws" }) as any;
          if (wsShared && Array.isArray(wsShared.members)) {
            alice.core.inner.data.set({ topic: "workspace", workspace: "ws" }, {
              ...wsShared,
              members: wsShared.members.filter((m: any) => m?.sub !== "u-carol"),
            });
          }
          return status(503, { error: "transient" });
        }
        const prev = st.vaults.get(body.id) ?? null;
        const why = checkPersonalVaultOk("ws", st.state.chains, st.state.roles, prev, body);
        vaultOkErrors.push(why);
        if (why !== null) return status(400, { error: why });
      }
      return baseReply(req);
    });

    const res = await alice.ask("vault.recover", { words });
    assert.equal(res.recovered, 1, "P1-3: recovery must succeed after handing off to #rekey when Carol leaves mid-flight");

    assert.equal(putVaultPayloads.length, 2, "P1-3: first PUT fails transiently -> #putVault rejects stale retry -> recover hands off to #rekey");
    assert.deepEqual(vaultOkErrors, [null, null], "R4 P1-3: every PUT must pass real production rules.vault_ok_js");
    assert.equal(
      putVaultPayloads[0]!.keys.some((k) => k.cert.box === bobBoxMid.box),
      true,
      "P1-3: first attempt must already have replaced stale bobBoxOld with bobBoxMid",
    );
    for (const p of putVaultPayloads) {
      assert.equal(p.keys.some((k) => k.cert.box === bobBoxOld.box), false, "P1-3: stale bobBoxOld must never be sent");
    }
    const stored = st.vaults.get(vaultId);
    assert.ok(stored, "P1-3: recovered vault must be committed on station");
    assert.equal(stored.epoch, 1, "R4 P1-3: removing Carol must bump vault.epoch from 0 -> 1 via #rekey (same-epoch drop rejected by vault_ok)");
    assert.equal(stored.recoveryEpoch, 1, "R4 P1-3: #rekey must re-wrap recovery at epoch=1");
    assert.ok(stored.recovery, "R4 P1-3: recovery wrap must remain present after #rekey");
    assert.ok(openSeal(recPriv, stored.recovery!, keyContext("ws", vaultId, 1)), "R4 P1-3: recovery wrap must open under new epoch=1 context");
    assert.equal(stored.keys.some((k) => k.cert.box === bobBoxLatest.box), true, "P1-3: committed vault must wrap to rotated bobBoxLatest");
    assert.equal(stored.keys.some((k) => k.cert.box === bobBoxMid.box), false, "P1-3: stale bobBoxMid must not be committed");
    assert.equal(stored.keys.some((k) => k.cert.device === carolDev), false, "P1-3: removed Carol cert must not be committed");
    assert.equal(stored.members.includes("u-carol"), false, "P1-3: removed Carol must be pruned from members");
  } finally {
    alice.core.close();
  }
});

test("Round 3 P1-4: legacy pickLegacyMemberChain honors recorded former sign_keys and readJoins passes refreshedBoxes", async () => {
  const aliceSeed = fill(151);
  const aliceSignerSeed = fill(152);
  const aliceChain = makePersonalChain("u-alice", "a9".repeat(32), aliceSeed, edKey(aliceSignerSeed).id, 1000);

  // Bob's chain A rotates sign_key from bobSignerOld -> bobSignerNew, leaving bobSignerOld in lock.signKeys!
  const bobSeedA = fill(153);
  const bobPkA = edKey(bobSeedA);
  const bobSignerOld = edKey(fill(154));
  const bobSignerNew = edKey(fill(155));
  const bobGenA = makePersonalChain("u-bob", "b9".repeat(32), bobSeedA, bobSignerOld.id, 1000)[0]!;
  const bobChainA: Entry[] = [
    bobGenA,
    lockEntry(
      next("person:u-bob", headOf([bobGenA]), 1010, "device", {
        key: bobPkA.id,
        id: "b9".repeat(32),
        label: "u-bob-dev",
        sign_key: bobSignerNew.id,
      }),
      bobPkA,
    ),
  ];

  // Unrelated chain B with a newer `at` (2000 > 1010), no matching vault signer.
  const bobSeedB = fill(156);
  const bobSignerB = edKey(fill(157));
  const bobChainB = makePersonalChain("u-bob", "ba".repeat(32), bobSeedB, bobSignerB.id, 2000);

  const stLegacy = makeFakeStation({
    upgraded: false,
    roles: { "u-alice": "owner", "u-bob": "member" },
    chains: { "u-alice": aliceChain, "u-bob": bobChainA },
  });
  // Active vault owned by Bob and signed by Bob's RECORDED FORMER sign_key (`bobSignerOld`).
  const bobOldVault: Vault = sign(
    {
      v: 1 as const,
      ws: "ws",
      id: "v-bob-former-signer",
      seq: 0,
      owner: "u-bob",
      name: "Bob-Shared",
      members: ["u-alice", "u-bob"],
      epoch: 0,
      keys: [],
      at: 1005,
    },
    TAG.vault,
    bobSignerOld,
  );
  stLegacy.vaults.set(bobOldVault.id, bobOldVault);

  const wsMembers = [
    { sub: "u-alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "u-bob", email: "bob@x.com", name: "Bob", role: "member" },
  ];
  const alice = await bootMember({
    sub: "u-alice",
    email: "alice@x.com",
    name: "Alice",
    devId: "a9".repeat(32),
    personalSeed: aliceSeed,
    signerSeed: aliceSignerSeed,
    chain: aliceChain,
    stations: [{ id: "st", name: "Legacy-P1-4", st: stLegacy }],
    wsMembers,
  });
  try {
    await alice.sync();
    // Legacy station switches to newer bobChainB (at=2000 > 1010): pickLegacyMemberChain MUST keep bobChainA because
    // bobOldVault is signed by bobSignerOld, a recorded former sign_key on bobChainA!
    stLegacy.state.chains["u-bob"] = bobChainB;
    const v1 = await alice.sync();
    assert.equal(v1.memberConflicts?.length ?? 0, 0);
    const held1 = alice.core.inner.data.record("vault", "ws") as any;
    assert.equal(
      entryHash(held1.memberChains["u-bob"][0]),
      entryHash(bobChainA[0]!),
      "P1-4: recorded former sign_key on an active vault must break legacy ties in favor of bobChainA",
    );

    // Now test `readJoins` passing `refreshedBoxes`: remove bobOldVault so BoxCert evidence decides, serve bobChainB
    // + newer bobBoxB ONLY through a `vault-joins-changed` refresh (with bobChainB at an OLDER `at=900` than bobChainA's
    // `at=1010` so BoxCert evidence is the ONLY way bobChainB wins!).
    stLegacy.vaults.delete(bobOldVault.id);
    const heldBeforeJoins = alice.core.inner.data.record("vault", "ws") as any;
    const vaultsWithoutOld = { ...(heldBeforeJoins.vaults ?? {}) };
    delete vaultsWithoutOld[bobOldVault.id];
    alice.core.inner.data.put("vault", "ws", { ...heldBeforeJoins, vaults: vaultsWithoutOld });
    const bobChainBOlder = makePersonalChain("u-bob", "ba".repeat(32), bobSeedB, bobSignerB.id, 900);
    const bobBoxBOlder = sign({ v: 1 as const, ws: "ws", device: "ba".repeat(32), box: boxPublic(fill(158)), at: 5000 }, TAG.box, bobSignerB);
    stLegacy.state.chains["u-bob"] = bobChainBOlder;
    stLegacy.boxes.set(`${bobBoxBOlder.device}\0${bobBoxBOlder.sig.key}`, bobBoxBOlder);
    // Add an unverified join request signed by bobSignerB so `readJoins` triggers its `GET /vault/boxes` refresh
    // (`joins.some((j) => !fit.join(j))`) and passes `refreshedBoxes` into `ingestMemberBoxes`.
    const bobJoin = sign(
      { v: 1 as const, ws: "ws", vault: "v-join-trigger", sub: "u-bob", at: 5001, seq: 1 },
      TAG.join,
      bobSignerB,
    );
    stLegacy.joins.set("v-join-trigger/u-bob", bobJoin);
    // Trigger `vault-joins-changed` (which runs `readJoins` -> `GET /vault/boxes` -> `ingestMemberBoxes(..., refreshedBoxes)`).
    for (const a of alice.core.inner.stations.also) {
      a.event("ws/st", "vault-joins-changed", { vault: "v-join-trigger" });
    }
    await alice.host.time.pass(600);
    const heldAfterJoins = alice.core.inner.data.record("vault", "ws") as any;
    assert.equal(
      entryHash(heldAfterJoins.memberChains["u-bob"][0]),
      entryHash(bobChainBOlder[0]!),
      "P1-4: readJoins must pass refreshedBoxes into ingestMemberBoxes so newer BoxCert selects bobChainBOlder",
    );
  } finally {
    alice.core.close();
  }
});

test("Round 4 P1-4, P1-5 & P2: reanchor resolves live rotated owner box, same-epoch recovery preserves 6C-1 (device, sub) identity, and decommissioned upgraded station unblocks legacy replacement", async () => {
  // --- P1-4: reanchor resolves live owner box on auth_stale retry ---
  const entropy = fill(171);
  const words = toWords(entropy);
  const { pub: recPub } = recoveryPair(entropy);
  const recSign = recoverySignPair(entropy);
  const wsTag = recoveryWsTag("u-alice", "ws");

  const aliceOldSeed = fill(172);
  const aliceOldPk = edKey(aliceOldSeed);
  const aliceOldSigner = edKey(fill(173));
  const aliceOldDev = "aa".repeat(32);
  const aliceOldGen = makePersonalChain("u-alice", aliceOldDev, aliceOldSeed, aliceOldSigner.id, 1000)[0]!;
  const aliceOldRoot = entryHash(aliceOldGen);
  const aliceOldChain: Entry[] = [
    aliceOldGen,
    lockEntry(
      next("person:u-alice", headOf([aliceOldGen]), 1005, "device", {
        key: aliceOldPk.id,
        id: aliceOldDev,
        label: "alice-old",
        sign_key: aliceOldSigner.id,
        recovery_pub: { t: wsTag, pub: recSign.pub, sig: signPersonRecoveryPub(recSign.seed, "u-alice", wsTag, aliceOldRoot) },
      }),
      aliceOldPk,
    ),
  ];

  const aliceNewSeed = fill(174);
  const aliceNewSignerSeed = fill(175);
  const aliceNewSigner = edKey(aliceNewSignerSeed);
  const aliceNewDev = "ab".repeat(32);
  const aliceNewChain = makePersonalChain("u-alice", aliceNewDev, aliceNewSeed, aliceNewSigner.id, 2000);

  const stReanchor = makeFakeStation({
    upgraded: true,
    roles: { "u-alice": "owner" },
    chains: { "u-alice": aliceOldChain },
  });
  const vaultIdReanchor = "v_01M4871Y94D6DTY4MVJVG7D9K9";
  const oldVaultKey = fill(177);
  const oldCtx = keyContext("ws", vaultIdReanchor, 0);
  const oldAliceBox = sign({ v: 1 as const, ws: "ws", device: aliceOldDev, box: boxPublic(fill(178)), at: 1000 }, TAG.box, aliceOldSigner);
  stReanchor.vaults.set(
    vaultIdReanchor,
    sign(
      {
        v: 1 as const,
        ws: "ws",
        id: vaultIdReanchor,
        name: "Reanchor-P1-4",
        owner: "u-alice",
        seq: 0,
        epoch: 0,
        members: ["u-alice"],
        keys: [{ cert: oldAliceBox, wrapped: sealWith(oldAliceBox.box, oldVaultKey, oldCtx, fill(179)) }],
        recovery: sealWith(recPub, oldVaultKey, oldCtx, fill(180)),
        recoveryPub: recPub,
        recoveryEpoch: 0,
        at: 1100,
      },
      TAG.vault,
      aliceOldSigner,
    ),
  );
  const aliceReanchor = await bootMember({
    sub: "u-alice",
    email: "alice@x.com",
    name: "Alice",
    devId: aliceNewDev,
    personalSeed: aliceNewSeed,
    signerSeed: aliceNewSignerSeed,
    chain: aliceNewChain,
    stations: [{ id: "st", name: "Reanchor", st: stReanchor }],
    wsMembers: [{ sub: "u-alice", email: "alice@x.com", name: "Alice", role: "owner" }],
  });
  try {
    await aliceReanchor.sync();
    const aliceBoxRotated = sign(
      { v: 1 as const, ws: "ws", device: aliceNewDev, box: boxPublic(fill(176)), recovery: recPub, at: Math.floor(aliceReanchor.host.time.now() / 1000) + 100 },
      TAG.box,
      aliceNewSigner,
    );
    const baseReply = stReanchor.replyFor("u-alice");
    const reanchorPuts: Vault[] = [];
    let rotatedOwner = false;
    stationReplies(aliceReanchor.host, (req) => {
      if (req.url.includes("/v1/me/personal-lock")) return { entries: aliceNewChain };
      if (req.method === "PUT" && req.url.endsWith("/vault/vaults")) {
        const body = JSON.parse(new TextDecoder().decode(req.body!)) as Vault;
        reanchorPuts.push(body);
        if (!rotatedOwner && body.id === vaultIdReanchor) {
          rotatedOwner = true;
          stReanchor.boxes.set(`${aliceBoxRotated.device}\0${aliceBoxRotated.sig.key}`, aliceBoxRotated);
          aliceReanchor.core.inner.data.put("vault", "ws", (() => {
            const cur = aliceReanchor.core.inner.data.record("vault", "ws") as any;
            return { ...cur, boxes: { ...(cur.boxes ?? {}), [`${aliceNewDev}\0${aliceNewSigner.id}`]: aliceBoxRotated, [aliceNewDev]: aliceBoxRotated } };
          })());
          return status(503, { error: "transient" });
        }
      }
      return baseReply(req);
    });
    const recRes = await aliceReanchor.ask("vault.recover", { words });
    assert.equal(recRes.recovered, 1, "P1-4: reanchor must succeed after resolving live rotated owner box");
    assert.equal(reanchorPuts.length, 2, "P1-4: first PUT fails 503 -> #putVault rejects stale owner box -> buildReanchorSigned resolves live owner box");
    const committed = stReanchor.vaults.get(vaultIdReanchor)!;
    assert.equal(committed.keys.some((k) => k.cert.box === aliceBoxRotated.box), true, "P1-4: committed reanchor must use live rotated owner box");
    assert.equal(reanchorPuts[0]!.keys[0]!.cert.box !== aliceBoxRotated.box, true, "P1-4: initial attempt used pre-rotation box");
  } finally {
    aliceReanchor.core.close();
  }

  // --- P1-5: 6C-1 colliding device ID on same-epoch recovery update ---
  const p5AliceSeed = fill(181);
  const p5AliceSignerSeed = fill(182);
  const p5AliceSigner = edKey(p5AliceSignerSeed);
  const p5AliceDev = "ac".repeat(32);
  const p5AliceChain = makePersonalChain("u-alice", p5AliceDev, p5AliceSeed, p5AliceSigner.id, 1000);

  // Bob and Dave intentionally share the same device ID `sharedDev` (6C-1 collision).
  const sharedDev = "dd".repeat(32);
  const p5BobSeed = fill(183);
  const p5BobSigner = edKey(fill(184));
  const p5BobChain = makePersonalChain("u-bob", sharedDev, p5BobSeed, p5BobSigner.id, 1000);

  const p5DaveSeed = fill(185);
  const p5DaveSigner = edKey(fill(186));
  const p5DaveChain = makePersonalChain("u-dave", sharedDev, p5DaveSeed, p5DaveSigner.id, 1000);

  const bobBoxSame = sign({ v: 1 as const, ws: "ws", device: sharedDev, box: boxPublic(fill(187)), at: 1000 }, TAG.box, p5BobSigner);
  const daveBoxColliding = sign({ v: 1 as const, ws: "ws", device: sharedDev, box: boxPublic(fill(188)), at: 5000 }, TAG.box, p5DaveSigner);

  const stCollide = makeFakeStation({
    upgraded: true,
    roles: { "u-alice": "owner", "u-bob": "member", "u-dave": "member" },
    chains: { "u-alice": p5AliceChain, "u-bob": p5BobChain, "u-dave": p5DaveChain },
  });
  stCollide.boxes.set(`${bobBoxSame.device}\0${bobBoxSame.sig.key}`, bobBoxSame);
  stCollide.boxes.set(`${daveBoxColliding.device}\0${daveBoxColliding.sig.key}`, daveBoxColliding);

  const p5VaultId = "v_01M4871Y94D6DTY4MVJVG7D9KA";
  const p5Entropy = fill(189);
  const p5Words = toWords(p5Entropy);
  const { pub: p5RecPub } = recoveryPair(p5Entropy);
  const p5VaultKey = fill(190);
  const p5Ctx = keyContext("ws", p5VaultId, 0);
  const p5AliceOldBox = sign({ v: 1 as const, ws: "ws", device: p5AliceDev, box: boxPublic(fill(191)), at: 900 }, TAG.box, p5AliceSigner);
  const p5Vault: Vault = sign(
    {
      v: 1 as const,
      ws: "ws",
      id: p5VaultId,
      name: "Collide-P1-5",
      owner: "u-alice",
      seq: 0,
      epoch: 0,
      members: ["u-alice", "u-bob", "u-dave"],
      keys: [
        { cert: p5AliceOldBox, wrapped: sealWith(p5AliceOldBox.box, p5VaultKey, p5Ctx, fill(192)) },
        { cert: bobBoxSame, wrapped: sealWith(bobBoxSame.box, p5VaultKey, p5Ctx, fill(193)) },
      ],
      recovery: sealWith(p5RecPub, p5VaultKey, p5Ctx, fill(194)),
      recoveryPub: p5RecPub,
      recoveryEpoch: 0,
      at: 1100,
    },
    TAG.vault,
    p5AliceSigner,
  );
  stCollide.vaults.set(p5VaultId, p5Vault);

  const aliceP5 = await bootMember({
    sub: "u-alice",
    email: "alice@x.com",
    name: "Alice",
    devId: p5AliceDev,
    personalSeed: p5AliceSeed,
    signerSeed: p5AliceSignerSeed,
    chain: p5AliceChain,
    stations: [{ id: "st", name: "Collide", st: stCollide }],
    wsMembers: [
      { sub: "u-alice", email: "alice@x.com", name: "Alice", role: "owner" },
      { sub: "u-bob", email: "bob@x.com", name: "Bob", role: "member" },
      { sub: "u-dave", email: "dave@x.com", name: "Dave", role: "member" },
    ],
  });
  try {
    await aliceP5.sync();
    const baseP5 = stCollide.replyFor("u-alice");
    const p5VaultOkErrors: (string | null)[] = [];
    stationReplies(aliceP5.host, (req) => {
      if (req.url.includes("/v1/me/personal-lock")) return { entries: p5AliceChain };
      if (req.method === "PUT" && req.url.endsWith("/vault/vaults")) {
        const body = JSON.parse(new TextDecoder().decode(req.body!)) as Vault;
        const prev = stCollide.vaults.get(body.id) ?? null;
        const why = checkPersonalVaultOk("ws", stCollide.state.chains, stCollide.state.roles, prev, body);
        p5VaultOkErrors.push(why);
        if (why !== null) return status(400, { error: why });
      }
      return baseP5(req);
    });
    const p5Res = await aliceP5.ask("vault.recover", { words: p5Words });
    assert.equal(p5Res.recovered, 1, "P1-5: same-epoch recovery must pass real vault_ok under colliding device IDs");
    assert.deepEqual(p5VaultOkErrors, [null], "P1-5: PUT must pass production rules.vault_ok_js");
    const storedP5 = stCollide.vaults.get(p5VaultId)!;
    assert.equal(storedP5.epoch, 0, "P1-5: same-epoch recovery keeps epoch=0");
    assert.equal(storedP5.keys.some((k) => k.cert.box === bobBoxSame.box), true, "P1-5: Bob's key wrap must be preserved");
    assert.equal(storedP5.keys.some((k) => k.cert.box === daveBoxColliding.box), false, "P1-5: Dave's newer colliding-device cert must NEVER overwrite Bob's wrap");
  } finally {
    aliceP5.core.close();
  }

  // --- P2: decommissioned upgraded station clears memberUpgradedByStation so remaining legacy station works ---
  const p2AliceSeed = fill(211);
  const p2AliceSignerSeed = fill(212);
  const p2AliceChain = makePersonalChain("u-alice", "ae".repeat(32), p2AliceSeed, edKey(p2AliceSignerSeed).id, 1000);
  const p2BobChainA = makePersonalChain("u-bob", "be".repeat(32), fill(213), edKey(fill(214)).id, 1000);
  const p2BobChainB = makePersonalChain("u-bob", "bf".repeat(32), fill(215), edKey(fill(216)).id, 2000);

  const stUpgraded = makeFakeStation({
    upgraded: true,
    roles: { "u-alice": "owner", "u-bob": "member" },
    chains: { "u-alice": p2AliceChain, "u-bob": p2BobChainA },
  });
  const stLegacyRem = makeFakeStation({
    upgraded: false,
    roles: { "u-alice": "owner", "u-bob": "member" },
    chains: { "u-alice": p2AliceChain, "u-bob": p2BobChainA },
  });
  const aliceP2 = await bootMember({
    sub: "u-alice",
    email: "alice@x.com",
    name: "Alice",
    devId: "ae".repeat(32),
    personalSeed: p2AliceSeed,
    signerSeed: p2AliceSignerSeed,
    chain: p2AliceChain,
    stations: [
      { id: "st-up", name: "Upgraded-Temp", st: stUpgraded },
      { id: "st-leg", name: "Legacy-Remain", st: stLegacyRem },
    ],
    wsMembers: [
      { sub: "u-alice", email: "alice@x.com", name: "Alice", role: "owner" },
      { sub: "u-bob", email: "bob@x.com", name: "Bob", role: "member" },
    ],
  });
  try {
    const vBoth = await aliceP2.sync();
    assert.equal(vBoth.memberConflicts?.length ?? 0, 0);
    const hBefore = aliceP2.core.inner.data.record("vault", "ws") as any;
    assert.equal(hBefore.memberUpgradedByStation?.["u-bob"]?.["st-up"], true, "P2: st-up recorded as upgraded witness");

    // Decommission st-up from the workspace's active station roster.
    const wsShared = aliceP2.core.inner.data.shared({ topic: "workspace", workspace: "ws" }) as any;
    aliceP2.core.inner.data.set({ topic: "workspace", workspace: "ws" }, {
      ...wsShared,
      stations: (wsShared.stations ?? []).filter((s: any) => s.id !== "st-up"),
    });
    // Remaining legacy station now serves replacement chain p2BobChainB -> should succeed without permanent anti-downgrade lock!
    stLegacyRem.state.chains["u-bob"] = p2BobChainB;
    const vAfter = await aliceP2.sync();
    assert.equal(vAfter.memberConflicts?.length ?? 0, 0, "P2: decommissioned upgraded station must not permanently block remaining legacy station");
    const hAfter = aliceP2.core.inner.data.record("vault", "ws") as any;
    assert.equal(
      entryHash(hAfter.memberChains["u-bob"][0]),
      entryHash(p2BobChainB[0]!),
      "P2: remaining legacy station's root replacement must succeed after upgraded station is decommissioned",
    );
  } finally {
    aliceP2.core.close();
  }
});
