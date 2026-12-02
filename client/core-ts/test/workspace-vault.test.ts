// Shared workspace vaults (PR B: client/core-ts): creation permissions, non-safe-mode teammate chain folding & role
// merging, member management (add / remove + rekey), admin collaboration & owner takeover, pairing handover of both
// personal and workspace vaults, shared secret_save / explicit target vault approval, and personal-only isolation.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { Effect } from "effect";
import { STORAGE_KEY } from "../src/accounts.ts";
import { CoreError } from "../src/error.ts";
import { type Entry, Signer, entryHash, next } from "../src/lock.ts";
import { PERSONAL_KEY, crypto as personCrypto } from "../src/personal-lock.ts";
import type { HttpRequest } from "../src/host.ts";
import type { StationAddr } from "../src/station/addr.ts";
import { HostWire, type RequestHead, type StationWire } from "../src/station/wire.ts";
import type { FakeHost } from "../src/testing.ts";
import { hex, utf8 } from "../src/util.ts";
import {
  type BoxCert, type Item, type Request, type Vault, TAG, boxPublic, decrypt, itemContext, keyContext, openSeal,
  rulesCrypto, saveContext, sealWith, sign, signedOk,
} from "../src/vault/crypto.ts";
import {
  BOX_KEY, askAnswers, handoverForApproved, needsBoxForHandover, pairBoxCerts, takeHanded, vaultCome, vaultsView,
} from "../src/views/vault.ts";
import { signerKnown } from "../src/views/lock.ts";
import { account, call, subscribe } from "./helpers.ts";
import { withoutMesh } from "./lock-rig.ts";
import { base, started, stationReplies, status } from "./station-fixture.ts";
// @ts-ignore: the MoonBit build's JS, untyped
import * as rules from "../../../rules/js/rules.js";

const unhex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const fill = (b: number, n = 32) => new Uint8Array(n).fill(b);

function edKey(seed: Uint8Array) {
  const id = `ed25519:${hex(ed25519.getPublicKey(seed))}`;
  return { id, hex: hex(ed25519.getPublicKey(seed)), signBytes: (b: Uint8Array) => hex(ed25519.sign(b, seed)) };
}

function lockEntry(e: ReturnType<typeof next>, by: ReturnType<typeof edKey>): Entry {
  return { ...e, sig: { key: by.id, alg: "Ed25519", sig: by.signBytes(new Uint8Array([...utf8("stillfail-lock/1 sig\0"), ...unhex(entryHash(e))])) } };
}

/// Builds a valid 1-entry personal lock chain for `sub` with one app device (`devId`, `signKey`).
function makePersonalChain(
  sub: string,
  devId: string,
  personalSeed: Uint8Array,
  signKeyId: string,
  at = 1000,
  supersedes?: string[],
): Entry[] {
  const pk = edKey(personalSeed);
  const device = supersedes && supersedes.length > 0
    ? { key: pk.id, id: devId, label: `${sub}-dev`, sign_key: signKeyId, supersedes }
    : { key: pk.id, id: devId, label: `${sub}-dev`, sign_key: signKeyId };
  const body = { sub, device };
  const e = next(`person:${sub}`, null, at, "genesis", body);
  return [lockEntry(e, pk)];
}

/// Builds a valid workspace lock genesis with given members and app devices.
function makeWorkspaceLock(
  ws: string,
  ownerSub: string,
  ownerKey: ReturnType<typeof edKey>,
  members: { sub: string; email: string; role: string }[],
  devices: { id: string; sub: string; sign_key: string; label?: string }[],
): Entry[] {
  const body = {
    ws, owner: ownerSub,
    origins: ["https://app.still.fail"], rp_id: "still.fail",
    cloud_keys: { keys: [] },
    members,
    devices: devices.map((d) => ({ id: d.id, sub: d.sub, kind: "app", label: d.label ?? d.id.slice(0, 8), sign_key: d.sign_key })),
    passkeys: [], stations: [], gateways: [],
  };
  return [lockEntry(next(ws, null, 1000, "genesis", body), ownerKey)];
}

/// Shared multi-member fake station supporting both safe mode and non-safe mode (`GET /vault/boxes` returning
/// `chains` + `roles`), with full rules validation on `PUT /vault/vaults` and `PUT /vault/items`.
function sharedStation(opts: {
  ws?: string;
  safeMode: boolean;
  roles: Record<string, string>;
  chains?: Record<string, Entry[]>;
  conflicts?: Record<string, Entry[][]>;
  rawConflicts?: unknown;
  superseded?: Record<string, Entry[][]>;
  incomplete?: string[];
  omitConflicts?: boolean;
  omitVaultIds?: Set<string>;
  lockEntries?: Entry[];
  rejectUnknownMembers?: boolean;
}) {
  const ws = opts.ws ?? "ws";
  const vaults = new Map<string, Vault>();
  const items = new Map<string, Item>();
  const boxes = new Map<string, BoxCert>();
  const requests: Request[] = [];
  const plain = new Map<string, any>();
  const saves: unknown[] = [];
  const latestPosted: Vault[][] = [];
  let putVaultsCount = 0;
  let offline = false;

  const replyFor = (viewerSub: string) => (req: HttpRequest): unknown => {
    const path = req.url.replace("https://stillfail.test/admin/api", "");
    if (!path.startsWith("/vault/")) return undefined;
    if (offline) return status(503, { error: "station offline", code: "vault_handover" });
    const body = req.body && req.body.length > 0 ? JSON.parse(new TextDecoder().decode(req.body)) : null;
    const [route, query] = path.split("?");
    const k = `${req.method} ${route}`;
    const shown = ({ fields: _, ...rest }: any) => rest;
    switch (k) {
      case "GET /vault/plain":
        return { items: [...plain.values()].map(shown), locked: opts.safeMode };
      case "GET /vault/plain/item":
        return { item: plain.get(new URLSearchParams(query).get("id") ?? "") };
      case "PUT /vault/plain": {
        plain.set(body.id, { ...body, owner: `${viewerSub}@x.com` });
        return { item: shown(plain.get(body.id)) };
      }
      case "GET /vault/uses":
        return { uses: [] };
      case "GET /vault/requests":
        return { requests: requests.filter((r) => r.status === "pending") };
      case "GET /vault/vaults":
        return { vaults: [...vaults.values()].filter((v) => v.members.includes(viewerSub) && !opts.omitVaultIds?.has(v.id)) };
      case "POST /vault/vaults/latest":
        latestPosted.push([...(body.held as Vault[])]);
        return { vaults: (body.held as Vault[]).map((h) => vaults.get(h.id)).filter((v): v is Vault => v !== undefined) };
      case "PUT /vault/vaults": {
        const prev = vaults.get(body.id);
        const copy = query === "copy=1";
        if (copy && prev && body.seq <= prev.seq && !(body.seq === prev.seq && rules.vault_supersedes_js(body, prev))) return { vault: prev };
        if (!copy && body.seq !== (prev ? prev.seq + 1 : 0)) return status(409, { error: "seq", code: "vault_conflict", vault: prev ?? null });
        if (!signedOk(body, TAG.vault)) return status(400, { error: "signature", code: "vault_invalid" });
        if (opts.rejectUnknownMembers) {
          const known = new Set([...Object.keys(opts.roles), ...Object.keys(opts.chains ?? {})]);
          for (const m of body.members ?? []) {
            if (!known.has(m)) return status(400, { error: `member ${m} is not in the lock`, code: "vault_invalid" });
          }
        }
        for (const key of body.keys ?? []) {
          if (!signedOk(key.cert, TAG.box) || "sub" in key.cert || "own" in key.cert) return status(400, { error: "bad cert", code: "vault_invalid" });
        }
        vaults.set(body.id, body);
        putVaultsCount++;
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
      case "GET /vault/boxes":
        return opts.safeMode
          ? { boxes: [...boxes.values()] }
          : opts.omitConflicts
            ? { boxes: [...boxes.values()], chains: { ...(opts.chains ?? {}) }, roles: { ...opts.roles } }
            : {
                boxes: [...boxes.values()],
                chains: { ...(opts.chains ?? {}) },
                roles: { ...opts.roles },
                conflicts: opts.rawConflicts !== undefined ? opts.rawConflicts : { ...(opts.conflicts ?? {}) },
                ...(opts.superseded && Object.keys(opts.superseded).length > 0 ? { superseded: { ...opts.superseded } } : {}),
                ...(opts.incomplete && opts.incomplete.length > 0 ? { incomplete: [...opts.incomplete] } : {}),
              };
      case "PUT /vault/boxes":
        if (!signedOk(body, TAG.box)) return status(400, { error: "signature", code: "vault_invalid" });
        boxes.set(body.device, body);
        return { box: body };
      case "POST /vault/saves": {
        const r = requests.find((q) => q.id === body.request);
        if (!r || !items.has(r.item) || items.get(r.item)!.vault !== body.vault) return status(409, { error: "not here", code: "vault_refused" });
        saves.push(body);
        r.status = "granted";
        return { ok: true };
      }
      default:
        return undefined;
    }
  };

  return {
    ws, vaults, items, boxes, requests, plain, saves, latestPosted, replyFor,
    opts,
    setOffline: (v: boolean) => { offline = v; },
    get putVaultsCount() { return putVaultsCount; },
  };
}

let memberDeviceSeq = 0;

/// Boots one member's device core connected to `st`.
async function makeMemberDevice(opts: {
  sub: string;
  email: string;
  devId: string;
  signerSeed: Uint8Array;
  personalSeed?: Uint8Array;
  st: ReturnType<typeof sharedStation>;
  wsMembers: { sub: string; email: string; name: string; role: string }[];
  safeMode: boolean;
  lockEntries?: Entry[];
  personalChain?: Entry[];
  wire?: (host: FakeHost) => StationWire;
  beforeBoot?: (host: FakeHost) => void;
}) {
  const signer = edKey(opts.signerSeed);
  const myRole = opts.wsMembers.find((m) => m.sub === opts.sub)?.role ?? "member";
  const s = await started(undefined, 0, opts.wire, (x) => {
    x.host.appKeys = true;
    opts.beforeBoot?.(x.host);
    x.host.store(STORAGE_KEY, [account(opts.sub, opts.email, "", "tok", "r0", Math.floor(x.host.nowMs() / 1000) + 3600)]);
    x.host.secure.set("lock-signer", { value: opts.signerSeed, user: false });
    if (opts.personalSeed) {
      x.host.secure.set(PERSONAL_KEY, { value: opts.personalSeed, user: false });
      x.host.storage.set("personal-signer-id", utf8(edKey(opts.personalSeed).id));
    }
    if (!opts.safeMode && opts.personalChain && opts.personalChain.length > 0) {
      x.host.store(`personal-lock-${hex(utf8(opts.sub))}`, opts.personalChain);
    }
    x.cloud.role = myRole;
    x.cloud.also = { locked: opts.safeMode, members: opts.wsMembers };
    stationReplies(x.host, (req) => {
      if (req.url.includes("/v1/me/personal-lock")) {
        return { entries: opts.personalChain ?? [] };
      }
      return opts.st.replyFor(opts.sub)(req);
    });
  });
  s.core.inner.mesh = () => withoutMesh(opts.devId);
  signerKnown(s.core.inner, signer.id);
  // Give each simulated device a distinct clock offset so deterministic FakeHost ULIDs never collide across members.
  await s.host.time.pass(1000 * (++memberDeviceSeq));
  if (opts.safeMode && opts.lockEntries && opts.lockEntries.length > 0) {
    const head = opts.lockEntries[opts.lockEntries.length - 1]!;
    s.core.inner.data.put("lock", "ws", {
      entries: opts.lockEntries,
      head: { seq: head.seq, hash: entryHash(head), genesis: entryHash(opts.lockEntries[0]!) },
    });
  } else if (opts.personalChain && opts.personalChain.length > 0) {
    s.core.inner.runner.fork(Effect.ignore(s.core.inner.adb.personal().refresh(opts.sub)));
    await s.host.time.pass(200);
  }
  vaultCome(s.core.inner, "ws");
  const ui = s.core.connect();
  let nextId = 100;
  let vaultsSubId: number | null = null;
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
    for (const a of s.core.inner.stations.also) {
      s.core.inner.runner.fork(Effect.ignore(a.read("ws/st")));
    }
    await s.host.time.pass(400);
    s.host.takeEmitted();
  };
  return { ...s, sub: opts.sub, devId: opts.devId, signer, ask, askErr, sync };
}

test("workspace vault creation: admin succeeds in safe mode & non-safe mode, member is rejected, duplicate is rejected", async () => {
  for (const safeMode of [true, false]) {
    const aliceSeed = fill(11), bobSeed = fill(12), alicePSeed = fill(21), bobPSeed = fill(22);
    const aliceDev = "a1".repeat(32), bobDev = "b1".repeat(32);
    const aliceKey = edKey(aliceSeed), bobKey = edKey(bobSeed);
    const wsMembers = [
      { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
      { sub: "bob", email: "bob@x.com", name: "Bob", role: "member" },
    ];
    const aliceChain = makePersonalChain("alice", aliceDev, alicePSeed, aliceKey.id);
    const bobChain = makePersonalChain("bob", bobDev, bobPSeed, bobKey.id);
    const lockEntries = safeMode
      ? makeWorkspaceLock("ws", "alice", aliceKey, [
          { sub: "alice", email: "alice@x.com", role: "owner" },
          { sub: "bob", email: "bob@x.com", role: "member" },
        ], [
          { id: aliceDev, sub: "alice", sign_key: aliceKey.id },
          { id: bobDev, sub: "bob", sign_key: bobKey.id },
        ])
      : undefined;
    const st = sharedStation({
      safeMode,
      roles: { alice: "owner", bob: "member" },
      chains: safeMode ? undefined : { alice: aliceChain, bob: bobChain },
      lockEntries,
    });

    const alice = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, personalSeed: alicePSeed, st, wsMembers, safeMode, lockEntries, personalChain: aliceChain });
    const bob = await makeMemberDevice({ sub: "bob", email: "bob@x.com", devId: bobDev, signerSeed: bobSeed, personalSeed: bobPSeed, st, wsMembers, safeMode, lockEntries, personalChain: bobChain });

    try {
      await alice.ask("vault.setup", {});
      await bob.ask("vault.setup", {});
      await alice.sync();
      await bob.sync();

      // Before workspace vault exists: owner canCreateWorkspace=true, member canCreateWorkspace=false
      assert.equal((vaultsView(alice.core.inner, "ws") as any).canCreateWorkspace, true, `safeMode=${safeMode}: owner can create`);
      assert.equal((vaultsView(bob.core.inner, "ws") as any).canCreateWorkspace, false, `safeMode=${safeMode}: member cannot create`);

      // Member is rejected with vault_not_admin
      const errMember = await bob.askErr("vault.create", { name: "Team Secrets", scope: "workspace" });
      assert.equal(errMember.code, "vault_not_admin", `safeMode=${safeMode}: member rejected`);

      // Owner creates workspace vault
      const created = await alice.ask("vault.create", { name: "Team Secrets", scope: "workspace" });
      assert.ok(created.id, `safeMode=${safeMode}: workspace vault created`);
      const v = st.vaults.get(created.id)!;
      assert.equal(v.scope, "workspace");
      assert.equal(v.recovery, undefined, "workspace vault has no single-person recovery key");
      assert.deepEqual([...v.members].sort(), ["alice", "bob"]);

      // Duplicate workspace vault creation is rejected with vault_exists
      const errDup = await alice.askErr("vault.create", { name: "Team Secrets 2", scope: "workspace" });
      assert.equal(errDup.code, "vault_exists", `safeMode=${safeMode}: duplicate rejected`);

      // View shows scope="workspace", manages=true for owner, canCreateWorkspace=false
      const aView = vaultsView(alice.core.inner, "ws") as any;
      assert.equal(aView.canCreateWorkspace, false);
      const wsRowA = aView.vaults.find((x: any) => x.id === created.id);
      assert.equal(wsRowA.scope, "workspace");
      assert.equal(wsRowA.manages, true);
      const personalRowA = aView.vaults.find((x: any) => x.id !== created.id);
      assert.equal(personalRowA.scope, "personal");
      assert.equal(personalRowA.manages, true);
    } finally {
      alice.core.close();
      bob.core.close();
    }
  }
});

test("non-safe-mode two-member e2e: Bob folds Alice's chain from GET /vault/boxes on first read, decrypts & writes items, ignores bad chains", async () => {
  const aliceSeed = fill(31), bobSeed = fill(32), alicePSeed = fill(41), bobPSeed = fill(42);
  const aliceDev = "a2".repeat(32), bobDev = "b2".repeat(32);
  const aliceKey = edKey(aliceSeed), bobKey = edKey(bobSeed);
  const wsMembers = [
    { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "bob", email: "bob@x.com", name: "Bob", role: "member" },
  ];
  const aliceChain = makePersonalChain("alice", aliceDev, alicePSeed, aliceKey.id);
  const bobChain = makePersonalChain("bob", bobDev, bobPSeed, bobKey.id);
  // Inject a malformed teammate chain for "mallory" to verify it is safely ignored
  const badChain = [{ seq: 0, kind: "genesis", body: { sub: "mallory" }, sig: { key: "bad", alg: "Ed25519", sig: "00" } }] as unknown as Entry[];
  const st = sharedStation({
    safeMode: false,
    roles: { alice: "owner", bob: "member", mallory: "member" },
    chains: { alice: aliceChain, bob: bobChain, mallory: badChain },
  });

  const alice = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, personalSeed: alicePSeed, st, wsMembers, safeMode: false, personalChain: aliceChain });
  const bob = await makeMemberDevice({ sub: "bob", email: "bob@x.com", devId: bobDev, signerSeed: bobSeed, personalSeed: bobPSeed, st, wsMembers, safeMode: false, personalChain: bobChain });

  try {
    await bob.ask("vault.setup", {});
    await alice.ask("vault.setup", {});
    // Alice syncs to get Bob's BoxCert + personal chain
    await alice.sync();

    const wsVault = await alice.ask("vault.create", { name: "Shared", scope: "workspace", members: ["alice", "bob"] });
    const itemA = await alice.ask("vault.putItem", {
      vault: wsVault.id,
      plain: { kind: "token", name: "API Key", fields: { value: "sk_from_alice" } },
      listing: { name: "API Key", kind: "token", modes: ["env"], hosts: [] },
    });

    // Bob has NEVER seen Alice's chain before; his very first sync pulls chains+roles from GET /vault/boxes before fits()!
    await bob.sync();
    const bView = vaultsView(bob.core.inner, "ws") as any;
    const rowB = bView.vaults.find((x: any) => x.id === wsVault.id);
    assert.ok(rowB, "Bob sees workspace vault on very first station read");
    assert.equal(rowB.scope, "workspace");
    assert.equal(rowB.manages, false, "regular member cannot manage workspace vault");
    assert.equal(rowB.keyed, true, "Bob's device is keyed");

    // Bob decrypts Alice's item
    const openedByBob = await bob.ask("vault.open", { item: itemA.id });
    assert.equal(openedByBob.plain.fields.value, "sk_from_alice");

    // Bob writes a new item to the workspace vault and Alice decrypts it
    const itemB = await bob.ask("vault.putItem", {
      vault: wsVault.id,
      plain: { kind: "token", name: "Bob Token", fields: { value: "sk_from_bob" } },
      listing: { name: "Bob Token", kind: "token", modes: ["env"], hosts: [] },
    });
    await alice.sync();
    const openedByAlice = await alice.ask("vault.open", { item: itemB.id });
    assert.equal(openedByAlice.plain.fields.value, "sk_from_bob");
  } finally {
    alice.core.close();
    bob.core.close();
  }
});

test("vault.setMembers: adding Carol keeps epoch & seals key; removing Carol rotates epoch+1 & re-encrypts items", async () => {
  const aliceSeed = fill(51), bobSeed = fill(52), carolSeed = fill(53);
  const aliceDev = "a3".repeat(32), bobDev = "b3".repeat(32), carolDev = "c3".repeat(32);
  const aliceKey = edKey(aliceSeed), bobKey = edKey(bobSeed), carolKey = edKey(carolSeed);
  const wsMembers = [
    { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "bob", email: "bob@x.com", name: "Bob", role: "admin" },
    { sub: "carol", email: "carol@x.com", name: "Carol", role: "member" },
  ];
  const lockEntries = makeWorkspaceLock("ws", "alice", aliceKey, [
    { sub: "alice", email: "alice@x.com", role: "owner" },
    { sub: "bob", email: "bob@x.com", role: "admin" },
    { sub: "carol", email: "carol@x.com", role: "member" },
  ], [
    { id: aliceDev, sub: "alice", sign_key: aliceKey.id },
    { id: bobDev, sub: "bob", sign_key: bobKey.id },
    { id: carolDev, sub: "carol", sign_key: carolKey.id },
  ]);
  const st = sharedStation({ safeMode: true, roles: { alice: "owner", bob: "admin", carol: "member" }, lockEntries });

  const alice = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, st, wsMembers, safeMode: true, lockEntries });
  const bob = await makeMemberDevice({ sub: "bob", email: "bob@x.com", devId: bobDev, signerSeed: bobSeed, st, wsMembers, safeMode: true, lockEntries });
  const carol = await makeMemberDevice({ sub: "carol", email: "carol@x.com", devId: carolDev, signerSeed: carolSeed, st, wsMembers, safeMode: true, lockEntries });

  try {
    await alice.ask("vault.setup", {});
    await bob.ask("vault.setup", {});
    await carol.ask("vault.setup", {});
    await alice.sync();
    await bob.sync();
    await carol.sync();

    // Alice creates workspace vault with only Alice and Bob
    const wsVault = await alice.ask("vault.create", { name: "Shared", scope: "workspace", members: ["alice", "bob"] });
    const item1 = await alice.ask("vault.putItem", {
      vault: wsVault.id,
      plain: { kind: "token", name: "Secret1", fields: { value: "v1_secret" } },
      listing: { name: "Secret1", kind: "token", modes: ["env"], hosts: [] },
    });
    assert.equal(st.vaults.get(wsVault.id)!.epoch, 0);

    // Add Carol -> keeps epoch 0, seals key to Carol
    const added = await alice.ask("vault.setMembers", { vault: wsVault.id, members: ["alice", "bob", "carol"] });
    assert.equal(added.rekeyed, false);
    assert.equal(st.vaults.get(wsVault.id)!.epoch, 0);
    assert.ok(st.vaults.get(wsVault.id)!.keys.some((k) => k.cert.device === carolDev));

    // Carol syncs and opens Secret1
    await carol.sync();
    const carolOpened = await carol.ask("vault.open", { item: item1.id });
    assert.equal(carolOpened.plain.fields.value, "v1_secret");

    // Capture Carol's old epoch-0 vault key so we can prove she cannot decrypt epoch-1 items
    const carolBoxPriv = carol.host.secure.get(BOX_KEY)!.value;
    const carolWrapped0 = st.vaults.get(wsVault.id)!.keys.find((k) => k.cert.device === carolDev)!.wrapped;
    const epoch0Key = openSeal(carolBoxPriv, carolWrapped0, keyContext("ws", wsVault.id, 0));

    // Remove Carol -> rotates epoch to 1 and re-encrypts Secret1
    const removed = await alice.ask("vault.setMembers", { vault: wsVault.id, members: ["alice", "bob"] });
    assert.equal(removed.rekeyed, true);
    assert.equal(removed.epoch, 1);
    const vAfter = st.vaults.get(wsVault.id)!;
    assert.equal(vAfter.epoch, 1);
    assert.ok(!vAfter.members.includes("carol"));
    assert.ok(!vAfter.keys.some((k) => k.cert.device === carolDev));

    // Re-encrypted item1 is now at epoch 1 and cannot be decrypted with Carol's epoch-0 key
    const reencryptedItem1 = st.items.get(item1.id)!;
    assert.equal(reencryptedItem1.epoch, 1);
    assert.equal(reencryptedItem1.version, 1);
    assert.throws(() => decrypt(epoch0Key, reencryptedItem1.ct, itemContext("ws", wsVault.id, item1.id, reencryptedItem1.version, 1)));

    // New item written after Carol's removal is at epoch 1 and unreadable by Carol's epoch-0 key, readable by Bob
    const item2 = await alice.ask("vault.putItem", {
      vault: wsVault.id,
      plain: { kind: "token", name: "Secret2", fields: { value: "v2_after_carol" } },
      listing: { name: "Secret2", kind: "token", modes: ["env"], hosts: [] },
    });
    const newItem2 = st.items.get(item2.id)!;
    assert.equal(newItem2.epoch, 1);
    assert.throws(() => decrypt(epoch0Key, newItem2.ct, itemContext("ws", wsVault.id, item2.id, newItem2.version, 1)));

    await bob.sync();
    assert.equal((await bob.ask("vault.open", { item: item1.id })).plain.fields.value, "v1_secret");
    assert.equal((await bob.ask("vault.open", { item: item2.id })).plain.fields.value, "v2_after_carol");
  } finally {
    alice.core.close();
    bob.core.close();
    carol.core.close();
  }
});

test("admin collaboration & owner takeover: non-creator admin Bob manages workspace vault and takes over owner when removing creator Alice", async () => {
  const aliceSeed = fill(61), bobSeed = fill(62), bob2Seed = fill(63);
  const aliceDev = "a4".repeat(32), bobDev = "b4".repeat(32), bob2Dev = "b5".repeat(32);
  const aliceKey = edKey(aliceSeed), bobKey = edKey(bobSeed), bob2Key = edKey(bob2Seed);
  const wsMembers = [
    { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "bob", email: "bob@x.com", name: "Bob", role: "admin" },
  ];
  const lockEntries = makeWorkspaceLock("ws", "alice", aliceKey, [
    { sub: "alice", email: "alice@x.com", role: "owner" },
    { sub: "bob", email: "bob@x.com", role: "admin" },
  ], [
    { id: aliceDev, sub: "alice", sign_key: aliceKey.id },
    { id: bobDev, sub: "bob", sign_key: bobKey.id },
    { id: bob2Dev, sub: "bob", sign_key: bob2Key.id },
  ]);
  const st = sharedStation({ safeMode: true, roles: { alice: "owner", bob: "admin" }, lockEntries });

  const alice = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, st, wsMembers, safeMode: true, lockEntries });
  const bob = await makeMemberDevice({ sub: "bob", email: "bob@x.com", devId: bobDev, signerSeed: bobSeed, st, wsMembers, safeMode: true, lockEntries });
  const bob2 = await makeMemberDevice({ sub: "bob", email: "bob@x.com", devId: bob2Dev, signerSeed: bob2Seed, st, wsMembers, safeMode: true, lockEntries });

  try {
    await alice.ask("vault.setup", {});
    await bob.ask("vault.setup", {});
    await alice.sync();

    const wsVault = await alice.ask("vault.create", { name: "Team", scope: "workspace", members: ["alice", "bob"] });
    const item = await alice.ask("vault.putItem", {
      vault: wsVault.id,
      plain: { kind: "token", name: "ProdKey", fields: { value: "prod_secret" } },
      listing: { name: "ProdKey", kind: "token", modes: ["env"], hosts: [] },
    });

    // Bob's second device sets up after workspace vault was created
    await bob2.ask("vault.setup", {});
    await bob.sync();

    // Non-creator admin Bob sees manages=true and can setLasts + addDevice
    const bView = vaultsView(bob.core.inner, "ws") as any;
    const rowB = bView.vaults.find((x: any) => x.id === wsVault.id);
    assert.equal(rowB.mine, false);
    assert.equal(rowB.manages, true);

    await bob.ask("vault.setLasts", { vault: wsVault.id, lasts: "hour" });
    assert.equal(st.vaults.get(wsVault.id)!.lasts, "hour");

    const addRes = await bob.ask("vault.addDevice", { vault: wsVault.id, device: bob2Dev });
    assert.equal(addRes.added, 1);
    assert.ok(st.vaults.get(wsVault.id)!.keys.some((k) => k.cert.device === bob2Dev));

    // Bob removes original creator Alice -> owner is taken over by Bob and epoch rotates to 1
    const takeover = await bob.ask("vault.setMembers", { vault: wsVault.id, members: ["bob"] });
    assert.equal(takeover.rekeyed, true);
    assert.equal(takeover.epoch, 1);
    const vNow = st.vaults.get(wsVault.id)!;
    assert.equal(vNow.owner, "bob", "Bob took over owner from removed creator Alice");
    assert.deepEqual(vNow.members, ["bob"]);
    assert.equal(st.items.get(item.id)!.epoch, 1);

    // Bob can also delete the workspace vault
    await bob.ask("vault.delete", { vault: wsVault.id });
    assert.equal(st.vaults.get(wsVault.id)!.deleted, true);
  } finally {
    alice.core.close();
    bob.core.close();
    bob2.core.close();
  }
});

test("handoverForApproved in non-safe mode hands over both personal and workspace vaults under a single boxPriv", async () => {
  const aliceSeed = fill(71), alice2Seed = fill(72), bobSeed = fill(73);
  const alicePSeed = fill(81), alice2PSeed = fill(82), bobPSeed = fill(83);
  const aliceDev = "a5".repeat(32), alice2Dev = "a6".repeat(32), bobDev = "b6".repeat(32);
  const aliceKey = edKey(aliceSeed), alice2Key = edKey(alice2Seed), bobKey = edKey(bobSeed);
  const wsMembers = [
    { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "bob", email: "bob@x.com", name: "Bob", role: "admin" },
  ];
  const aliceChain0 = makePersonalChain("alice", aliceDev, alicePSeed, aliceKey.id);
  const bobChain = makePersonalChain("bob", bobDev, bobPSeed, bobKey.id);
  // Build updated personal chain for Alice after approving alice2Dev
  const alicePk = edKey(alicePSeed);
  const alice2Pk = edKey(alice2PSeed);
  const head0 = { seq: 0, hash: entryHash(aliceChain0[0]!), genesis: entryHash(aliceChain0[0]!) };
  const addAlice2 = lockEntry(
    next("person:alice", head0, 1005, "device", { key: alice2Pk.id, id: alice2Dev, label: "alice-2", sign_key: alice2Key.id }),
    alicePk,
  );
  const aliceChain1 = [...aliceChain0, addAlice2];

  const st = sharedStation({
    safeMode: false,
    roles: { alice: "owner", bob: "admin" },
    chains: { alice: aliceChain0, bob: bobChain },
  });

  const alice = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, personalSeed: alicePSeed, st, wsMembers, safeMode: false, personalChain: aliceChain0 });
  const bob = await makeMemberDevice({ sub: "bob", email: "bob@x.com", devId: bobDev, signerSeed: bobSeed, personalSeed: bobPSeed, st, wsMembers, safeMode: false, personalChain: bobChain });
  const alice2 = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: alice2Dev, signerSeed: alice2Seed, personalSeed: alice2PSeed, st, wsMembers, safeMode: false, personalChain: aliceChain1 });

  try {
    await bob.ask("vault.setup", {});
    const setupA = await alice.ask("vault.setup", {});
    await alice.sync();

    // Bob creates workspace vault (so Alice is non-creator owner/admin of workspace vault!)
    await bob.sync();
    const wsVault = await bob.ask("vault.create", { name: "Team", scope: "workspace", members: ["alice", "bob"] });
    const personalItem = await alice.ask("vault.putItem", {
      vault: setupA.made,
      plain: { kind: "token", name: "Mine", fields: { value: "my_personal_val" } },
      listing: { name: "Mine", kind: "token", modes: ["env"], hosts: [] },
    });
    const wsItem = await bob.ask("vault.putItem", {
      vault: wsVault.id,
      plain: { kind: "token", name: "Ours", fields: { value: "our_shared_val" } },
      listing: { name: "Ours", kind: "token", modes: ["env"], hosts: [] },
    });
    await alice.sync();
    // Lock Alice's RAM keys so handover must use boxPriv
    await alice.ask("vault.lock", {});

    // alice2 prepares boxCerts for pairing
    const alice2Signer = await Effect.runPromise(Signer.load(alice2.host));
    const { certs: boxCerts } = await Effect.runPromise(pairBoxCerts(alice2.core.inner, alice2Dev, alice2Signer!, ["alice"], ["ws"]));

    assert.equal(needsBoxForHandover(alice.core.inner, alice2Dev, ["alice"], ["ws"], boxCerts), true);

    // Update station's alice chain to aliceChain1 and run handoverForApproved with a single boxPriv
    const boxPriv = alice.host.secure.get(BOX_KEY)!.value;
    const handed = await Effect.runPromise(handoverForApproved(alice.core.inner, {
      device: alice2Dev,
      signKey: alice2Key.id,
      subs: ["alice"],
      workspaces: ["ws"],
      boxCerts,
      boxPriv,
      chains: { alice: aliceChain1 },
    }));

    const handedIds = handed.map((h) => h.vault?.id).filter(Boolean).sort();
    assert.deepEqual(handedIds, [setupA.made, wsVault.id].sort(), "both personal and workspace vaults handed over");

    // alice2 takes handed vaults, syncs items, and opens secrets from BOTH vaults
    takeHanded(alice2.core.inner, handed);
    await alice2.sync();
    assert.equal((await alice2.ask("vault.open", { item: personalItem.id })).plain.fields.value, "my_personal_val");
    assert.equal((await alice2.ask("vault.open", { item: wsItem.id })).plain.fields.value, "our_shared_val");
  } finally {
    alice.core.close();
    bob.core.close();
    alice2.core.close();
  }
});

test("secret_save shared/explicit vault targeting, vaultNoKey, and personal-only isolation (setup & migrate)", async () => {
  const aliceSeed = fill(91), bobSeed = fill(92), bob2Seed = fill(93);
  const aliceDev = "a7".repeat(32), bobDev = "b7".repeat(32), bob2Dev = "b8".repeat(32);
  const aliceKey = edKey(aliceSeed), bobKey = edKey(bobSeed), bob2Key = edKey(bob2Seed);
  const wsMembers = [
    { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "bob", email: "bob@x.com", name: "Bob", role: "member" },
  ];
  const lockEntries = makeWorkspaceLock("ws", "alice", aliceKey, [
    { sub: "alice", email: "alice@x.com", role: "owner" },
    { sub: "bob", email: "bob@x.com", role: "member" },
  ], [
    { id: aliceDev, sub: "alice", sign_key: aliceKey.id },
    { id: bobDev, sub: "bob", sign_key: bobKey.id },
    { id: bob2Dev, sub: "bob", sign_key: bob2Key.id },
  ]);
  const st = sharedStation({ safeMode: true, roles: { alice: "owner", bob: "member" }, lockEntries });

  const alice = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, st, wsMembers, safeMode: true, lockEntries });
  const bob = await makeMemberDevice({ sub: "bob", email: "bob@x.com", devId: bobDev, signerSeed: bobSeed, st, wsMembers, safeMode: true, lockEntries });
  const bob2 = await makeMemberDevice({ sub: "bob", email: "bob@x.com", devId: bob2Dev, signerSeed: bob2Seed, st, wsMembers, safeMode: true, lockEntries });

  try {
    // Seed a plain personal item on station before Alice sets up
    st.plain.set("i_plain_1", {
      id: "i_plain_1", owner: "alice@x.com", version: 0, kind: "token", name: "LegacyToken",
      fields: { value: "legacy_secret" }, notes: "", at: 100,
    });

    await alice.ask("vault.setup", {});
    await alice.sync();
    // Alice creates workspace vault including Bob BEFORE Bob runs setup()
    const wsVault = await alice.ask("vault.create", { name: "Shared", scope: "workspace", members: ["alice", "bob"] });

    // Bob syncs and sees workspace vault, then runs vault.setup(): MUST still create Bob's own personal vault!
    await bob.sync();
    const bobSetup = await bob.ask("vault.setup", {});
    assert.ok(bobSetup.made && bobSetup.made !== wsVault.id, "setup() creates personal vault even when workspace vault exists");
    const bobPersonalId = bobSetup.made as string;

    // Seed another plain item and run Alice's migrate(): MUST go into Alice's personal vault, never workspace vault!
    st.plain.set("i_plain_2", {
      id: "i_plain_2", owner: "alice@x.com", version: 0, kind: "token", name: "Legacy2",
      fields: { value: "legacy_2" }, notes: "", at: 101,
    });
    await alice.sync();
    const mig = await alice.ask("vault.migrate", {});
    assert.equal(mig.moved, 1);
    const migratedItem = [...st.items.values()].find((i) => i.listing?.name === "Legacy2" || i.vault !== wsVault.id);
    assert.ok(migratedItem && migratedItem.vault !== wsVault.id, "migrate() never moves plain secrets into workspace vault");

    // Alice grants Bob's first device (bobDev) access to workspace vault, but NOT bob2Dev
    await alice.sync();
    await alice.ask("vault.addDevice", { vault: wsVault.id, device: bobDev });
    // Bob2 sets up (gets personal vault key from Bob, NOT workspace vault key)
    await bob2.ask("vault.setup", {});
    await bob.sync();
    await bob.ask("vault.addDevice", { vault: bobPersonalId, device: bob2Dev });
    await bob2.sync();

    const reqBox = boxPublic(fill(99));
    // 1. Default personal secret_save (no vault passed on approve): MUST land in personal vault, never workspace vault.
    const rDefault: Request = {
      id: "r_default", ws: "ws", vault: "", item: "i_01JADEF0000000000000000001", session: "k1", chat: "7",
      mode: "env", hosts: [], reason: "save personal", box: reqBox, at: 200, status: "pending", owner: "bob@x.com",
      save: { kind: "token", name: "PersonalTok", modes: ["env"], hosts: [], typed: true },
    };
    st.requests.push(rDefault);
    await bob.sync();
    // askAnswers carries saveTargets (personal first, workspace second) for chat save cards when >1 keyed vault exists.
    const bobAns = askAnswers(bob.core.inner, "ws", [{ request: "r_default", save: true }]);
    assert.equal(bobAns[0]?.answer, "approve");
    assert.equal(bobAns[0]?.saveTargets?.length, 2);
    assert.equal(bobAns[0]?.saveTargets?.[0]?.id, bobPersonalId);
    assert.equal(bobAns[0]?.saveTargets?.[0]?.workspace, undefined);
    assert.equal(bobAns[0]?.saveTargets?.[1]?.id, wsVault.id);
    assert.equal(bobAns[0]?.saveTargets?.[1]?.workspace, true);
    const okDefault = await bob.ask("vault.approve", { request: "r_default", scope: "once", typed: { secret: "tok_personal" } });
    assert.equal(okDefault.vault, bobPersonalId, "default secret_save lands in personal vault, not workspace vault");

    // 2. Explicit targetVault on approve: bob2 passing vault=wsVault fails vault_no_key; bob passing vault=wsVault succeeds and Alice can decrypt it immediately.
    const rExplicit: Request = {
      id: "r_explicit", ws: "ws", vault: "", item: "i_01JAEX00000000000000000001", session: "k1", chat: "7",
      mode: "env", hosts: [], reason: "save explicit", box: reqBox, at: 201, status: "pending", owner: "bob@x.com",
      save: { kind: "token", name: "ExplicitTok", modes: ["env"], hosts: [], typed: true },
    };
    st.requests.push(rExplicit);
    await bob2.sync();
    await bob.sync();
    const errExp = await bob2.askErr("vault.approve", { request: "r_explicit", scope: "once", typed: { secret: "tok_exp" }, vault: wsVault.id });
    assert.equal(errExp.code, "vault_no_key");
    const okExp = await bob.ask("vault.approve", { request: "r_explicit", scope: "once", typed: { secret: "tok_exp" }, vault: wsVault.id });
    assert.equal(okExp.vault, wsVault.id);
    assert.equal(st.items.get("i_01JAEX00000000000000000001")!.vault, wsVault.id);
    await alice.sync();
    assert.equal((await alice.ask("vault.open", { item: "i_01JAEX00000000000000000001" })).plain.fields.value, "tok_exp");

    // 3. Even if an older station sends save.shared=true with r.vault=wsVault.id, approving without explicit vault STILL defaults to personal vault (and bob2 with personal key is NOT noKey).
    const rLegacyShared: Request = {
      id: "r_shared", ws: "ws", vault: wsVault.id, item: "i_01JASHARED0000000000000001", session: "k1", chat: "7",
      mode: "env", hosts: [], reason: "save legacy shared", box: reqBox, at: 202, status: "pending", owner: "bob@x.com",
      save: { kind: "token", name: "SharedTok", modes: ["env"], hosts: [], typed: true, shared: true, vaultName: "Shared" },
    };
    st.requests.push(rLegacyShared);
    await bob2.sync();
    await bob.sync();

    assert.equal(askAnswers(bob2.core.inner, "ws", [{ request: "r_shared", save: true }])[0]?.answer, "approve");
    const b2View = vaultsView(bob2.core.inner, "ws") as any;
    const reqRowB2 = b2View.requests.find((x: any) => x.id === "r_shared");
    assert.equal(reqRowB2.noKey, undefined);

    const okLegacy = await bob2.ask("vault.approve", { request: "r_shared", scope: "once", typed: { secret: "tok_legacy" } });
    assert.equal(okLegacy.vault, bobPersonalId, "legacy save.shared=true without explicit targetVault still defaults to personal vault");
    assert.equal(st.items.get("i_01JASHARED0000000000000001")!.vault, bobPersonalId);
  } finally {
    alice.core.close();
    bob.core.close();
    bob2.core.close();
  }
});

test("non-safe-mode unseen cloud member: creates with all members on new station, falls back to station-known members on old station, and localizes explicit member error", async () => {
  const aliceSeed = fill(101), bobSeed = fill(102), alicePSeed = fill(111), bobPSeed = fill(112);
  const aliceDev = "a8".repeat(32), bobDev = "b9".repeat(32);
  const aliceKey = edKey(aliceSeed), bobKey = edKey(bobSeed);
  // Cloud workspace roster includes Carol, who has NEVER connected to the station.
  const wsMembers = [
    { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "bob", email: "bob@x.com", name: "Bob", role: "member" },
    { sub: "carol", email: "carol@x.com", name: "Carol", role: "member" },
  ];
  const aliceChain = makePersonalChain("alice", aliceDev, alicePSeed, aliceKey.id);
  const bobChain = makePersonalChain("bob", bobDev, bobPSeed, bobKey.id);

  // 1. New station accepts unseen workspace members -> created with all 3 members.
  const newSt = sharedStation({
    safeMode: false,
    roles: { alice: "owner", bob: "member" },
    chains: { alice: aliceChain, bob: bobChain },
  });
  const aliceNew = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, personalSeed: alicePSeed, st: newSt, wsMembers, safeMode: false, personalChain: aliceChain });
  try {
    await aliceNew.ask("vault.setup", {});
    await aliceNew.sync();
    const created = await aliceNew.ask("vault.create", { name: "Team", scope: "workspace" });
    assert.deepEqual([...newSt.vaults.get(created.id)!.members].sort(), ["alice", "bob", "carol"]);
  } finally {
    aliceNew.core.close();
  }

  // 2. Old station rejects unseen member "carol" with "member carol is not in the lock":
  //    default create falls back to station-known members ["alice", "bob"];
  //    explicit setMembers including "carol" surfaces localized message (not raw English internal error).
  const oldSt = sharedStation({
    safeMode: false,
    roles: { alice: "owner", bob: "member" },
    chains: { alice: aliceChain, bob: bobChain },
    rejectUnknownMembers: true,
  });
  const aliceOld = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, personalSeed: alicePSeed, st: oldSt, wsMembers, safeMode: false, personalChain: aliceChain });
  try {
    await aliceOld.ask("vault.setup", {});
    await aliceOld.sync();
    // Explicit opts.members with unseen Carol fails with localized message.
    const explicitErr = await aliceOld.askErr("vault.create", { name: "Team", scope: "workspace", members: ["alice", "carol"] });
    assert.equal(explicitErr.code, "vault_invalid");
    assert.ok(!explicitErr.message.includes("is not in the lock"), `expected localized error, got: ${explicitErr.message}`);

    // Default create (no explicit members) falls back to station-known members ["alice", "bob"].
    const created = await aliceOld.ask("vault.create", { name: "Team", scope: "workspace" });
    assert.deepEqual([...oldSt.vaults.get(created.id)!.members].sort(), ["alice", "bob"]);

    // setMembers adding unseen Carol on old station fails with localized message.
    const setErr = await aliceOld.askErr("vault.setMembers", { vault: created.id, members: ["alice", "bob", "carol"] });
    assert.equal(setErr.code, "vault_invalid");
    assert.ok(!setErr.message.includes("is not in the lock"), `expected localized error, got: ${setErr.message}`);
  } finally {
    aliceOld.core.close();
  }
});

test("Round 4 E2E: member conflict warning + supersedes resolution, setMembers legacy guard (P1 #5), wire-guard TOCTOU abort (P1 #2), and cross-sub duplicate device determinism (P2)", async () => {
  const aliceSeed = fill(121), alicePSeed = fill(131);
  const bobASeed = fill(122), bobAPSeed = fill(132);
  const bobBSeed = fill(123), bobBPSeed = fill(133);
  const carolSeed = fill(124), carolPSeed = fill(134);
  const aliceDev = "a1".repeat(32), bobDevA = "b1".repeat(32), bobDevB = "b2".repeat(32), carolDev = "c1".repeat(32);
  const aliceKey = edKey(aliceSeed), bobKeyA = edKey(bobASeed), bobKeyB = edKey(bobBSeed), carolKey = edKey(carolSeed);
  const wsMembers = [
    { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "bob", email: "bob@x.com", name: "Bob", role: "member" },
    { sub: "carol", email: "carol@x.com", name: "Carol", role: "member" },
  ];
  const aliceChain = makePersonalChain("alice", aliceDev, alicePSeed, aliceKey.id);
  const bobChainA = makePersonalChain("bob", bobDevA, bobAPSeed, bobKeyA.id);
  const bobChainB = makePersonalChain("bob", bobDevB, bobBPSeed, bobKeyB.id);
  const carolChain = makePersonalChain("carol", carolDev, carolPSeed, carolKey.id);
  const rootBobA = entryHash(bobChainA[0]!);
  const rootBobB = entryHash(bobChainB[0]!);

  // 1. Upgraded station reports structured conflict for Bob (`bobChainA` vs `bobChainB`).
  const st = sharedStation({
    safeMode: false,
    roles: { alice: "owner", bob: "member", carol: "member" },
    chains: { alice: aliceChain },
    conflicts: { bob: [bobChainA, bobChainB] },
  });
  const alice = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, personalSeed: alicePSeed, st, wsMembers, safeMode: false, personalChain: aliceChain });
  const bobA = await makeMemberDevice({ sub: "bob", email: "bob@x.com", devId: bobDevA, signerSeed: bobASeed, personalSeed: bobAPSeed, st, wsMembers, safeMode: false, personalChain: bobChainA });
  try {
    await alice.ask("vault.setup", {});
    await bobA.ask("vault.setup", {});
    await alice.sync();

    // vaultsView surfaces memberConflicts.bob with roots, stations, and member name/email (no teammate override action).
    const view1 = vaultsView(alice.core.inner, "ws") as any;
    const conflict1 = view1.memberConflicts?.bob;
    assert.ok(conflict1, "vaultsView must expose memberConflicts.bob");
    assert.deepEqual(new Set(conflict1.roots), new Set([rootBobA, rootBobB]));
    assert.equal(conflict1.name, "Bob");
    assert.equal(conflict1.candidates, undefined);

    // Explicit vault.create with conflicted Bob fails with vault_member_conflict.
    const createErr = await alice.askErr("vault.create", { name: "Blocked", scope: "workspace", members: ["alice", "bob"] });
    assert.equal(createErr.code, "vault_member_conflict");

    // Default vault.create (no explicit members) skips conflicted Bob and creates vault for Alice + unconflicted Carol.
    const team = await alice.ask("vault.create", { name: "Team", scope: "workspace" });
    assert.deepEqual([...st.vaults.get(team.id)!.members].sort(), ["alice", "carol"]);

    // addMember / setMembers for conflicted Bob fail with vault_member_conflict.
    const addErr = await alice.askErr("vault.addMember", { vault: team.id, sub: "bob" });
    assert.equal(addErr.code, "vault_member_conflict");
    const setErr = await alice.askErr("vault.setMembers", { vault: team.id, members: ["alice", "bob"] });
    assert.equal(setErr.code, "vault_member_conflict");

    // Bob resolves the conflict on his own device by adding bobDevB to bobChainA and having bobKeyB attest `supersedes: [rootBobB]`.
    const bobPKeyA = edKey(bobAPSeed);
    const bobPKeyB = edKey(bobBPSeed);
    const bobAHead = (e: Entry) => ({ seq: e.seq, hash: entryHash(e), genesis: entryHash(bobChainA[0]!) });
    const addB = lockEntry(
      next("person:bob", bobAHead(bobChainA[0]!), 2001, "device", {
        key: bobPKeyB.id, id: bobDevB, label: "bob-b", sign_key: bobKeyB.id,
      }),
      bobPKeyA,
    );
    const supB = lockEntry(
      next("person:bob", bobAHead(addB), 2002, "device", {
        key: bobPKeyB.id, id: bobDevB, label: "bob-b", sign_key: bobKeyB.id, supersedes: [rootBobB],
      }),
      bobPKeyB,
    );
    st.opts.chains = { alice: aliceChain, bob: [bobChainA[0]!, addB, supB] };
    st.opts.conflicts = {};
    st.opts.superseded = { bob: [bobChainB] };
    await alice.sync();
    const view2 = vaultsView(alice.core.inner, "ws") as any;
    assert.equal(view2.memberConflicts?.bob, undefined, "authorized supersedes clears memberConflicts.bob");

    // Now Alice can add Bob and wrap to bobDevA!
    await alice.ask("vault.addMember", { vault: team.id, sub: "bob" });
    const vAfterAdd = st.vaults.get(team.id)!;
    assert.deepEqual([...vAfterAdd.members].sort(), ["alice", "bob", "carol"]);
    assert.ok(vAfterAdd.keys.some((k) => k.cert.device === bobDevA), "bobDevA received wrapped vault key after supersedes");
  } finally {
    alice.core.close();
    bobA.core.close();
  }

  // 2. P1 #5: Legacy station (`omitConflicts: true`) — default vault.create skips Bob, AND `setMembers` adding or
  //    removing Carol MUST NOT wrap keys to retained member Bob on a legacy-only station!
  const stLeg = sharedStation({
    safeMode: false,
    roles: { alice: "owner", bob: "member", carol: "member" },
    chains: { alice: aliceChain, bob: bobChainA, carol: carolChain },
    omitConflicts: true,
  });
  const aliceLeg = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, personalSeed: alicePSeed, st: stLeg, wsMembers, safeMode: false, personalChain: aliceChain });
  const bobLeg = await makeMemberDevice({ sub: "bob", email: "bob@x.com", devId: bobDevA, signerSeed: bobASeed, personalSeed: bobAPSeed, st: stLeg, wsMembers, safeMode: false, personalChain: bobChainA });
  const carolLeg = await makeMemberDevice({ sub: "carol", email: "carol@x.com", devId: carolDev, signerSeed: carolSeed, personalSeed: carolPSeed, st: stLeg, wsMembers, safeMode: false, personalChain: carolChain });
  try {
    await aliceLeg.ask("vault.setup", {});
    await bobLeg.ask("vault.setup", {});
    await carolLeg.ask("vault.setup", {});
    await aliceLeg.sync();
    // Default create includes Bob in members without auto-wrapping on legacy-only station.
    const legVault = await aliceLeg.ask("vault.create", { name: "LegTeam", scope: "workspace" });
    assert.equal(stLeg.vaults.get(legVault.id)!.keys.some((k) => k.cert.device === bobDevA), false, "legacy-only station must not auto-wrap teammate device");
    // Explicit setMembers removing Carol (while retaining Bob): MUST NOT silently wrap keys to retained Bob on legacy station!
    await aliceLeg.ask("vault.setMembers", { vault: legVault.id, members: ["alice", "bob"] });
    assert.equal(stLeg.vaults.get(legVault.id)!.keys.some((k) => k.cert.device === bobDevA), false, "setMembers must not exempt retained Bob on legacy-only station");
    // Explicit setMembers adding Carol back (while retaining Bob): Carol is newly added (wrapped), retained Bob is still NOT wrapped!
    await aliceLeg.ask("vault.setMembers", { vault: legVault.id, members: ["alice", "bob", "carol"] });
    assert.equal(stLeg.vaults.get(legVault.id)!.keys.some((k) => k.cert.device === carolDev), true, "explicitly newly added Carol is wrapped");
    assert.equal(stLeg.vaults.get(legVault.id)!.keys.some((k) => k.cert.device === bobDevA), false, "retained Bob remains un-wrapped on legacy-only station");

    // Station upgrades (`omitConflicts: false`) -> next sync attests Bob's chain and `#missing` auto-wraps bobDevA!
    stLeg.opts.omitConflicts = false;
    await aliceLeg.sync();
    await aliceLeg.host.time.pass(500);
    assert.equal(stLeg.vaults.get(legVault.id)!.keys.some((k) => k.cert.device === bobDevA), true, "upgraded station attestation enables automatic wrapping via #missing");
  } finally {
    aliceLeg.core.close();
    bobLeg.core.close();
    carolLeg.core.close();
  }

  // 3. P1 #2: Mid-connect TOCTOU abort through real HostWire.request (no mocking of requests.call or manual guard() call)!
  const stToc = sharedStation({
    safeMode: false,
    roles: { alice: "owner", bob: "member" },
    chains: { alice: aliceChain, bob: bobChainA },
  });
  let onPutVault: (() => Promise<void>) | null = null;
  const delayedWire = (host: FakeHost): StationWire => {
    const real = new HostWire(host);
    return {
      request: (station, head, body, wrote, guard) => {
        if (head.method === "PUT" && head.path.includes("/vault/vaults") && onPutVault !== null) {
          const hook = onPutVault;
          onPutVault = null;
          return Effect.flatMap(Effect.promise(hook), () => real.request(station, head, body, wrote, guard));
        }
        return real.request(station, head, body, wrote, guard);
      },
    };
  };
  const aliceToc = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, personalSeed: alicePSeed, st: stToc, wsMembers, safeMode: false, personalChain: aliceChain, wire: delayedWire });
  const bobToc = await makeMemberDevice({ sub: "bob", email: "bob@x.com", devId: bobDevA, signerSeed: bobASeed, personalSeed: bobAPSeed, st: stToc, wsMembers, safeMode: false, personalChain: bobChainA });
  try {
    await aliceToc.ask("vault.setup", {});
    await bobToc.ask("vault.setup", {});
    await aliceToc.sync();
    const tocVault = await aliceToc.ask("vault.create", { name: "TocTeam", scope: "workspace", members: ["alice"] });
    // Simulate conflict arriving while PUT /vault/vaults is connecting: real HostWire.request invokes guard() and aborts!
    onPutVault = async () => {
      stToc.opts.chains = { alice: aliceChain };
      stToc.opts.conflicts = { bob: [bobChainA, bobChainB] };
      await aliceToc.sync();
    };
    const putsBefore = stToc.putVaultsCount;
    const tocErr = await aliceToc.askErr("vault.addMember", { vault: tocVault.id, sub: "bob" });
    assert.equal(tocErr.code, "vault_member_conflict", "wire-guard abort surfaces vault_member_conflict");
    assert.equal(stToc.putVaultsCount, putsBefore, "aborted wire-guard addMember must NEVER send PUT /vault/vaults");
  } finally {
    aliceToc.core.close();
    bobToc.core.close();
  }

  // 4. P2: Cross-sub duplicate device ID determinism — sorted `sub` first-wins (`alice` beats `bob` even when `bob` is the viewer)!
  const dupDev = "d0".repeat(32);
  const dupAliceChain = makePersonalChain("alice", dupDev, alicePSeed, aliceKey.id);
  const dupBobChain = makePersonalChain("bob", dupDev, bobAPSeed, bobKeyA.id);
  const stDup = sharedStation({
    safeMode: false,
    roles: { alice: "owner", bob: "member" },
    chains: { bob: dupBobChain, alice: dupAliceChain },
  });
  const bobDup = await makeMemberDevice({ sub: "bob", email: "bob@x.com", devId: dupDev, signerSeed: bobASeed, personalSeed: bobAPSeed, st: stDup, wsMembers, safeMode: false, personalChain: dupBobChain });
  try {
    await bobDup.sync();
    // Even on Bob's own client (where Bob's chain is folded first), sorted-`sub` first-wins assigns `dupDev` to `"alice"`, matching Node & Pion!
    const bobView = vaultsView(bobDup.core.inner, "ws") as any;
    assert.equal(bobView.canSign, false, "sorted-sub first-wins assigns duplicate device ID to 'alice' consistently across Node, Pion, and Core");
  } finally {
    bobDup.core.close();
  }
});

test("Round 5 E2E: spread v1-receipt/v2-stale-key guard, #putVault safe-mode-toggle & box-rotation guards, malformed conflicts[sub], and obsolete memberAcceptedRoots sanitization", async () => {
  const aliceSeed = fill(141), alicePSeed = fill(151);
  const bobASeed = fill(142), bobAPSeed = fill(152);
  const bobBSeed = fill(143), bobBPSeed = fill(153);
  const aliceDev = "a4".repeat(32), bobDevA = "b4".repeat(32), bobDevB = "b5".repeat(32);
  const aliceKey = edKey(aliceSeed), bobKeyA = edKey(bobASeed), bobKeyB = edKey(bobBSeed);
  const wsMembers = [
    { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "bob", email: "bob@x.com", name: "Bob", role: "member" },
  ];
  const aliceChain = makePersonalChain("alice", aliceDev, alicePSeed, aliceKey.id);
  const bobChainA = makePersonalChain("bob", bobDevA, bobAPSeed, bobKeyA.id);
  const bobChainB = makePersonalChain("bob", bobDevB, bobBPSeed, bobKeyB.id);
  const rootBobA = entryHash(bobChainA[0]!);

  // 1. P1 #2: `spread` copy guard MUST check exact (seq, sig) confirmation — a v1 receipt MUST NOT exempt an
  //    unpublished offline v2 wrapping a key for Bob when Bob later becomes conflicted OR rotates his BoxCert!
  const stSpread = sharedStation({
    safeMode: false,
    roles: { alice: "owner", bob: "member" },
    chains: { alice: aliceChain, bob: bobChainA },
  });
  const aliceSp = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, personalSeed: alicePSeed, st: stSpread, wsMembers, safeMode: false, personalChain: aliceChain });
  const bobSp = await makeMemberDevice({ sub: "bob", email: "bob@x.com", devId: bobDevA, signerSeed: bobASeed, personalSeed: bobAPSeed, st: stSpread, wsMembers, safeMode: false, personalChain: bobChainA });
  try {
    await aliceSp.ask("vault.setup", {});
    await bobSp.ask("vault.setup", {});
    await aliceSp.sync();
    // Create v1 (seq 0) with only Alice — confirmed on stSpread (`on[id][st] = { seq: 0, sig: v1.sig.sig }`).
    const v1 = await aliceSp.ask("vault.create", { name: "SpreadTeam", scope: "workspace", members: ["alice"] });
    assert.equal(stSpread.vaults.get(v1.id)!.seq, 0);

    // Take station offline and save a locally signed offline v2 (seq 1) that adds Bob and wraps a key for bobDevA
    // (simulating an offline edit while `on[id][st]` still records v1's confirmed receipt).
    stSpread.setOffline(true);
    const heldRaw = structuredClone(aliceSp.core.inner.data.record("vault", "ws") as Record<string, any>);
    const v1Stored = heldRaw.vaults[v1.id] as Vault;
    const bobCert1 = stSpread.boxes.get(bobDevA)!;
    const aliceOwnKey = v1Stored.keys.find((k) => k.cert.device === aliceDev)!;
    const v2Unsigned: Omit<Vault, "sig"> = {
      ...v1Stored,
      seq: 1,
      at: v1Stored.at + 10,
      members: ["alice", "bob"],
      keys: [
        aliceOwnKey,
        {
          cert: bobCert1,
          wrapped: sealWith(bobCert1.box, fill(99), keyContext("ws", v1.id, v1Stored.epoch), fill(100)),
        },
      ],
    };
    const v2Signed = sign(v2Unsigned, TAG.vault, aliceKey);
    heldRaw.vaults[v1.id] = v2Signed;
    aliceSp.core.inner.data.put("vault", "ws", heldRaw);

    // 1a. Before reconnect, Bob becomes conflicted -> station comes online, sync triggers spread() -> MUST abort v2!
    stSpread.opts.chains = { alice: aliceChain };
    stSpread.opts.conflicts = { bob: [bobChainA, bobChainB] };
    stSpread.setOffline(false);
    await aliceSp.sync();
    assert.equal(stSpread.vaults.get(v1.id)!.seq, 0, "spread must NOT push unpublished v2 when Bob is conflicted even though v1 was confirmed");

    // 1b. Now Bob's conflict clears, BUT Bob rotates his BoxCert to a newer box2 before spread retries -> MUST STILL abort v2!
    stSpread.opts.chains = { alice: aliceChain, bob: bobChainA };
    stSpread.opts.conflicts = {};
    const bobCert2: BoxCert = sign(
      { v: 1 as const, ws: "ws", device: bobDevA, box: boxPublic(fill(199)), at: bobCert1.at + 500 },
      TAG.box,
      bobKeyA,
    );
    stSpread.boxes.set(bobDevA, bobCert2);
    // Clear conflict state via a fresh held state still holding v2 targeting bobCert1 while box2 arrives:
    const held2 = structuredClone(aliceSp.core.inner.data.record("vault", "ws") as Record<string, any>);
    delete held2.memberConflicts;
    delete held2.memberConflictsByStation;
    delete held2.memberRoots;
    aliceSp.core.inner.data.put("vault", "ws", held2);
    await aliceSp.sync();
    assert.equal(stSpread.vaults.get(v1.id)!.seq, 0, "spread must NOT push unpublished v2 whose recipient BoxCert was superseded by newer box2");
  } finally {
    aliceSp.core.close();
    bobSp.core.close();
  }

  // 2. P1 #2: `#putVault` direct-PUT guard aborts on (a) recipient BoxCert box rotation mid-connect, and
  //    (b) workspace safe-mode / lock genesis toggle mid-connect!
  const stGuard = sharedStation({
    safeMode: false,
    roles: { alice: "owner", bob: "member" },
    chains: { alice: aliceChain, bob: bobChainA },
  });
  let onGuardPut: (() => Promise<void>) | null = null;
  const guardWire = (host: FakeHost): StationWire => {
    const real = new HostWire(host);
    return {
      request: (station, head, body, wrote, guard) => {
        if (head.method === "PUT" && head.path.includes("/vault/vaults") && onGuardPut !== null) {
          const hook = onGuardPut;
          onGuardPut = null;
          return Effect.flatMap(Effect.promise(hook), () => real.request(station, head, body, wrote, guard));
        }
        return real.request(station, head, body, wrote, guard);
      },
    };
  };
  const aliceG = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, personalSeed: alicePSeed, st: stGuard, wsMembers, safeMode: false, personalChain: aliceChain, wire: guardWire });
  const bobG = await makeMemberDevice({ sub: "bob", email: "bob@x.com", devId: bobDevA, signerSeed: bobASeed, personalSeed: bobAPSeed, st: stGuard, wsMembers, safeMode: false, personalChain: bobChainA });
  try {
    await aliceG.ask("vault.setup", {});
    await bobG.ask("vault.setup", {});
    await aliceG.sync();
    const gVault = await aliceG.ask("vault.create", { name: "GuardTeam", scope: "workspace", members: ["alice"] });
    const oldBobCert = stGuard.boxes.get(bobDevA)!;

    // 2a. Bob rotates BoxCert mid-connect during addMember -> real HostWire guard aborts with auth_stale!
    onGuardPut = async () => {
      const rotated: BoxCert = sign(
        { v: 1 as const, ws: "ws", device: bobDevA, box: boxPublic(fill(209)), at: oldBobCert.at + 1000 },
        TAG.box,
        bobKeyA,
      );
      stGuard.boxes.set(bobDevA, rotated);
      await aliceG.sync();
    };
    const putsBeforeRot = stGuard.putVaultsCount;
    const rotErr = await aliceG.askErr("vault.addMember", { vault: gVault.id, sub: "bob" });
    assert.equal(rotErr.code, "auth_stale", "recipient BoxCert rotation mid-connect must abort PUT with auth_stale");
    assert.equal(stGuard.putVaultsCount, putsBeforeRot, "aborted BoxCert-rotation PUT must never reach station");

    // 2b. Workspace toggles into safe mode (lock genesis changes from "" to wsLockGenesis) mid-connect -> aborts with auth_stale!
    const wsLock = makeWorkspaceLock(
      "ws",
      "alice",
      aliceKey,
      wsMembers.map(({ sub, email, role }) => ({ sub, email, role })),
      [
        { id: aliceDev, sub: "alice", sign_key: aliceKey.id },
        { id: bobDevA, sub: "bob", sign_key: bobKeyA.id },
      ],
    );
    onGuardPut = async () => {
      aliceG.core.inner.data.put("lock", "ws", {
        entries: wsLock,
        head: { seq: wsLock[0]!.seq, hash: entryHash(wsLock[0]!), genesis: entryHash(wsLock[0]!) },
      });
    };
    const putsBeforeToggle = stGuard.putVaultsCount;
    const toggleErr = await aliceG.askErr("vault.addMember", { vault: gVault.id, sub: "bob" });
    assert.equal(toggleErr.code, "auth_stale", "safe-mode / lock genesis toggle mid-connect must abort PUT with auth_stale");
    assert.equal(stGuard.putVaultsCount, putsBeforeToggle, "aborted safe-mode-toggle PUT must never reach station");
  } finally {
    aliceG.core.close();
    bobG.core.close();
  }

  // 3. P1 #1 E2E: Malformed `conflicts: { bob: "bad" }` from station fails closed as opaque conflict!
  const stMal = sharedStation({
    safeMode: false,
    roles: { alice: "owner", bob: "member" },
    chains: { alice: aliceChain, bob: bobChainA },
    rawConflicts: { bob: "not-an-array" },
  });
  const aliceMal = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, personalSeed: alicePSeed, st: stMal, wsMembers, safeMode: false, personalChain: aliceChain });
  try {
    await aliceMal.ask("vault.setup", {});
    await aliceMal.sync();
    const malView = vaultsView(aliceMal.core.inner, "ws") as any;
    assert.ok(malView.memberConflicts?.bob, "malformed non-array conflicts[bob] must fail closed in vaultsView");
    const malErr = await aliceMal.askErr("vault.create", { name: "MalBlocked", scope: "workspace", members: ["alice", "bob"] });
    assert.equal(malErr.code, "vault_member_conflict");
  } finally {
    aliceMal.core.close();
  }

  // 4. P2 #3 E2E: Persisted obsolete `memberAcceptedRoots` from an earlier review build is stripped on load and fails closed!
  const stObs = sharedStation({
    safeMode: false,
    roles: { alice: "owner", bob: "member" },
    chains: { alice: aliceChain, bob: bobChainA },
  });
  const aliceObs = await makeMemberDevice({
    sub: "alice",
    email: "alice@x.com",
    devId: aliceDev,
    signerSeed: aliceSeed,
    personalSeed: alicePSeed,
    st: stObs,
    wsMembers,
    safeMode: false,
    personalChain: aliceChain,
  });
  try {
    await aliceObs.ask("vault.setup", {});
    // Inject a legacy persisted vault record carrying obsolete `memberAcceptedRoots` from an earlier review build:
    const obsHeld = structuredClone((aliceObs.core.inner.data.record("vault", "ws") as Record<string, any>) ?? {});
    aliceObs.core.inner.data.put("vault", "ws", {
      ...obsHeld,
      memberChains: { bob: bobChainA },
      memberRoots: { bob: { [rootBobA]: bobChainA } },
      memberAcceptedRoots: { bob: rootBobA },
    });
    // Even after syncing bobChainA (no new supersession!), obsolete override must stay fail-closed!
    await aliceObs.sync();
    const obsView = vaultsView(aliceObs.core.inner, "ws") as any;
    assert.ok(obsView.memberConflicts?.bob, "persisted obsolete memberAcceptedRoots must fail closed until verified supersession");
    const obsErr = await aliceObs.askErr("vault.create", { name: "ObsBlocked", scope: "workspace", members: ["alice", "bob"] });
    assert.equal(obsErr.code, "vault_member_conflict");
  } finally {
    aliceObs.core.close();
  }
});

test("Round 6: unified mayPublish gates askLatest/spread across conflict, box rotation, mixed-rollout, safe-mode switch, and explicit incomplete overflow", async () => {
  const aliceDev = "a6".repeat(32);
  const bobDev = "b6".repeat(32);
  const eveDev = "e6".repeat(32);
  const aliceSeed = fill(161), alicePSeed = fill(171);
  const bobSeed = fill(162), bobPSeed = fill(172);
  const eveSeed = fill(163), evePSeed = fill(173);
  const aliceKey = edKey(aliceSeed), bobKey = edKey(bobSeed), eveKey = edKey(eveSeed);
  const aliceChain = makePersonalChain("alice", aliceDev, alicePSeed, aliceKey.id, 1000);
  const bobChainA = makePersonalChain("bob", bobDev, bobPSeed, bobKey.id, 1000);
  const rootBobA = entryHash(bobChainA[0]!);
  const bobChainB = makePersonalChain("bob", bobDev, bobPSeed, bobKey.id, 2000, [rootBobA]);
  const rootBobB = entryHash(bobChainB[0]!);
  const bobChainC = makePersonalChain("bob", bobDev, bobPSeed, bobKey.id, 3000, [rootBobB]);
  const eveChain = makePersonalChain("bob", eveDev, evePSeed, eveKey.id, 1500);
  const wsMembers = [
    { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "bob", email: "bob@x.com", name: "Bob", role: "member" },
  ];

  // 1. P1 #2: `askLatest` (`POST /vault/vaults/latest`) refuses to send unpublished `v2` after teammate conflict!
  const stAsk = sharedStation({
    safeMode: false,
    roles: { alice: "owner", bob: "member" },
    chains: { alice: aliceChain, bob: bobChainA },
  });
  const aliceAsk = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, personalSeed: alicePSeed, st: stAsk, wsMembers, safeMode: false, personalChain: aliceChain });
  const bobAsk = await makeMemberDevice({ sub: "bob", email: "bob@x.com", devId: bobDev, signerSeed: bobSeed, personalSeed: bobPSeed, st: stAsk, wsMembers, safeMode: false, personalChain: bobChainA });
  try {
    const setupA = await aliceAsk.ask("vault.setup", {});
    await bobAsk.ask("vault.setup", {});
    await aliceAsk.sync();
    // Alice's confirmed personal vault `vKeep` AND shared vault `created` on station (confirmed seq=0), then go offline
    // and add Bob to `created` (unpublished seq=1). Hide BOTH from `GET /vault/vaults` on reconnect so `askLatest`
    // (`POST /vault/vaults/latest`) genuinely runs: `vKeep` MUST be posted while blocked `created` (seq=1) MUST NOT!
    const vKeep = { id: setupA.made };
    const created = await aliceAsk.ask("vault.create", { name: "AskLatestGate", scope: "workspace", members: ["alice"] });
    stAsk.setOffline(true);
    await aliceAsk.ask("vault.addMember", { vault: created.id, sub: "bob" });
    // Before station returns, Bob enters an unattested conflict on station, and station omits both vaults from GET.
    delete stAsk.opts.chains!.bob;
    stAsk.opts.conflicts = { bob: [bobChainA, eveChain] };
    stAsk.opts.omitVaultIds = new Set([vKeep.id, created.id]);
    stAsk.latestPosted.length = 0;
    const putsBefore = stAsk.putVaultsCount;
    stAsk.setOffline(false);
    await aliceAsk.sync();
    assert.equal(stAsk.putVaultsCount, putsBefore, "spread must not PUT unpublished v2 while Bob is conflicted");
    assert.ok(stAsk.latestPosted.length > 0, "POST /vault/vaults/latest must actually fire when station omits vaults");
    assert.equal(
      stAsk.latestPosted.some((batch) => batch.some((v) => v.id === vKeep.id && v.seq === 0)),
      true,
      "confirmed control vault must be included in POST /vault/vaults/latest",
    );
    const leakedLatest = stAsk.latestPosted.some((batch) => batch.some((v) => v.id === created.id && v.seq === 1));
    assert.equal(leakedLatest, false, "POST /vault/vaults/latest must NEVER transmit unpublished v2 while Bob is conflicted");
  } finally {
    aliceAsk.core.close();
    bobAsk.core.close();
  }

  // 2. P1 #4a: `spread` blocks unpublished offline grant in mixed-rollout when only a legacy station remains!
  const stLegacy = sharedStation({
    safeMode: false,
    roles: { alice: "owner", bob: "member" },
    chains: { alice: aliceChain, bob: bobChainA },
  });
  const aliceLeg = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, personalSeed: alicePSeed, st: stLegacy, wsMembers, safeMode: false, personalChain: aliceChain });
  const bobLeg = await makeMemberDevice({ sub: "bob", email: "bob@x.com", devId: bobDev, signerSeed: bobSeed, personalSeed: bobPSeed, st: stLegacy, wsMembers, safeMode: false, personalChain: bobChainA });
  try {
    const setupLeg = await aliceLeg.ask("vault.setup", {});
    await bobLeg.ask("vault.setup", {});
    await aliceLeg.sync();
    const vKeep = { id: setupLeg.made };
    const created = await aliceLeg.ask("vault.create", { name: "MixedSpreadGate", scope: "workspace", members: ["alice"] });
    stLegacy.setOffline(true);
    await aliceLeg.ask("vault.addMember", { vault: created.id, sub: "bob" });
    // Station downgrades / only legacy station (omits `conflicts`) is reachable when reconnecting:
    stLegacy.opts.omitConflicts = true;
    stLegacy.opts.omitVaultIds = new Set([vKeep.id, created.id]);
    const putsBefore = stLegacy.putVaultsCount;
    stLegacy.latestPosted.length = 0;
    stLegacy.setOffline(false);
    await aliceLeg.sync();
    assert.equal(stLegacy.putVaultsCount, putsBefore, "spread must not PUT unpublished v2 when upgraded attestation is lost");
    assert.ok(stLegacy.latestPosted.length > 0, "POST /vault/vaults/latest must fire for omitted confirmed control vault");
    assert.equal(
      stLegacy.latestPosted.some((b) => b.some((v) => v.id === vKeep.id && v.seq === 0)),
      true,
      "confirmed control vault must still reconcile via POST /vault/vaults/latest",
    );
    assert.equal(
      stLegacy.latestPosted.some((b) => b.some((v) => v.id === created.id && v.seq === 1)),
      false,
      "askLatest must not transmit unpublished v2 when upgraded attestation is lost",
    );
  } finally {
    aliceLeg.core.close();
    bobLeg.core.close();
  }

  // 3. P1 #4b: `spread` blocks unpublished offline vault signed in non-safe mode once safe mode turns on!
  const stSafe = sharedStation({
    safeMode: false,
    roles: { alice: "owner", bob: "member" },
    chains: { alice: aliceChain, bob: bobChainA },
  });
  const aliceSafe = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, personalSeed: alicePSeed, st: stSafe, wsMembers, safeMode: false, personalChain: aliceChain });
  const bobSafe = await makeMemberDevice({ sub: "bob", email: "bob@x.com", devId: bobDev, signerSeed: bobSeed, personalSeed: bobPSeed, st: stSafe, wsMembers, safeMode: false, personalChain: bobChainA });
  try {
    const setupSafe = await aliceSafe.ask("vault.setup", {});
    await bobSafe.ask("vault.setup", {});
    await aliceSafe.sync();
    const vKeep = { id: setupSafe.made };
    const created = await aliceSafe.ask("vault.create", { name: "SafeModeSpreadGate", scope: "workspace", members: ["alice"] });
    stSafe.setOffline(true);
    await aliceSafe.ask("vault.addMember", { vault: created.id, sub: "bob" });
    // Safe mode turns on (workspace lock gets a real non-empty genesis) before station comes back:
    const wsLock = makeWorkspaceLock(
      "ws",
      "alice",
      aliceKey,
      [
        { sub: "alice", email: "alice@x.com", role: "owner" },
        { sub: "bob", email: "bob@x.com", role: "member" },
      ],
      [
        { id: aliceDev, sub: "alice", sign_key: aliceKey.id, label: "alice-dev" },
        { id: bobDev, sub: "bob", sign_key: bobKey.id, label: "bob-dev" },
      ],
    );
    stSafe.opts.safeMode = true;
    stSafe.opts.lockEntries = wsLock;
    stSafe.opts.omitVaultIds = new Set([vKeep.id, created.id]);
    const prevRec = (aliceSafe.core.inner.data.record("lock", "ws") as Record<string, unknown>) ?? {};
    aliceSafe.core.inner.data.put("lock", "ws", {
      ...prevRec,
      chain: wsLock,
      head: { seq: wsLock[0]!.seq, hash: entryHash(wsLock[0]!), genesis: entryHash(wsLock[0]!) },
    });
    const putsBefore = stSafe.putVaultsCount;
    stSafe.latestPosted.length = 0;
    stSafe.setOffline(false);
    await aliceSafe.sync();
    assert.equal(stSafe.putVaultsCount, putsBefore, "spread must not PUT non-safe-mode unpublished v2 after safe mode turns on");
    assert.ok(stSafe.latestPosted.length > 0, "POST /vault/vaults/latest must fire for omitted confirmed control vault");
    assert.equal(
      stSafe.latestPosted.some((b) => b.some((v) => v.id === vKeep.id && v.seq === 0)),
      true,
      "confirmed control vault must still reconcile via POST /vault/vaults/latest",
    );
    assert.equal(
      stSafe.latestPosted.some((b) => b.some((v) => v.id === created.id && v.seq === 1)),
      false,
      "askLatest must not transmit non-safe-mode unpublished v2 after safe mode turns on",
    );
  } finally {
    aliceSafe.core.close();
    bobSafe.core.close();
  }

  // 4. P1 #1 + P1 #3 E2E: `GET /vault/boxes` `incomplete: ["bob"]` fails closed even when `chains.bob` is present,
  //    and stays sticky fail-closed across an unrelated rotation after `incomplete` clears!
  const stInc = sharedStation({
    safeMode: false,
    roles: { alice: "owner", bob: "member" },
    chains: { alice: aliceChain, bob: bobChainA },
    incomplete: ["bob"],
  });
  const aliceInc = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, personalSeed: alicePSeed, st: stInc, wsMembers, safeMode: false, personalChain: aliceChain });
  try {
    await aliceInc.ask("vault.setup", {});
    await aliceInc.sync();
    assert.ok((vaultsView(aliceInc.core.inner, "ws") as any).memberConflicts?.bob, "incomplete: ['bob'] must fail closed");
    const err1 = await aliceInc.askErr("vault.create", { name: "IncBlocked1", scope: "workspace", members: ["alice", "bob"] });
    assert.equal(err1.code, "vault_member_conflict");
    // Station drops `incomplete` and emits an unrelated B -> C rotation (not proving unseen >32nd root):
    stInc.opts.incomplete = [];
    stInc.opts.chains!.bob = bobChainC;
    stInc.opts.superseded = { bob: [bobChainB] };
    await aliceInc.sync();
    assert.ok((vaultsView(aliceInc.core.inner, "ws") as any).memberConflicts?.bob, "sticky incomplete conflict must not auto-clear on unrelated rotation");
    const err2 = await aliceInc.askErr("vault.create", { name: "IncBlocked2", scope: "workspace", members: ["alice", "bob"] });
    assert.equal(err2.code, "vault_member_conflict");
  } finally {
    aliceInc.core.close();
  }
});

test("Round 7 E2E: P1 #1 handover gate + takeHanded genesis, P1 #4 immediate boxes apply, P1 #5 holds/missing-genesis fail-closed, P1 #6 confirmMemberLock RPC", async () => {
  const aliceDev = "a7".repeat(32);
  const aliceNewDev = "a8".repeat(32);
  const bobDev = "b7".repeat(32);
  const eveDev = "e7".repeat(32);
  const aliceSeed = fill(181), alicePSeed = fill(191);
  const aliceNewSeed = fill(184), aliceNewPSeed = fill(194);
  const bobSeed = fill(182), bobPSeed = fill(192);
  const eveSeed = fill(183), evePSeed = fill(193);
  const aliceKey = edKey(aliceSeed), aliceNewKey = edKey(aliceNewSeed), bobKey = edKey(bobSeed), eveKey = edKey(eveSeed);
  const aliceChain = makePersonalChain("alice", aliceDev, alicePSeed, aliceKey.id, 1000);
  const bobChainA = makePersonalChain("bob", bobDev, bobPSeed, bobKey.id, 1000);
  const rootBobA = entryHash(bobChainA[0]!);
  const bobChainB = makePersonalChain("bob", bobDev, bobPSeed, bobKey.id, 2000, [rootBobA]);
  const rootBobB = entryHash(bobChainB[0]!);
  const bobChainC = makePersonalChain("bob", bobDev, bobPSeed, bobKey.id, 3000, [rootBobB]);
  const rootBobC = entryHash(bobChainC[0]!);
  const eveChain = makePersonalChain("bob", eveDev, evePSeed, eveKey.id, 1500);
  const wsMembers = [
    { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "bob", email: "bob@x.com", name: "Bob", role: "member" },
  ];

  // 1. P1 #1: handoverForApproved gates unpublished vaults through mayPublish and stamps `genesis`;
  //    takeHanded rejects missing `genesis` and records `unpublishedGenesis` when present!
  const stHand = sharedStation({
    safeMode: false,
    roles: { alice: "owner", bob: "member" },
    chains: { alice: aliceChain, bob: bobChainA },
  });
  const aliceH = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, personalSeed: alicePSeed, st: stHand, wsMembers, safeMode: false, personalChain: aliceChain });
  const bobH = await makeMemberDevice({ sub: "bob", email: "bob@x.com", devId: bobDev, signerSeed: bobSeed, personalSeed: bobPSeed, st: stHand, wsMembers, safeMode: false, personalChain: bobChainA });
  const alicePeer = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceNewDev, signerSeed: aliceNewSeed, personalSeed: aliceNewPSeed, st: stHand, wsMembers, safeMode: false, personalChain: aliceChain });
  try {
    const setupH = await aliceH.ask("vault.setup", {});
    await bobH.ask("vault.setup", {});
    await aliceH.sync();
    // Alice's confirmed personal vault `vOk` and shared vault `vConf`, then go offline and add Bob to `vConf` (unpublished seq=1).
    const vOk = { id: setupH.made };
    const vConf = await aliceH.ask("vault.create", { name: "HandConf", scope: "workspace", members: ["alice"] });
    stHand.setOffline(true);
    await aliceH.ask("vault.addMember", { vault: vConf.id, sub: "bob" });
    // Bob enters conflict before reconnect, then Alice syncs (so Bob is conflicted locally while vConf seq=1 is unpublished):
    delete stHand.opts.chains!.bob;
    stHand.opts.conflicts = { bob: [bobChainA, eveChain] };
    stHand.setOffline(false);
    await aliceH.sync();
    // Add `aliceNewDev` to Alice's personal chain so handover can wrap keys for it:
    const aliceNewBoxCert: BoxCert = sign(
      { v: 1 as const, ws: "ws", device: aliceNewDev, box: boxPublic(fill(205)), at: 2000 },
      TAG.box,
      aliceNewKey,
    );
    const rootAlice0 = entryHash(aliceChain[0]!);
    const aliceChain2 = [
      ...aliceChain,
      lockEntry(
        next("person:alice", { seq: 0, hash: rootAlice0, genesis: rootAlice0 }, 1500, "device", {
          key: edKey(aliceNewPSeed).id, id: aliceNewDev, label: "alice-new", sign_key: aliceNewKey.id,
        }),
        edKey(alicePSeed),
      ),
    ];
    aliceH.core.inner.data.put("personal-lock", "alice", {
      chain: aliceChain2,
      head: { seq: 1, hash: entryHash(aliceChain2[1]!), genesis: rootAlice0 },
    });
    alicePeer.core.inner.data.put("personal-lock", "alice", {
      chain: aliceChain2,
      head: { seq: 1, hash: entryHash(aliceChain2[1]!), genesis: rootAlice0 },
    });
    const boxPriv = aliceH.host.secure.get(BOX_KEY)!.value;
    const handed = await Effect.runPromise(handoverForApproved(aliceH.core.inner, {
      device: aliceNewDev,
      signKey: aliceNewKey.id,
      subs: ["alice"],
      workspaces: ["ws"],
      boxCerts: { ws: aliceNewBoxCert },
      boxPriv,
      chains: { alice: aliceChain2 },
    }));
    const handedIds = new Set(handed.map((x) => x.vault?.id).filter(Boolean));
    assert.equal(handedIds.has(vConf.id), false, "handover MUST NOT transmit unpublished vault for conflicted Bob");
    assert.equal(handedIds.has(vOk.id), true, "handover MUST transmit valid vault");
    const okEntry = handed.find((x) => x.vault?.id === vOk.id)!;
    assert.equal(typeof okEntry.genesis, "string", "handover MUST stamp signing genesis on handed vault");

    // On receiving peer: missing `genesis` MUST NOT adopt `vault`; valid `genesis` adopts AND records `unpublishedGenesis`!
    const withoutGenesis = [{ ws: okEntry.ws, cert: okEntry.cert, vault: okEntry.vault }];
    takeHanded(alicePeer.core.inner, withoutGenesis);
    const peerHeldMissing = alicePeer.core.inner.data.record("vault", "ws") as Record<string, any> | null;
    assert.equal(peerHeldMissing?.vaults?.[vOk.id], undefined, "takeHanded must ignore vault missing genesis");
    assert.equal(peerHeldMissing?.later?.[vOk.id], undefined, "takeHanded must not stage vault missing genesis");

    takeHanded(alicePeer.core.inner, [okEntry]);
    const peerHeldOk = alicePeer.core.inner.data.record("vault", "ws") as Record<string, any> | null;
    const adopted = peerHeldOk?.vaults?.[vOk.id] ?? peerHeldOk?.later?.[vOk.id];
    assert.ok(adopted, "takeHanded must adopt handed vault carrying valid genesis");
    assert.equal(peerHeldOk?.unpublishedGenesis?.[vOk.id]?.genesis, okEntry.genesis, "takeHanded must record unpublishedGenesis");
  } finally {
    aliceH.core.close();
    bobH.core.close();
    alicePeer.core.close();
  }

  // 2. P1 #4: `GET /vault/boxes` applies member state & conflicts IMMEDIATELY, before `GET /vault/asks` finishes!
  const stImm = sharedStation({
    safeMode: false,
    roles: { alice: "owner", bob: "member" },
    chains: { alice: aliceChain, bob: bobChainA },
  });
  let holdAsks = false;
  let asksArrived!: () => void;
  let asksArrivedP = new Promise<void>((r) => { asksArrived = r; });
  let releaseAsks!: () => void;
  let releaseAsksP = new Promise<void>((r) => { releaseAsks = r; });
  const immWire = (host: FakeHost): StationWire => {
    const real = new HostWire(host);
    return {
      request: (station, head, body, wrote, guard) => {
        if (holdAsks && head.method === "GET" && head.path.includes("/vault/asks")) {
          asksArrived();
          return Effect.promise(() => releaseAsksP).pipe(
            Effect.flatMap(() => real.request(station, head, body, wrote, guard)),
          );
        }
        return real.request(station, head, body, wrote, guard);
      },
    };
  };
  const aliceImm = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, personalSeed: alicePSeed, st: stImm, wsMembers, safeMode: false, personalChain: aliceChain, wire: immWire });
  const bobImm = await makeMemberDevice({ sub: "bob", email: "bob@x.com", devId: bobDev, signerSeed: bobSeed, personalSeed: bobPSeed, st: stImm, wsMembers, safeMode: false, personalChain: bobChainA });
  try {
    await aliceImm.ask("vault.setup", {});
    await bobImm.ask("vault.setup", {});
    await aliceImm.sync();
    // Flip Bob into conflict on station, and pause `GET /vault/asks` right after `GET /vault/boxes` returns:
    delete stImm.opts.chains!.bob;
    stImm.opts.conflicts = { bob: [bobChainA, eveChain] };
    holdAsks = true;
    const syncPromise = aliceImm.sync();
    await asksArrivedP;
    // While `GET /vault/asks` is STILL blocked, `GET /vault/boxes` MUST already have applied Bob's conflict!
    const immView = vaultsView(aliceImm.core.inner, "ws") as any;
    assert.ok(immView.memberConflicts?.bob, "boxes conflict must be applied BEFORE GET /vault/asks finishes");
    const immErr = await aliceImm.askErr("vault.create", { name: "MidSyncBlocked", scope: "workspace", members: ["alice", "bob"] });
    assert.equal(immErr.code, "vault_member_conflict", "vault.create must be blocked mid-sync right after GET /vault/boxes");
    holdAsks = false;
    releaseAsks();
    await syncPromise;
  } finally {
    aliceImm.core.close();
    bobImm.core.close();
  }

  // 3. P1 #5: Missing `unpublishedGenesis` fails closed in BOTH `spread` and `askLatest`!
  const stMiss = sharedStation({
    safeMode: false,
    roles: { alice: "owner", bob: "member" },
    chains: { alice: aliceChain, bob: bobChainA },
  });
  const aliceMiss = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, personalSeed: alicePSeed, st: stMiss, wsMembers, safeMode: false, personalChain: aliceChain });
  const bobMiss = await makeMemberDevice({ sub: "bob", email: "bob@x.com", devId: bobDev, signerSeed: bobSeed, personalSeed: bobPSeed, st: stMiss, wsMembers, safeMode: false, personalChain: bobChainA });
  try {
    const setupMiss = await aliceMiss.ask("vault.setup", {});
    await bobMiss.ask("vault.setup", {});
    await aliceMiss.sync();
    const vKeep = { id: setupMiss.made };
    const vMiss = await aliceMiss.ask("vault.create", { name: "MissGen", scope: "workspace", members: ["alice"] });
    stMiss.setOffline(true);
    await aliceMiss.ask("vault.addMember", { vault: vMiss.id, sub: "bob" });
    // Strip `unpublishedGenesis` to simulate missing metadata on an unpublished local envelope:
    const rawMiss = structuredClone(aliceMiss.core.inner.data.record("vault", "ws") as Record<string, any>);
    delete rawMiss.unpublishedGenesis;
    aliceMiss.core.inner.data.put("vault", "ws", rawMiss);
    stMiss.opts.omitVaultIds = new Set([vKeep.id, vMiss.id]);
    stMiss.latestPosted.length = 0;
    const putsBefore = stMiss.putVaultsCount;
    stMiss.setOffline(false);
    await aliceMiss.sync();
    assert.equal(stMiss.putVaultsCount, putsBefore, "spread must fail closed when unpublishedGenesis is missing");
    assert.ok(stMiss.latestPosted.length > 0, "POST /vault/vaults/latest must fire for control vault");
    assert.equal(
      stMiss.latestPosted.some((b) => b.some((v) => v.id === vMiss.id && v.seq === 1)),
      false,
      "askLatest must fail closed when unpublishedGenesis is missing",
    );
  } finally {
    aliceMiss.core.close();
    bobMiss.core.close();
  }

  // 4. P1 #6 E2E: `vault.confirmMemberLock` recovers a continuing member from an opaque conflict after out-of-band
  //    lock-code confirmation!
  const stConf = sharedStation({
    safeMode: false,
    roles: { alice: "owner", bob: "member" },
    chains: { alice: aliceChain, bob: bobChainA },
    incomplete: ["bob"],
  });
  const aliceC = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, personalSeed: alicePSeed, st: stConf, wsMembers, safeMode: false, personalChain: aliceChain });
  const bobC = await makeMemberDevice({ sub: "bob", email: "bob@x.com", devId: bobDev, signerSeed: bobSeed, personalSeed: bobPSeed, st: stConf, wsMembers, safeMode: false, personalChain: bobChainC });
  try {
    await aliceC.ask("vault.setup", {});
    await bobC.ask("vault.setup", {});
    await aliceC.sync();
    const v1 = vaultsView(aliceC.core.inner, "ws") as any;
    assert.equal(v1.memberConflicts?.bob?.opaque, true);
    assert.equal(v1.memberConflicts?.bob?.confirmGenesis, undefined, "no confirm candidate while station still reports incomplete");

    // Station clears `incomplete` and converges on `bobChainC`:
    stConf.opts.incomplete = [];
    stConf.opts.chains!.bob = bobChainC;
    await aliceC.sync();
    const v2 = vaultsView(aliceC.core.inner, "ws") as any;
    assert.equal(v2.memberConflicts?.bob?.opaque, true, "opaque conflict remains blocked until confirmed");
    assert.equal(v2.memberConflicts?.bob?.confirmGenesis, rootBobC);
    assert.equal(typeof v2.memberConflicts?.bob?.confirmLockCode, "string");
    assert.equal(typeof v2.memberConflicts?.bob?.confirmLockCodeDigest, "string");

    // Wrong digest rejects:
    const badConfirm = await aliceC.askErr("vault.confirmMemberLock", {
      sub: "bob",
      genesis: rootBobC,
      lockCodeDigest: "00".repeat(32),
    });
    assert.equal(badConfirm.code, "vault_member_conflict");

    // Correct out-of-band confirmation unblocks Bob and allows creating a shared vault with Bob:
    await aliceC.ask("vault.confirmMemberLock", {
      sub: "bob",
      genesis: rootBobC,
      lockCodeDigest: v2.memberConflicts.bob.confirmLockCodeDigest,
    });
    const v3 = vaultsView(aliceC.core.inner, "ws") as any;
    assert.equal(v3.memberConflicts?.bob, undefined, "confirmMemberLock must clear opaque conflict");
    const shared = await aliceC.ask("vault.create", { name: "RecoveredShared", scope: "workspace", members: ["alice", "bob"] });
    assert.ok(shared.id, "sharing with Bob succeeds after explicit lock-code confirmation");
  } finally {
    aliceC.core.close();
    bobC.core.close();
  }
});
