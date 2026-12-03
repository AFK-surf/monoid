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
import { PERSONAL_KEY, PersonalLock } from "../src/personal-lock.ts";
import { Runner } from "../src/runtime.ts";
import { HostWire, type RequestHead, type StationWire } from "../src/station/wire.ts";
import { FakeHost } from "../src/testing.ts";
import type { HttpRequest } from "../src/host.ts";
import { hex, utf8 } from "../src/util.ts";
import { type BoxCert, type Item, type Request, type Vault, TAG, boxPublic, sign, signedOk } from "../src/vault/crypto.ts";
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
  incomplete?: string[];
}) {
  const vaults = new Map<string, Vault>();
  const items = new Map<string, Item>();
  const boxes = new Map<string, BoxCert>();
  const asks = new Map<string, any>();
  const requests: Request[] = [];
  const plain = new Map<string, any>();

  const state = {
    roles: { ...opts.roles },
    chains: { ...opts.chains },
    upgraded: opts.upgraded ?? false,
    conflicts: { ...(opts.conflicts ?? {}) },
    incomplete: [...(opts.incomplete ?? [])],
  };

  const replyFor = (viewerSub: string) => (req: HttpRequest): unknown => {
    const path = req.url.replace(/^https:\/\/[^/]+\/admin\/api/, "");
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
      default:
        return undefined;
    }
  };

  return { state, vaults, items, boxes, asks, replyFor };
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

    // Once Bob publishes signed supersedes naming rootA on st2, conflict clears automatically with zero teammate confirm step
    stLeg2.state.chains["u-bob"] = bobChainBSup;
    const viewResolved = await alice2.sync();
    assert.equal(viewResolved.memberConflicts?.length ?? 0, 0, "signed supersedes from Bob must resolve conflict automatically");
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

    // Only a fresh signed resolution (new supersedes entry) clears the sticky incomplete flag
    const bobChainC = makePersonalChain("u-bob", bobDevA, bobSeedA, edKey(bobSignerSeedA).id, 3000, [entryHash(bobChainClean[0]!)]);
    st.state.chains["u-bob"] = bobChainC;
    const vResolved = await alice.sync();
    assert.equal(vResolved.memberConflicts?.length ?? 0, 0, "P1-5: fresh signed supersedes must clear sticky incomplete conflict");
  } finally {
    alice.core.close();
    bob.core.close();
  }
});
