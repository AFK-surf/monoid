// Regression tests for #9639 client fail-closed personal-lock handling:
// - lock-form.ts: personSupersedes + unsupersededPersonChains (signed supersedes, unauthorized signer ignored,
//   Wave 6C-2 recoverySucceeds + dual-recovery convergence, and 32-root cap)
// - personal-lock.ts: restart() emits signed supersedes, elsewhere() keeps 32 external roots beside pinned,
//   and supersedeUnsaid() / attestSupersede() resolves unsaid roots
// - vault.ts: pure-legacy selector untouched (main parity), upgraded multi-root & opaque (`incomplete` / malformed
//   `conflicts`) disputes fail closed and resolve only through verified covering edges / complete witnesses,
//   station roster pruning clears decommissioned-station disputes without permanent flags, immediate `/vault/boxes`
//   conflict application before slow `/vault/asks`, single send-time gate (`mayPublishError`) across `#putVault`,
//   `spread`, `askLatest`, and `filterHandedForWrite`, and real production `rules.vault_ok_js` validation on every PUT.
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
import { PERSONAL_KEY, crypto as personCrypto } from "../src/personal-lock.ts";
import { HostWire, type RequestHead, type StationWire } from "../src/station/wire.ts";
import { FakeHost } from "../src/testing.ts";
import type { HttpRequest } from "../src/host.ts";
import { hex, utf8 } from "../src/util.ts";
import {
  type BoxCert, type Item, type Request, type Vault, TAG,
  boxPublic, keyContext, openSeal, recoverySignPair, recoveryWsTag,
  rulesCrypto, sign, signPersonRecoveryPub, signPersonSucceed, signedOk,
} from "../src/vault/crypto.ts";
import {
  BOX_KEY, filterHandedForWrite, handoverForApproved, vaultCome, vaultsView,
} from "../src/views/vault.ts";
import { signerKnown } from "../src/views/lock.ts";
import { account, call } from "./helpers.ts";
import { withoutMesh } from "./lock-rig.ts";
import { started, stationReplies, status } from "./station-fixture.ts";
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

function appendRecoveryPub(chain: Entry[], sub: string, ws: string, signerSeed: Uint8Array, recSeed: Uint8Array, at: number): Entry[] {
  const signer = edKey(signerSeed);
  const devBody = (chain[0]!.body as { device: { id: string; label: string; sign_key?: string } }).device;
  const wsTag = recoveryWsTag(sub, ws);
  const { pub: recPub, seed: recSignSeed } = recoverySignPair(recSeed);
  const sig = signPersonRecoveryPub(recSignSeed, sub, wsTag, entryHash(chain[0]!));
  return [...chain, lockEntry(next(`person:${sub}`, headOf(chain), at, "device", {
    key: signer.id,
    id: devBody.id,
    label: devBody.label,
    ...(devBody.sign_key ? { sign_key: devBody.sign_key } : {}),
    recovery_pub: { t: wsTag, pub: recPub, sig },
  }), signer)];
}

function appendRecoverySucceeds(
  chain: Entry[],
  sub: string,
  ws: string,
  signerSeed: Uint8Array,
  recSeed: Uint8Array,
  oldGenesis: string,
  at: number,
): Entry[] {
  const signer = edKey(signerSeed);
  const devBody = (chain[0]!.body as { device: { id: string; label: string; sign_key?: string } }).device;
  const wsTag = recoveryWsTag(sub, ws);
  const { seed: recSignSeed } = recoverySignPair(recSeed);
  const sig = signPersonSucceed(recSignSeed, sub, wsTag, oldGenesis, entryHash(chain[0]!));
  return [...chain, lockEntry(next(`person:${sub}`, headOf(chain), at, "device", {
    key: signer.id,
    id: devBody.id,
    label: devBody.label,
    ...(devBody.sign_key ? { sign_key: devBody.sign_key } : {}),
    recovery_succeeds: { t: wsTag, roots: [{ root: oldGenesis, sig }] },
  }), signer)];
}

function vaultOkForStation(
  ws: string,
  roles: Record<string, string>,
  chains: Record<string, Entry[]>,
  prev: Vault | null,
  nextVault: Vault,
  copy: boolean,
): string | null {
  const members = new Map<string, string>(Object.entries(roles));
  const devices = new Map<string, { id: string; sub: string; kind: "app"; label: string; sign_key: string; own: boolean }>();
  const signKeys = new Map<string, string[]>();
  const extraDevices: { device: { id: string; sub: string; kind: "app"; label: string; sign_key: string; own: boolean }; signKeys: string[] }[] = [];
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
      const devObj = { id: d.id, sub: mSub, kind: "app" as const, label: d.label, sign_key: sk, own: true };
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
  return rules.vault_ok_js(lock, prev, nextVault, copy, rulesCrypto);
}

function makeFakeStation(opts: {
  roles: Record<string, string>;
  chains: Record<string, Entry[]>;
  upgraded?: boolean;
  conflicts?: Record<string, Entry[][]>;
  superseded?: Record<string, Entry[][]>;
  incomplete?: string[];
  onGetAsks?: () => unknown;
}) {
  const vaults = new Map<string, Vault>();
  const items = new Map<string, Item>();
  const boxes = new Map<string, BoxCert>();
  const asks = new Map<string, any>();
  const joins = new Map<string, any>();
  const requests: Request[] = [];
  const putLog: { vault: Vault; copy: boolean; okErr: string | null }[] = [];
  let latestCalls = 0;

  const state = {
    roles: { ...opts.roles },
    chains: { ...opts.chains },
    upgraded: opts.upgraded ?? false,
    conflicts: { ...(opts.conflicts ?? {}) },
    superseded: { ...(opts.superseded ?? {}) },
    incomplete: [...(opts.incomplete ?? [])],
    onGetAsks: opts.onGetAsks,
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
    switch (k) {
      case "GET /vault/plain":
        return { items: [], locked: false };
      case "GET /vault/uses":
        return { uses: [] };
      case "GET /vault/requests":
        return { requests: requests.filter((r) => r.status === "pending") };
      case "GET /vault/vaults":
        return { vaults: [...vaults.values()].filter((v) => v.members.includes(viewerSub)) };
      case "POST /vault/vaults/latest":
        latestCalls++;
        return { vaults: (body.held as Vault[]).map((h) => vaults.get(h.id)).filter((v): v is Vault => v !== undefined) };
      case "PUT /vault/vaults": {
        const prev = vaults.get(body.id) ?? null;
        const copy = query === "copy=1";
        if (copy && prev && body.seq <= prev.seq && !(body.seq === prev.seq && rules.vault_supersedes_js(body, prev))) {
          return { vault: prev };
        }
        if (!copy && body.seq !== (prev ? prev.seq + 1 : 0)) {
          return status(409, { error: "seq", code: "vault_conflict", vault: prev });
        }
        // Validate every PUT with the real compiled production rule (`rules.vault_ok_js`).
        const okErr = vaultOkForStation(body.ws, state.roles, state.chains, copy ? null : prev, body, copy);
        putLog.push({ vault: body, copy, okErr });
        if (okErr !== null) return status(400, { error: okErr, code: "vault_invalid" });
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
        if (state.onGetAsks) return state.onGetAsks();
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

  return { state, vaults, items, boxes, asks, joins, putLog, get latestCalls() { return latestCalls; }, replyFor };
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
  let cloudChain = opts.chain;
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
      if (req.url.includes("/v1/me/personal-lock")) return { entries: cloudChain };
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
    assert.ok(!("error" in r), `${name} failed: ${JSON.stringify(r.error)}`);
    return r.ok;
  };
  const syncStations = async () => {
    for (const st of opts.stations) {
      for (const a of s.core.inner.stations.also) {
        s.core.inner.runner.fork(Effect.ignore(a.read(`ws/${st.id}`)));
      }
    }
    await s.host.time.pass(300);
  };
  const setCloudChain = (c: Entry[]) => { cloudChain = c; };
  const close = async () => { s.core.close(); };
  return { ...s, ask, askRaw, syncStations, setCloudChain, close };
}

// ---------------------------------------------------------------------------
// 1. lock-form.ts: personSupersedes & unsupersededPersonChains
// ---------------------------------------------------------------------------

test("lock-form: signed supersedes, unauthorized signer ignored, 6C-2 recoverySucceeds, and 32-root cap", () => {
  const kA = edKey(fill(1));
  const kB = edKey(fill(2));
  const kC = edKey(fill(3));
  const kRogue = edKey(fill(4));

  const chA = makePersonalChain("u-bob", "d-a", fill(1), "ed25519:sa", 1000);
  const gA = entryHash(chA[0]!);

  // Authorized genesis supersedes: B self-signed by kA (active on A) supersedes A
  const chB = [lockEntry(next("person:u-bob", null, 2000, "genesis", {
    sub: "u-bob",
    device: { key: kA.id, id: "d-b", label: "b", sign_key: "ed25519:sb", supersedes: [gA] },
  }), kA)];
  const gB = entryHash(chB[0]!);
  assert.equal(personSupersedes(chB, gB).get(gA)?.has(kA.id), true);

  // Unauthorized signer on C claiming supersedes:[gA] does NOT drop A
  const chRogue = [lockEntry(next("person:u-bob", null, 3000, "genesis", {
    sub: "u-bob",
    device: { key: kRogue.id, id: "d-c", label: "c", sign_key: "ed25519:sc", supersedes: [gA] },
  }), kRogue)];
  const gRogue = entryHash(chRogue[0]!);

  const meta = (g: string, keys: string[], sup: Map<string, Set<string>>, at: number, recPub?: string, recSucc?: { root: string; at: number }[]): PersonChainMeta => ({
    genesis: g,
    genesisAt: at,
    deviceKeys: keys,
    supersedes: sup,
    ...(recPub ? { recoveryPub: recPub } : {}),
    ...(recSucc ? { recoverySucceeds: recSucc } : {}),
  });

  // B supersedes A; rogue does not supersede A
  assert.deepEqual(
    unsupersededPersonChains([
      meta(gA, [kA.id], new Map(), 1000),
      meta(gB, [kA.id], personSupersedes(chB, gB), 2000),
    ]).map((m) => m.genesis),
    [gB],
  );
  assert.deepEqual(
    unsupersededPersonChains([
      meta(gA, [kA.id], new Map(), 1000),
      meta(gRogue, [kRogue.id], personSupersedes(chRogue, gRogue), 3000),
    ]).map((m) => m.genesis).sort(),
    [gA, gRogue].sort(),
  );

  // Wave 6C-2 concurrent dual-recovery convergence (A -> B1 and A -> B2): deterministic winner by latest recovery at
  const recPub = recoverySignPair(fill(9)).pub;
  const dual = unsupersededPersonChains([
    meta("gA", [kA.id], new Map(), 1000, recPub),
    meta("gB2", [kC.id], new Map(), 2000, recPub, [{ root: "gA", at: 2000 }]),
    meta("gB1", [kB.id], new Map(), 1500, recPub, [{ root: "gA", at: 1500 }]),
  ]);
  assert.deepEqual(dual.map((m) => m.genesis), ["gB2"]);

  // 32-root candidate cap
  const many = Array.from({ length: PERSON_CHAIN_CANDIDATES_MAX + 5 }, (_, i) =>
    meta(`g${String(i).padStart(2, "0")}`, [`ed25519:k${i}`], new Map(), 1000 + i),
  );
  assert.equal(unsupersededPersonChains(many).length, PERSON_CHAIN_CANDIDATES_MAX);
});

// ---------------------------------------------------------------------------
// 2. personal-lock.ts: restart supersedes + attestSupersede clears unsaid roots
// ---------------------------------------------------------------------------

test("personal-lock: restart emits signed supersedes and attestSupersede clears unsaid external roots", async () => {
  const aliceSeed = fill(21);
  const aliceKey = edKey(aliceSeed);
  const aliceSigner = edKey(fill(22));
  const aliceDev = "a0".repeat(32);
  const chA = makePersonalChain("u-alice", aliceDev, aliceSeed, aliceSigner.id, 1000);
  const gA = entryHash(chA[0]!);

  // Rival chain B started by another device of Alice, which also approves aliceKey onto chB (without supersedes).
  const otherSeed = fill(23);
  const chB0 = makePersonalChain("u-alice", "a9".repeat(32), otherSeed, edKey(fill(24)).id, 1200);
  const chB: Entry[] = [
    ...chB0,
    lockEntry(next("person:u-alice", headOf(chB0), 1250, "device", {
      key: aliceKey.id, id: aliceDev, label: "alice-dev", sign_key: aliceSigner.id,
    }), edKey(otherSeed)),
  ];
  const gB = entryHash(chB[0]!);

  const st = makeFakeStation({ roles: { "u-alice": "owner" }, chains: { "u-alice": chA }, upgraded: true });
  const alice = await bootMember({
    sub: "u-alice", email: "alice@example.com", name: "Alice", devId: aliceDev,
    personalSeed: aliceSeed, signerSeed: fill(22), chain: chA,
    stations: [{ id: "st1", name: "St1", st }],
    wsMembers: [{ sub: "u-alice", email: "alice@example.com", name: "Alice", role: "owner" }],
  });
  const personal = alice.core.inner.adb.personal();
  // Switch pinned root from gA to gB via joined() -> gA is now an unsaid superseded root
  alice.setCloudChain(chB);
  st.state.chains["u-alice"] = chB;
  await Effect.runPromise(personal.joined("u-alice", chB, new Set(["a9".repeat(32)])));
  assert.ok(personal.supersedeUnsaid("u-alice").includes(gA));

  // attestSupersede appends a signed device entry superseding gA onto pinned chain B
  await Effect.runPromise(personal.attestSupersede("u-alice", "confirm"));
  assert.equal(personal.supersedeUnsaid("u-alice").length, 0);
  const pinnedAfter = personal.pinnedOf("u-alice");
  assert.equal(personSupersedes(pinnedAfter, gB).get(gA)?.has(aliceKey.id), true);

  // restart() emits a new genesis superseding the previous pinned root gB
  await Effect.runPromise(personal.restart("u-alice", "restart"));
  const chC = personal.pinnedOf("u-alice");
  const gC = entryHash(chC[0]!);
  assert.notEqual(gC, gB);
  assert.equal(personSupersedes(chC, gC).get(gB)?.has(aliceKey.id), true);
  await alice.close();
});

// ---------------------------------------------------------------------------
// 3. Legacy parity, upgraded multi-root fail-closed, removeMember allowed,
//    VaultsView conform, sanitizeObsoleteMemberOverrides, & auto-recovery
// ---------------------------------------------------------------------------

test("upgraded multi-root dispute fails closed, allows removeMember, conforms VaultsView, and resolves via supersedes & 6C-2", async () => {
  const aliceSeed = fill(31);
  const aliceSigner = edKey(fill(32));
  const aliceDev = "a1".repeat(32);
  const aliceChain = makePersonalChain("u-alice", aliceDev, aliceSeed, aliceSigner.id, 1000);

  const bobSeedA = fill(33);
  const bobSignerA = edKey(fill(34));
  const bobDevA = "b1".repeat(32);
  const bobRecSeed = fill(35);
  const bobChainA = appendRecoveryPub(
    makePersonalChain("u-bob", bobDevA, bobSeedA, bobSignerA.id, 1000),
    "u-bob",
    "ws",
    bobSeedA,
    bobRecSeed,
    1100,
  );
  const bobGenA = entryHash(bobChainA[0]!);

  const bobSeedB = fill(36);
  const bobSignerB = edKey(fill(37));
  const bobDevB = "b2".repeat(32);
  const bobChainB = makePersonalChain("u-bob", bobDevB, bobSeedB, bobSignerB.id, 1200);
  const bobGenB = entryHash(bobChainB[0]!);

  const roles = { "u-alice": "owner", "u-bob": "member" };
  const wsMembers = [
    { sub: "u-alice", email: "alice@example.com", name: "Alice", role: "owner" },
    { sub: "u-bob", email: "bob@example.com", name: "Bob", role: "member" },
  ];

  // Legacy station parity: single root replacement without upgraded fields works identically to main
  const legacySt = makeFakeStation({ roles, chains: { "u-alice": aliceChain, "u-bob": bobChainA }, upgraded: false });
  const bobBoxA: BoxCert = sign({
    v: 1 as const, ws: "ws", device: bobDevA, box: boxPublic(fill(38)), at: 1000,
  }, TAG.box, bobSignerA);
  legacySt.boxes.set(`${bobDevA}\0${bobSignerA.id}`, bobBoxA);

  const upgradedSt = makeFakeStation({ roles, chains: { "u-alice": aliceChain, "u-bob": bobChainA }, upgraded: true });
  upgradedSt.boxes.set(`${bobDevA}\0${bobSignerA.id}`, bobBoxA);

  const alice = await bootMember({
    sub: "u-alice", email: "alice@example.com", name: "Alice", devId: aliceDev,
    personalSeed: aliceSeed, signerSeed: fill(32), chain: aliceChain,
    stations: [
      { id: "st-legacy", name: "Legacy", st: legacySt },
      { id: "st-up", name: "Upgraded", st: upgradedSt },
    ],
    wsMembers,
  });

  // Inject obsolete persisted `memberOverrides` and verify read-time sanitization strips it
  const prevRec = (alice.core.inner.data.record("vault", "ws") ?? {}) as Record<string, unknown>;
  alice.core.inner.data.put("vault", "ws", { ...prevRec, memberOverrides: { "u-bob": { root: bobGenA } } });
  assert.equal("memberOverrides" in (vaultsView(alice.core.inner, "ws") as Record<string, unknown>), false);

  await alice.ask("vault.setup");
  await alice.syncStations();

  // Create a shared workspace vault with Bob while clean
  const created = await alice.ask("vault.create", { name: "Shared", scope: "workspace", members: ["u-alice", "u-bob"] });
  assert.ok(upgradedSt.putLog.length > 0 && upgradedSt.putLog.every((p) => p.okErr === null));

  // Now upgraded station reports a 2-root conflict for Bob
  upgradedSt.state.conflicts = { "u-bob": [bobChainA, bobChainB] };
  delete upgradedSt.state.chains["u-bob"];
  await alice.syncStations();

  // VaultsView shows non-actionable memberConflicts conforming to schema
  const view1 = vaultsView(alice.core.inner, "ws") as any;
  assert.ok("ok" in conform("VaultsView", view1));
  assert.equal(view1.memberConflicts?.length, 1);
  assert.equal(view1.memberConflicts[0].sub, "u-bob");
  assert.deepEqual(view1.memberConflicts[0].roots, [bobGenA, bobGenB].sort());
  assert.equal(view1.memberConflicts[0].incomplete, undefined);

  // Removing conflicted member STILL works (epoch bump, validated by production rules.vault_ok_js!)
  await alice.ask("vault.removeMember", { vault: created.id, sub: "u-bob" });
  const lastPut = upgradedSt.putLog[upgradedSt.putLog.length - 1]!;
  assert.equal(lastPut.okErr, null);
  assert.equal(lastPut.vault.epoch, 1);
  assert.deepEqual(lastPut.vault.members, ["u-alice"]);

  // Verify addMember back is still blocked while conflicted
  const reAddErr = await alice.askRaw("vault.addMember", { vault: created.id, sub: "u-bob" });
  assert.equal(reAddErr.error?.code, "vault_member_conflict");

  // Resolution 1: Bob publishes signed supersedes (B' -> A): bobSeedB approves bobSeedA, bobSeedA self-signs supersedes
  const bobChainBWithA: Entry[] = [
    ...bobChainB,
    lockEntry(next("person:u-bob", headOf(bobChainB), 1250, "device", {
      key: edKey(bobSeedA).id, id: bobDevA, label: "bob-a",
    }), edKey(bobSeedB)),
  ];
  const bobChainBResolved: Entry[] = [
    ...bobChainBWithA,
    lockEntry(next("person:u-bob", headOf(bobChainBWithA), 1300, "device", {
      key: edKey(bobSeedA).id, id: bobDevA, label: "bob-a", sign_key: bobSignerA.id, supersedes: [bobGenA],
    }), edKey(bobSeedA)),
  ];
  upgradedSt.state.conflicts = {};
  upgradedSt.state.chains["u-bob"] = bobChainBResolved;
  legacySt.state.chains["u-bob"] = bobChainBResolved;
  await alice.syncStations();

  const view2 = vaultsView(alice.core.inner, "ws") as any;
  assert.equal(view2.memberConflicts, undefined);

  // Resolution 2: New conflict resolved via Wave 6C-2 recovery_succeeds (C -> {A, B})
  const bobSeedC = fill(39);
  const bobSignerC = edKey(fill(40));
  const bobDevC = "b3".repeat(32);
  let bobChainC = makePersonalChain("u-bob", bobDevC, bobSeedC, bobSignerC.id, 1500);
  bobChainC = appendRecoveryPub(bobChainC, "u-bob", "ws", bobSeedC, bobRecSeed, 1550);
  bobChainC = appendRecoverySucceeds(bobChainC, "u-bob", "ws", bobSeedC, bobRecSeed, bobGenA, 1600);
  const bobChainBWithRec = appendRecoveryPub(bobChainB, "u-bob", "ws", bobSeedB, bobRecSeed, 1250);
  bobChainC = appendRecoverySucceeds(bobChainC, "u-bob", "ws", bobSeedC, bobRecSeed, bobGenB, 1650);

  upgradedSt.state.conflicts = { "u-bob": [bobChainA, bobChainBWithRec] };
  delete upgradedSt.state.chains["u-bob"];
  await alice.syncStations();
  assert.equal((vaultsView(alice.core.inner, "ws") as any).memberConflicts?.length, 1);

  upgradedSt.state.conflicts = {};
  upgradedSt.state.chains["u-bob"] = bobChainC;
  upgradedSt.state.superseded = { "u-bob": [bobChainA, bobChainBWithRec] };
  await alice.syncStations();
  assert.equal((vaultsView(alice.core.inner, "ws") as any).memberConflicts, undefined);

  await alice.close();
});

// ---------------------------------------------------------------------------
// 4. Opaque conflicts (`incomplete` & malformed `conflicts`) fail closed &
//    require a complete resolution witness (2-root 6C-2 OR device attestSupersede)
// ---------------------------------------------------------------------------

test("opaque conflicts (`incomplete` & malformed `conflicts`) resist bypasses and clear on complete 2-root or attestSupersede witness", async () => {
  const aliceSeed = fill(51);
  const aliceSigner = edKey(fill(52));
  const aliceDev = "a2".repeat(32);
  const aliceChain = makePersonalChain("u-alice", aliceDev, aliceSeed, aliceSigner.id, 1000);

  const bobRecSeed = fill(53);
  const bobSeedA = fill(54);
  const bobSignerA = edKey(fill(55));
  const bobDevA = "b4".repeat(32);
  const bobChainA = appendRecoveryPub(
    makePersonalChain("u-bob", bobDevA, bobSeedA, bobSignerA.id, 1000),
    "u-bob", "ws", bobSeedA, bobRecSeed, 1050,
  );
  const bobGenA = entryHash(bobChainA[0]!);

  const bobSeedB = fill(56);
  const bobSignerB = edKey(fill(57));
  const bobDevB = "b5".repeat(32);
  const bobChainB = appendRecoveryPub(
    makePersonalChain("u-bob", bobDevB, bobSeedB, bobSignerB.id, 1100),
    "u-bob", "ws", bobSeedB, bobRecSeed, 1150,
  );
  const bobGenB = entryHash(bobChainB[0]!);

  const roles = { "u-alice": "owner", "u-bob": "member" };
  const wsMembers = [
    { sub: "u-alice", email: "alice@example.com", name: "Alice", role: "owner" },
    { sub: "u-bob", email: "bob@example.com", name: "Bob", role: "member" },
  ];
  const st = makeFakeStation({ roles, chains: { "u-alice": aliceChain, "u-bob": bobChainA }, upgraded: true });
  const alice = await bootMember({
    sub: "u-alice", email: "alice@example.com", name: "Alice", devId: aliceDev,
    personalSeed: aliceSeed, signerSeed: fill(52), chain: aliceChain,
    stations: [{ id: "st1", name: "St1", st }],
    wsMembers,
  });
  await alice.ask("vault.setup");
  await alice.syncStations();

  // Case A: malformed empty `conflicts: { "u-bob": [] }` triggers opaque fail-closed warning
  st.state.conflicts = { "u-bob": [] };
  await alice.syncStations();
  let v = vaultsView(alice.core.inner, "ws") as any;
  assert.equal(v.memberConflicts?.length, 1);
  assert.equal(v.memberConflicts[0].incomplete, true);

  // Subsequent singleton report MUST NOT clear opaque conflict
  st.state.conflicts = {};
  st.state.chains["u-bob"] = bobChainA;
  await alice.syncStations();
  assert.equal((vaultsView(alice.core.inner, "ws") as any).memberConflicts?.[0]?.incomplete, true);

  // Placeholder hash supersession with no folded rival chain MUST NOT clear opaque conflict
  const bobPlaceholder = [
    ...bobChainA,
    lockEntry(next("person:u-bob", headOf(bobChainA), 1200, "device", {
      key: edKey(bobSeedA).id, id: bobDevA, label: "bob-a", sign_key: bobSignerA.id, supersedes: ["00".repeat(32)],
    }), edKey(bobSeedA)),
  ];
  st.state.chains["u-bob"] = bobPlaceholder;
  await alice.syncStations();
  assert.equal((vaultsView(alice.core.inner, "ws") as any).memberConflicts?.[0]?.incomplete, true);

  // Linear genesis self-restart (A -> A2) MUST NOT clear opaque conflict
  let bobRestart = [lockEntry(next("person:u-bob", null, 1250, "genesis", {
    sub: "u-bob",
    device: { key: edKey(bobSeedA).id, id: bobDevA, label: "bob-a2", sign_key: bobSignerA.id, supersedes: [bobGenA] },
  }), edKey(bobSeedA))];
  bobRestart = appendRecoveryPub(bobRestart, "u-bob", "ws", bobSeedA, bobRecSeed, 1260);
  const bobGenRestart = entryHash(bobRestart[0]!);
  st.state.chains["u-bob"] = bobRestart;
  await alice.syncStations();
  assert.equal((vaultsView(alice.core.inner, "ws") as any).memberConflicts?.[0]?.incomplete, true);

  // Complete 6C-2 recovery covering ALL accumulated disputed roots (C -> {A, A2, B}) DOES clear it!
  st.state.conflicts = { "u-bob": [bobChainA, bobChainB] };
  await alice.syncStations();
  const bobSeedC = fill(58);
  const bobSignerC = edKey(fill(59));
  let bobChainC = makePersonalChain("u-bob", "b6".repeat(32), bobSeedC, bobSignerC.id, 1400);
  bobChainC = appendRecoveryPub(bobChainC, "u-bob", "ws", bobSeedC, bobRecSeed, 1450);
  bobChainC = appendRecoverySucceeds(bobChainC, "u-bob", "ws", bobSeedC, bobRecSeed, bobGenA, 1500);
  bobChainC = appendRecoverySucceeds(bobChainC, "u-bob", "ws", bobSeedC, bobRecSeed, bobGenRestart, 1525);
  bobChainC = appendRecoverySucceeds(bobChainC, "u-bob", "ws", bobSeedC, bobRecSeed, bobGenB, 1550);
  st.state.conflicts = {};
  st.state.chains["u-bob"] = bobChainC;
  st.state.superseded = { "u-bob": [bobChainA, bobRestart, bobChainB] };
  await alice.syncStations();
  assert.equal((vaultsView(alice.core.inner, "ws") as any).memberConflicts, undefined);

  // Case B: `incomplete: ["u-bob"]` clears on genuine device-entry `attestSupersede` covering a real folded rival root
  st.state.incomplete = ["u-bob"];
  st.state.chains["u-bob"] = bobChainA;
  st.state.superseded = {};
  await alice.syncStations();
  assert.equal((vaultsView(alice.core.inner, "ws") as any).memberConflicts?.[0]?.incomplete, true);

  // Fresh chain bobChainD approves bobSeedC (owner of pinned bobChainC) and bobSeedC self-signs `attestSupersede`
  const bobSeedD = fill(56);
  const bobSignerD = edKey(fill(57));
  const bobDevD = "b7".repeat(32);
  let bobChainD = makePersonalChain("u-bob", bobDevD, bobSeedD, bobSignerD.id, 1620);
  bobChainD = [
    ...bobChainD,
    lockEntry(next("person:u-bob", headOf(bobChainD), 1650, "device", {
      key: edKey(bobSeedC).id, id: "b6".repeat(32), label: "bob-c",
    }), edKey(bobSeedD)),
  ];
  bobChainD = [
    ...bobChainD,
    lockEntry(next("person:u-bob", headOf(bobChainD), 1700, "device", {
      key: edKey(bobSeedC).id, id: "b6".repeat(32), label: "bob-c", sign_key: bobSignerC.id, supersedes: [entryHash(bobChainC[0]!)],
    }), edKey(bobSeedC)),
  ];
  st.state.incomplete = [];
  st.state.chains["u-bob"] = bobChainD;
  st.state.superseded = { "u-bob": [bobChainC, bobChainA] };
  await alice.syncStations();
  assert.equal((vaultsView(alice.core.inner, "ws") as any).memberConflicts, undefined);

  await alice.close();
});

// ---------------------------------------------------------------------------
// 5. Station roster pruning + immediate `/vault/boxes` conflict application
// ---------------------------------------------------------------------------

test("decommissioned upgraded station clears dispute immediately; `/vault/boxes` conflict applies before slow `/vault/asks`", async () => {
  const aliceSeed = fill(61);
  const aliceSigner = edKey(fill(62));
  const aliceDev = "a3".repeat(32);
  const aliceChain = makePersonalChain("u-alice", aliceDev, aliceSeed, aliceSigner.id, 1000);

  const bobChainA = makePersonalChain("u-bob", "b7".repeat(32), fill(63), edKey(fill(64)).id, 1000);
  const bobChainB = makePersonalChain("u-bob", "b8".repeat(32), fill(65), edKey(fill(66)).id, 1100);
  const roles = { "u-alice": "owner", "u-bob": "member" };
  const wsMembers = [
    { sub: "u-alice", email: "alice@example.com", name: "Alice", role: "owner" },
    { sub: "u-bob", email: "bob@example.com", name: "Bob", role: "member" },
  ];

  let asksHookRan = false;
  let conflictSeenDuringAsks = false;
  const stLegacy = makeFakeStation({ roles, chains: { "u-alice": aliceChain, "u-bob": bobChainA }, upgraded: false });
  const stUpgraded = makeFakeStation({
    roles,
    chains: { "u-alice": aliceChain },
    upgraded: true,
    conflicts: { "u-bob": [bobChainA, bobChainB] },
  });

  const alice = await bootMember({
    sub: "u-alice", email: "alice@example.com", name: "Alice", devId: aliceDev,
    personalSeed: aliceSeed, signerSeed: fill(62), chain: aliceChain,
    stations: [
      { id: "st-leg", name: "Legacy", st: stLegacy },
      { id: "st-up", name: "Upgraded", st: stUpgraded },
    ],
    wsMembers,
  });

  stUpgraded.state.onGetAsks = () => {
    asksHookRan = true;
    conflictSeenDuringAsks = ((vaultsView(alice.core.inner, "ws") as any).memberConflicts?.length ?? 0) === 1;
    return { asks: [] };
  };

  await alice.ask("vault.setup");
  await alice.syncStations();
  assert.equal(asksHookRan, true);
  assert.equal(conflictSeenDuringAsks, true, "/vault/boxes conflict must be applied BEFORE /vault/asks finishes");

  // Remove `st-up` from workspace roster -> conflict clears and remaining legacy station continues normally
  alice.cloud.also = {
    locked: false,
    members: wsMembers,
    stations: [{ id: "st-leg", name: "Legacy", online: true, last_seen: null }],
  };
  alice.core.inner.data.update({ topic: "workspace", workspace: "ws" }, (w) => ({
    ...(typeof w === "object" && w !== null ? (w as Record<string, unknown>) : {}),
    stations: [{ id: "st-leg", name: "Legacy", online: true, last_seen: null }],
  }));
  vaultCome(alice.core.inner, "ws");
  assert.equal((vaultsView(alice.core.inner, "ws") as any).memberConflicts, undefined);

  // Remaining legacy station can now advance Bob's chain without any sticky upgraded-station flag
  stLegacy.state.chains["u-bob"] = bobChainB;
  for (const a of alice.core.inner.stations.also) {
    alice.core.inner.runner.fork(Effect.ignore(a.read("ws/st-leg")));
  }
  await alice.host.time.pass(300);
  assert.equal((vaultsView(alice.core.inner, "ws") as any).memberConflicts, undefined);

  await alice.close();
});

// ---------------------------------------------------------------------------
// 6. Single send-time gate across `#putVault`, `spread`, `askLatest`,
//    and `filterHandedForWrite`
// ---------------------------------------------------------------------------

test("send-time gate blocks stale-genesis & conflicted envelopes in filterHandedForWrite, spread, and askLatest", async () => {
  const aliceSeed = fill(71);
  const aliceSigner = edKey(fill(72));
  const aliceDev = "a4".repeat(32);
  const aliceChain = makePersonalChain("u-alice", aliceDev, aliceSeed, aliceSigner.id, 1000);

  const bobSeedA = fill(73);
  const bobSignerA = edKey(fill(74));
  const bobDevA = "b9".repeat(32);
  const bobChainA = makePersonalChain("u-bob", bobDevA, bobSeedA, bobSignerA.id, 1000);
  const bobChainB = makePersonalChain("u-bob", "ba".repeat(32), fill(75), edKey(fill(76)).id, 1100);

  const roles = { "u-alice": "owner", "u-bob": "member" };
  const wsMembers = [
    { sub: "u-alice", email: "alice@example.com", name: "Alice", role: "owner" },
    { sub: "u-bob", email: "bob@example.com", name: "Bob", role: "member" },
  ];
  const st = makeFakeStation({ roles, chains: { "u-alice": aliceChain, "u-bob": bobChainA }, upgraded: true });
  st.boxes.set(`${bobDevA}\0${bobSignerA.id}`, sign({
    v: 1 as const, ws: "ws", device: bobDevA, box: boxPublic(fill(77)), at: 1000,
  }, TAG.box, bobSignerA));

  const alice = await bootMember({
    sub: "u-alice", email: "alice@example.com", name: "Alice", devId: aliceDev,
    personalSeed: aliceSeed, signerSeed: fill(72), chain: aliceChain,
    stations: [{ id: "st1", name: "St1", st }],
    wsMembers,
  });
  await alice.ask("vault.setup");
  await alice.syncStations();

  const personalV = await alice.ask("vault.create", { name: "Personal", scope: "personal" });
  const sharedV = await alice.ask("vault.create", { name: "Shared", scope: "workspace", members: ["u-alice", "u-bob"] });

  // Prepare a second device for Alice to pair-handover to (approved by aliceSeed, then self-signs its sign_key)
  const aliceDev2 = "a5".repeat(32);
  const aliceDev2Key = edKey(fill(79));
  const aliceSigner2 = edKey(fill(78));
  const chainDev2Added: Entry[] = [
    ...aliceChain,
    lockEntry(next("person:u-alice", headOf(aliceChain), 1200, "device", {
      key: aliceDev2Key.id, id: aliceDev2, label: "phone",
    }), edKey(aliceSeed)),
  ];
  const chainWithDev2: Entry[] = [
    ...chainDev2Added,
    lockEntry(next("person:u-alice", headOf(chainDev2Added), 1210, "device", {
      key: aliceDev2Key.id, id: aliceDev2, label: "phone", sign_key: aliceSigner2.id,
    }), aliceDev2Key),
  ];
  const dev2Cert: BoxCert = sign({
    v: 1 as const, ws: "ws", device: aliceDev2, box: boxPublic(fill(80)), at: 1200,
  }, TAG.box, aliceSigner2);

  const handed = await Effect.runPromise(
    handoverForApproved(alice.core.inner, {
      device: aliceDev2,
      signKey: aliceSigner2.id,
      subs: ["u-alice"],
      workspaces: ["ws"],
      boxCerts: { ws: dev2Cert },
      boxPriv: alice.host.secure.get(BOX_KEY)?.value ?? null,
      chains: { "u-alice": chainWithDev2 },
    }),
  );
  assert.equal(handed.length, 3);

  // While clean: all handed vaults pass filterHandedForWrite
  assert.equal(filterHandedForWrite(alice.core.inner, handed, { "u-alice": chainWithDev2 }).length, 3);

  // Conflict Bob -> filterHandedForWrite strips Shared vault while keeping Personal vaults
  st.state.conflicts = { "u-bob": [bobChainA, bobChainB] };
  delete st.state.chains["u-bob"];
  await alice.syncStations();
  const afterConflict = filterHandedForWrite(alice.core.inner, handed, { "u-alice": chainWithDev2 });
  assert.equal(afterConflict.length, 2);
  assert.ok(afterConflict.some((h) => h.vault?.id === personalV.id));
  assert.ok(!afterConflict.some((h) => h.vault?.id === sharedV.id));

  // Live revocation after pendingChain -> filterHandedForWrite honors live chain and strips revoked device's vault
  const chainRevokedDev2: Entry[] = [
    ...chainWithDev2,
    lockEntry(next("person:u-alice", headOf(chainWithDev2), 1300, "device.remove", { key: aliceDev2Key.id }), edKey(aliceSeed)),
  ];
  alice.setCloudChain(chainRevokedDev2);
  alice.host.store(`personal-lock-${hex(utf8("u-alice"))}`, chainRevokedDev2);
  await Effect.runPromise(alice.core.inner.adb.personal().refresh("u-alice"));
  vaultCome(alice.core.inner, "ws");
  const afterRevoke = filterHandedForWrite(alice.core.inner, handed, { "u-alice": chainWithDev2 });
  assert.equal(afterRevoke.length, 0);

  // Stale-genesis unpublished local vault fails closed on filterHandedForWrite
  const rec = alice.core.inner.data.record("vault", "ws") as any;
  const pv = rec.vaults[personalV.id] as Vault;
  alice.core.inner.data.put("vault", "ws", {
    ...rec,
    confirmed: {},
    unpublishedGenesis: { [pv.id]: { seq: pv.seq, sig: pv.sig.sig, genesis: "ff".repeat(32) } },
  });
  assert.equal(filterHandedForWrite(alice.core.inner, [{ ws: "ws", vault: pv, cert: dev2Cert }]).length, 0);

  // Conflicted vault is also not echoed in `askLatest` when station omits it
  const prevLatest = st.latestCalls;
  st.vaults.delete(sharedV.id);
  await alice.syncStations();
  assert.equal(st.latestCalls, prevLatest, "askLatest must skip conflicted vault rather than echoing it");

  await alice.close();
});

// ---------------------------------------------------------------------------
// 7. Recovery updates validated against real production `rules.vault_ok_js`
// ---------------------------------------------------------------------------

test("recovery updates pass real production rules.vault_ok_js (member removal waits for #rekey; personal recovery unaffected by teammate conflict)", async () => {
  const aliceSeed = fill(91);
  const aliceSigner = edKey(fill(92));
  const aliceDev = "a6".repeat(32);
  const aliceChain = makePersonalChain("u-alice", aliceDev, aliceSeed, aliceSigner.id, 1000);

  const bobSeed = fill(93);
  const bobSigner = edKey(fill(94));
  const bobDev = "bb".repeat(32);
  const bobChainA = makePersonalChain("u-bob", bobDev, bobSeed, bobSigner.id, 1000);
  const bobChainB = makePersonalChain("u-bob", "bc".repeat(32), fill(95), edKey(fill(96)).id, 1100);

  const roles: Record<string, string> = { "u-alice": "owner", "u-bob": "member" };
  const wsMembers = [
    { sub: "u-alice", email: "alice@example.com", name: "Alice", role: "owner" },
    { sub: "u-bob", email: "bob@example.com", name: "Bob", role: "member" },
  ];
  const st = makeFakeStation({ roles, chains: { "u-alice": aliceChain, "u-bob": bobChainA }, upgraded: true });
  st.boxes.set(`${bobDev}\0${bobSigner.id}`, sign({
    v: 1 as const, ws: "ws", device: bobDev, box: boxPublic(fill(97)), at: 1000,
  }, TAG.box, bobSigner));

  const alice = await bootMember({
    sub: "u-alice", email: "alice@example.com", name: "Alice", devId: aliceDev,
    personalSeed: aliceSeed, signerSeed: fill(92), chain: aliceChain,
    stations: [{ id: "st1", name: "St1", st }],
    wsMembers,
  });
  const recSetup = await alice.ask("vault.setup");
  const words = recSetup.words as string;
  assert.ok(typeof words === "string" && words.split(/\s+/).length === 24);
  await alice.syncStations();

  // Create both personal and shared vaults
  const personalV = await alice.ask("vault.create", { name: "MyPersonal", scope: "personal" });
  const sharedV = await alice.ask("vault.create", { name: "TeamVault", scope: "workspace", members: ["u-alice", "u-bob"] });
  assert.ok(st.putLog.every((p) => p.okErr === null));

  // Scenario A: Bob is removed from the workspace before recovery — recover() MUST NOT emit an invalid same-epoch
  // removal; it leaves the waiting vault for the existing #rekey path, which bumps epoch cleanly.
  delete st.state.roles["u-bob"];
  delete st.state.chains["u-bob"];
  alice.cloud.also = { locked: false, members: [wsMembers[0]!], stations: [{ id: "st1", name: "St1", online: true, last_seen: null }] };
  await alice.syncStations();

  // Rotate Alice's box key so recover() must re-add Alice's new box cert
  const freshBox = fill(98);
  alice.host.secure.set(BOX_KEY, { value: freshBox, user: false });
  await alice.ask("vault.recover", { words });
  assert.ok(st.putLog.every((p) => p.okErr === null), `every PUT must pass production vault_ok_js: ${JSON.stringify(st.putLog.map((p) => p.okErr))}`);

  // Personal vault was recovered directly; shared vault (waiting on removed Bob) was NOT given an invalid same-epoch PUT
  const teamNow = st.vaults.get(sharedV.id)!;
  assert.equal(teamNow.epoch, 0, "waiting vault untouched at old epoch until #rekey");

  // Rekeying the waiting vault via existing removeMember bumps epoch and passes production vault_ok_js
  await alice.ask("vault.removeMember", { vault: sharedV.id, sub: "u-bob" });
  const teamAfterRekey = st.vaults.get(sharedV.id)!;
  assert.equal(teamAfterRekey.epoch, 1);
  assert.deepEqual(teamAfterRekey.members, ["u-alice"]);
  assert.ok(st.putLog.every((p) => p.okErr === null));

  // Scenario B: Teammate conflict does NOT block owner's own personal vault recovery on a fresh device (still passes production vault_ok_js)
  st.state.roles["u-bob"] = "member";
  st.state.conflicts = { "u-bob": [bobChainA, bobChainB] };
  alice.cloud.also = { locked: false, members: wsMembers, stations: [{ id: "st1", name: "St1", online: true, last_seen: null }] };
  const aliceSeed2 = fill(98);
  const aliceSigner2 = edKey(fill(99));
  const aliceDev2 = "a7".repeat(32);
  const aliceChain2 = makePersonalChain("u-alice", aliceDev2, aliceSeed2, aliceSigner2.id, 2000);
  const alice2 = await bootMember({
    sub: "u-alice", email: "alice@example.com", name: "Alice", devId: aliceDev2,
    personalSeed: aliceSeed2, signerSeed: fill(99), chain: aliceChain2,
    stations: [{ id: "st1", name: "St1", st }],
    wsMembers,
  });
  await alice2.syncStations();
  assert.equal((vaultsView(alice2.core.inner, "ws") as any).memberConflicts?.length, 1);

  const recRes = await alice2.ask("vault.recover", { words });
  assert.ok(recRes.recovered >= 1);
  assert.ok(st.putLog.every((p) => p.okErr === null));
  // Verify personal vault can be opened on alice2 with its fresh box key at the current epoch
  const alice2BoxPriv = alice2.host.secure.get(BOX_KEY)!.value;
  const pFinal = st.vaults.get(personalV.id)!;
  const mineKey = pFinal.keys.find((k) => k.cert.device === aliceDev2 && k.cert.box === boxPublic(alice2BoxPriv));
  assert.ok(mineKey !== undefined);
  assert.equal(openSeal(alice2BoxPriv, mineKey.wrapped, keyContext("ws", pFinal.id, pFinal.epoch)).length, 32);

  await alice2.close();
  await alice.close();
});
