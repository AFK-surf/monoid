// A workspace's vault where the workspace is not in security mode (src/cloud/vault-lock.ts, Cloud `vaultLock`): its
// members' own locks as one lock of no chain (`genesis` ""), so that a vault is always encrypted and kept by its person's
// own devices; of a person's multiple logs, only an authorized `supersedes` edge drops an older root (unattested
// multi-root conflicts fail closed and are reported in `personalVaultConflicts` / `GET /vault/boxes` `conflicts`); its
// devices let in by their own proof alone; a secret to keep for someone whose own lock is not heard here yet waiting,
// sealed to their device as it comes; turned down from their app before any vault.
import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Entry, LockRefusal, admit, endpointBytes, entryHash, genesis as makeGenesis, memberWithEmail, signedBytes as lockBytes } from "../../shared/lock.ts";
import { personalVaultChains, personalVaultConflicts, personalVaultIncomplete, personalVaultLock, personalVaultSuperseded } from "../src/cloud/vault-lock.ts";
import { Cloud, personChainsOf, seenDevicesOf, writeState } from "../src/cloud/state.ts";
import { routes as requestRoutes } from "../src/api/routes/vault-requests.ts";
import { routes as vaultRoutes } from "../src/api/routes/vault.ts";
import { type BoxCert, type Deny, type Grant, type Item, type Sig, type Vault, TAG, certOk, grantContext, keyContext, newBoxPair, openSeal, saveContext, seal, signedBytes } from "../src/vault/crypto.ts";
import { PlainStore } from "../src/vault/plain.ts";
import { Secrets } from "../src/vault/secrets.ts";
import { VaultStore } from "../src/vault/store.ts";
import { vaultTools } from "../src/vault/tool.ts";
import { STILLFAIL_SURFACE } from "../src/store/store.ts";
import { withoutUseReader } from "./vault-no-reader.ts";

const WS = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const VAULT = "v_01HZZZZZZZZZZZZZZZZZZZZZZZ";

function ed() {
  const key = generateKeyPairSync("ed25519").privateKey;
  const hex = Buffer.from(createPublicKey(key).export({ format: "jwk" }).x as string, "base64url").toString("hex");
  return { hex, id: `ed25519:${hex}`, sign: (bytes: Buffer | Uint8Array) => nodeSign(null, bytes, key).toString("hex") };
}
type Key = ReturnType<typeof ed>;
const fill = (b: number, n = 32) => new Uint8Array(n).fill(b);
const tick = () => new Promise((r) => setImmediate(r));
const signed = <T extends Record<string, unknown>>(o: T, tag: string, key: Key): T & { sig: Sig } => ({ ...o, sig: { key: key.id, alg: "Ed25519", sig: key.sign(signedBytes(o, tag)) } });

/// A person's own lock begun by one app device: its log's key (`log`), its endpoint's base key (`base`), the signer it
/// signs the workspace's things with (`signer`), its box key.
function person(sub: string, at = 1000) {
  const p = { sub, log: ed(), base: ed(), signer: ed(), box: newBoxPair() };
  const e = { v: 1, ws: `person:${sub}`, seq: 0, prev: null, at, kind: "genesis", body: { sub, device: { key: p.log.id, id: p.base.hex, label: sub, sign_key: p.signer.id } } } as Omit<Entry, "sig">;
  const chain = [{ ...e, sig: { key: p.log.id, alg: "Ed25519" as const, sig: p.log.sign(lockBytes(entryHash(e as Entry))) } } as Entry];
  return { ...p, chain, genesis: entryHash(chain[0]!), cert: (boxAt = 1000): BoxCert => signed({ v: 1 as const, ws: WS, device: p.base.hex, box: p.box.pub, at: boxAt }, TAG.box, p.signer) };
}
type Person = ReturnType<typeof person>;

/// What the lock is made of, held here: the logs (by genesis), the members known, each with the version that moves as
/// it changes.
function sources(logs: Person[], emails: Record<string, string>) {
  let chainsVer = 0, membersVer = 0;
  const chains = new Map(logs.map((p) => [p.genesis, p.chain as unknown[]]));
  const known = new Map(Object.entries(emails));
  return {
    chains: { version: () => chainsVer, every: () => [...chains] as [string, unknown[]][] },
    members: { version: () => membersVer, members: () => known },
    add: (p: Person) => (chains.set(p.genesis, p.chain), chainsVer++),
    know: (sub: string, email: string) => (known.set(sub, email), membersVer++),
  };
}
const okCert = (l: ReturnType<typeof personalVaultLock>, c: BoxCert) => certOk(l, c) === null;
/// What a store keeps, as the vault's lock is made of it (vault/module.ts `held`).
const heldBy = (v: VaultStore) => ({ version: () => v.version(), vaults: (w: string) => v.vaults(w), boxes: (w: string) => v.boxes(w), certOk: okCert });
const held = (vaults: Vault[] = [], boxes: BoxCert[] = []) => ({ version: () => vaults.length * 1000 + boxes.length, vaults: () => vaults, boxes: () => boxes, certOk: okCert });

test("a workspace not in security mode: its vault's lock is its members' own, of no chain, the same object while nothing it is made of changes", () => {
  const alice = person("alice");
  const s = sources([alice], { alice: "alice@x.com", bob: "bob@x.com" });
  const owner = {};
  const lock = personalVaultLock(owner, WS, s);
  assert.deepEqual([lock.ws, lock.genesis, lock.head, lock.seq, lock.disabled], [WS, "", "", 0, false]);
  assert.deepEqual(lock.devices.get(alice.base.hex), { id: alice.base.hex, sub: "alice", kind: "app", label: "alice", sign_key: alice.signer.id, own: true });
  assert.deepEqual(lock.signKeys.get(alice.base.hex), [alice.signer.id]);
  // Every member known here is one of it, whoever has a lock of their own yet: bob with no device.
  assert.equal(memberWithEmail(lock, "bob@x.com")?.sub, "bob");
  assert.deepEqual([...lock.devices.values()].map((d) => d.sub), ["alice"]);
  assert.equal(personalVaultLock(owner, WS, s), lock, "the same object: GET /vault/requests reads a change by it");
  const bob = person("bob");
  s.add(bob);
  const after = personalVaultLock(owner, WS, s);
  assert.notEqual(after, lock);
  assert.equal(after.devices.get(bob.base.hex)?.sub, "bob");
});

test("of a person's two unsuperseded logs, neither is chosen (fails closed with conflict) regardless of vaults, box certificates, or timestamps", () => {
  const first = person("alice", 1000);
  const later = { ...person("alice", 2000) };
  const s = sources([first, later], { alice: "alice@x.com" });
  const devicesOf = (l: ReturnType<typeof personalVaultLock>) => [...l.devices.keys()];
  // Neither supersedes the other: fails closed (`devices` empty, `alice` reported in conflicts with both candidate chains).
  assert.deepEqual(devicesOf(personalVaultLock({}, WS, s)), []);
  assert.deepEqual(
    (personalVaultConflicts(WS, s).alice ?? []).map((c) => entryHash(c[0] as Entry)),
    [first.genesis, later.genesis].sort(),
  );
  assert.equal(personalVaultChains(WS, s).alice, undefined);
  // Box certificates and vaults do NOT override an unattested root conflict.
  assert.deepEqual(devicesOf(personalVaultLock({}, WS, s, held([], [first.cert()]))), []);
  const vault: Vault = signed(
    { v: 1 as const, ws: WS, id: VAULT, seq: 0, owner: "alice", name: "Personal", members: ["alice"], epoch: 0, keys: [{ cert: first.cert(), wrapped: seal(first.box.pub, fill(4), keyContext(WS, VAULT, 0)) }], at: 1000 },
    TAG.vault, first.signer,
  );
  assert.deepEqual(devicesOf(personalVaultLock({}, WS, s, held([vault], [later.cert(3000)]))), []);
  assert.deepEqual(
    (personalVaultConflicts(WS, s, held([vault], [later.cert(3000)])).alice ?? []).map((c) => entryHash(c[0] as Entry)),
    [first.genesis, later.genesis].sort(),
  );
});

test("its devices let in by their own proof alone: a person's app device on their own lock; another's, a key not on it, or a proof that does not hold, not", () => {
  const alice = person("alice"), bob = person("bob");
  const lock = personalVaultLock({}, WS, sources([alice, bob], { alice: "alice@x.com", bob: "bob@x.com" }));
  const proof = (p: Person, endpoint: string) => p.base.sign(endpointBytes(WS, endpoint));
  const endpoint = ed().hex;
  assert.equal(admit(lock, { sub: "alice", endpoint, base: alice.base.hex, proof: proof(alice, endpoint) }, 0).device.id, alice.base.hex);
  assert.equal(admit(lock, { sub: "alice", endpoint: alice.base.hex }, 0).role, "member");
  assert.throws(() => admit(lock, { sub: "bob", endpoint, base: alice.base.hex, proof: proof(alice, endpoint) }, 0), LockRefusal);
  assert.throws(() => admit(lock, { sub: "alice", endpoint, base: alice.base.hex, proof: proof(bob, endpoint) }, 0), /invalid lock device proof/);
  assert.throws(() => admit(lock, { sub: "alice", endpoint: ed().hex }, 0), LockRefusal);
});

test("a station in no workspace has no vault lock; one in a workspace not in security mode has its members' own, named by who came and who asked", async () => {
  const empty = mkdtempSync(join(tmpdir(), "vault-lock-none-"));
  const data = mkdtempSync(join(tmpdir(), "vault-lock-"));
  try {
    assert.equal(new Cloud(empty, false).vaultLock(null), null);
    writeState(data, { origin: "https://stillfail.test", station: "st", workspace: WS, workspace_name: "W", name: "studio", relay_url: "", relay_urls: [], grant_keys: { keys: [] }, peers: [], revocations: [] } as never);
    const c = new Cloud(data, false);
    const alice = person("alice");
    personChainsOf(c).keep(alice.genesis, alice.chain, WS);
    seenDevicesOf(c).remember(WS, "bob", "bob@x.com");
    const lock = c.vaultLock(WS)!;
    assert.equal(lock.genesis, "");
    assert.equal(lock.devices.get(alice.base.hex)?.sub, "alice");
    assert.equal(memberWithEmail(lock, "bob@x.com")?.sub, "bob");
    assert.equal(c.vaultLock(null), lock, "the home workspace's by null, the same object");
    // (the logs and devices written off the thread first: removed while one is written, the directory is not empty)
    await Promise.all([personChainsOf(c).written(), seenDevicesOf(c).written()]);
    c.close();
  } finally {
    rmSync(empty, { recursive: true, force: true });
    rmSync(data, { recursive: true, force: true });
  }
});

function harness(lock: () => ReturnType<typeof personalVaultLock>) {
  const db = new DatabaseSync(":memory:");
  const vaults = new VaultStore(db);
  const plain = new PlainStore(db);
  const notified: [string, string][] = [];
  const cards: { text: string; card: unknown }[] = [];
  const hub = {
    store: {
      getSession: (k: string) => (k === "s1" ? { key: "s1", ws: null, workspace: "/tmp", archivedAt: null } : null),
      starter: () => "alice@x.com",
      participants: (k: string) => new Map(k === "s1" ? [["s1", ["alice@x.com"]]] : []),
      latestThread: () => ({ connect: "c", thread: { id: 1, channel: "CHAT", threadTs: "1.0", surface: STILLFAIL_SURFACE } }),
      sessionThreadById: () => ({ connect: "c", thread: { id: 1, channel: "CHAT", threadTs: "1.0", surface: STILLFAIL_SURFACE } }),
      withdrawCard: () => true,
      restateCard: () => true,
      insertMessage: (m: { text: string; card: unknown }) => (cards.push({ text: m.text, card: m.card }), [cards.length]),
      pendingCardHeader: () => (cards.length === 0 ? null : [{ ts: String(cards.length) }, cards.at(-1)!.card]),
      subscribe: () => () => {},
    },
    chat: () => ({ post: async () => String(cards.length + 1) }),
    shared: () => {},
    notify: (k: string, text: string) => notified.push([k, text]),
  };
  const dir = mkdtempSync(join(tmpdir(), "vault-personal-"));
  const secrets = new Secrets({ db: withoutUseReader(db), vaults, plain, home: () => WS, hub: hub as never, data: dir, lock: () => lock(), now: () => 1_000_000 });
  return { db, vaults, plain, secrets, dir };
}

test("a secret to keep for someone whose own lock is not heard here yet: their vault 'off', the request waiting sealed to nothing, sealed to their device as its certificate comes; nothing written to the plain library", async () => {
  const alice = person("alice");
  const s = sources([], { alice: "alice@x.com" });
  const owner = {};
  const h = harness(() => personalVaultLock(owner, WS, s, heldBy(h.vaults)));
  try {
    assert.equal(h.secrets.status("s1"), "off", "secret_list tells the agent their vault is not turned on");
    void h.secrets.save("s1", { name: "GitHub", kind: "token", reason: "ci", value: "ghp_x", cwd: h.dir });
    await tick();
    const pending = () => h.secrets.pending(WS, personalVaultLock(owner, WS, s, heldBy(h.vaults)), { sub: "alice", email: "alice@x.com" });
    let [r] = pending();
    assert.deepEqual([r?.vault, r?.sealed, r?.box !== ""], ["", [], true]);
    assert.equal(h.plain.items(WS, "alice@x.com").length, 0);
    // Their app turns the vault on: its own lock heard here, its certificate published by the device itself.
    s.add(alice);
    const put = vaultRoutes({ vaults: h.vaults, lock: () => personalVaultLock(owner, WS, s, heldBy(h.vaults)), boxed: (l, c) => h.secrets.boxed(l, c) })
      .find((x) => x.method === "PUT" && x.pattern.test("/vault/boxes"))!;
    const viewer = { sub: "alice", workspace: WS, email: "alice@x.com", name: "Alice", role: "member", device: alice.base.hex };
    const answer = await put.handle({ method: "PUT", path: "/vault/boxes", query: [], headers: {}, body: Buffer.from(JSON.stringify(alice.cert())), viewer, lang: "en" } as never, []);
    assert.equal(answer.status, 200);
    [r] = pending();
    assert.deepEqual(JSON.parse(Buffer.from(openSeal(alice.box.priv, r!.sealed!.find((x) => x.box === alice.box.pub)!.secret, saveContext(WS, r!.id))).toString()), { value: "ghp_x" });
    // Someone else's device publishes nothing for them.
    const bob = person("bob");
    s.add(bob);
    const theirs = await put.handle({ method: "PUT", path: "/vault/boxes", query: [], headers: {}, body: Buffer.from(JSON.stringify(alice.cert(2000))), viewer: { ...viewer, sub: "bob", device: bob.base.hex }, lang: "en" } as never, []);
    assert.equal(theirs.status, 403);
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("a secret to keep turned down from the app of whoever it is for, before any lock of theirs is heard: signed by any key of theirs, decided by their credential; not by anyone else's", async () => {
  const s = sources([], { alice: "alice@x.com", bob: "bob@x.com" });
  const owner = {};
  const lock = () => personalVaultLock(owner, WS, s);
  const h = harness(lock);
  try {
    void h.secrets.save("s1", { name: "Slack", kind: "token", reason: "z", value: "xoxb", cwd: h.dir });
    await tick();
    const [r] = h.secrets.pending(WS, lock(), { sub: "alice", email: "alice@x.com" });
    const any = ed();
    const deny = signed({ v: 1 as const, ws: WS, request: r!.id, at: 1000 }, TAG.deny, any);
    const route = requestRoutes({ secrets: h.secrets, plain: h.plain, lock })
      .find((x) => x.method === "POST" && x.pattern.test("/vault/denials"))!;
    const by = (sub: string, email: string) => route.handle({ method: "POST", path: "/vault/denials", query: [], headers: {}, body: Buffer.from(JSON.stringify(deny)), viewer: { sub, email, workspace: WS, device: any.hex }, lang: "en" } as never, []);
    assert.equal((await by("bob", "bob@x.com")).status, 409, "someone else's refusal is not taken");
    assert.equal((await by("alice", "Alice@x.com")).status, 200);
    assert.deepEqual(h.secrets.pending(WS, lock(), { sub: "alice", email: "alice@x.com" }), []);
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("GET /vault/requests where the lock is its members' own: a lock made again while it waits is read again, nobody refused as not admitted", async () => {
  const s = sources([], { bob: "bob@x.com" });
  const owner = {};
  let ready!: () => void;
  const preparing = new Promise<void>((resolve) => { ready = resolve; });
  let first = true;
  const secrets = { preparePending: () => (first ? ((first = false), preparing) : Promise.resolve()), pending: () => [{ id: "theirs" }] };
  const route = requestRoutes({ secrets: secrets as never, plain: {} as never, lock: () => personalVaultLock(owner, WS, s) })
    .find((x) => x.method === "GET" && x.pattern.test("/vault/requests"))!;
  const answer = route.handle({ viewer: { sub: "bob", email: "bob@x.com", workspace: WS, device: ed().hex } } as never, []);
  s.add(person("alice"));
  ready();
  const a = await answer;
  assert.equal(a.status, 200);
  assert.deepEqual(JSON.parse(String(a.body)).requests, [{ id: "theirs" }]);
});

test("non-security mode personalVaultLock preserves member roles and GET /vault/boxes returns chains and roles", async () => {
  const data = mkdtempSync(join(tmpdir(), "vault-lock-roles-"));
  try {
    writeState(data, { origin: "https://stillfail.test", station: "st", workspace: WS, workspace_name: "W", name: "studio", relay_url: "", relay_urls: [], grant_keys: { keys: [] }, peers: [], revocations: [] } as never);
    const c = new Cloud(data, false);
    const alice = person("alice"), bob = person("bob");
    personChainsOf(c).keep(alice.genesis, alice.chain, WS);
    personChainsOf(c).keep(bob.genesis, bob.chain, WS);
    seenDevicesOf(c).saw(1000, { workspace: WS, sub: "alice", email: "alice@x.com", role: "owner" }, alice.base.hex, alice.base.hex, { kind: "app" });
    seenDevicesOf(c).remember(WS, "bob", "bob@x.com", "admin");
    const lock = c.vaultLock(WS)!;
    assert.equal(lock.members.get("alice")?.role, "owner");
    assert.equal(lock.members.get("bob")?.role, "admin");

    const db = new DatabaseSync(":memory:");
    const vaults = new VaultStore(db);
    vaults.putBox(alice.cert());
    const getBoxes = vaultRoutes({ vaults, lock: () => c.vaultLock(WS), chains: (ws) => c.vaultChains(ws) })
      .find((x) => x.method === "GET" && x.pattern.test("/vault/boxes"))!;
    const ans = await getBoxes.handle({ method: "GET", path: "/vault/boxes", query: [], headers: {}, body: Buffer.alloc(0), viewer: { sub: "alice", workspace: WS, email: "alice@x.com", name: "Alice", role: "owner", device: alice.base.hex }, lang: "en" } as never, []);
    assert.equal(ans.status, 200);
    const parsed = JSON.parse(String(ans.body));
    assert.equal(parsed.boxes.length, 1);
    assert.deepEqual(parsed.roles, { alice: "owner", bob: "admin" });
    assert.deepEqual(parsed.chains.alice, alice.chain);
    assert.deepEqual(parsed.chains.bob, bob.chain);
    assert.deepEqual(personalVaultChains(WS, { chains: personChainsOf(c), members: seenDevicesOf(c) }).alice, alice.chain);

    // Role downgrade via mesh hello (`saw`) overrides stale `remember` role in `#viewers`.
    seenDevicesOf(c).saw(2000, { workspace: WS, sub: "bob", email: "bob@x.com", role: "member" }, bob.base.hex, bob.base.hex, { kind: "app" });
    assert.equal(seenDevicesOf(c).roles(WS).get("bob"), "member");
    assert.equal(c.vaultLock(WS)!.members.get("bob")?.role, "member");
    await Promise.all([personChainsOf(c).written(), seenDevicesOf(c).written()]);
    c.close();
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("workspace vault agent tools: secret_use assigns to chat starter member, secret_list reports scope/vaultName, and secret_save defaults to personal vault", async () => {
  const alice = person("alice"), bob = person("bob");
  const roles = new Map([["alice", "owner"], ["bob", "member"]]);
  const s = {
    ...sources([alice, bob], { alice: "alice@x.com", bob: "bob@x.com" }),
  };
  (s.members as any).roles = () => roles;
  const owner = {};
  const db = new DatabaseSync(":memory:");
  const vaults = new VaultStore(db);
  const plain = new PlainStore(db);
  const cards: { text: string; card: any }[] = [];
  const notified: [string, string][] = [];
  const hub = {
    store: {
      getSession: (k: string) => (k === "s-bob" ? { key: "s-bob", ws: null, workspace: "/tmp", archivedAt: null } : null),
      starter: () => "bob@x.com",
      participants: (k: string) => new Map(k === "s-bob" ? [["s-bob", ["bob@x.com"]]] : []),
      latestThread: () => ({ connect: "c", thread: { id: 1, channel: "CHAT", threadTs: "1.0", surface: STILLFAIL_SURFACE } }),
      sessionThreadById: () => ({ connect: "c", thread: { id: 1, channel: "CHAT", threadTs: "1.0", surface: STILLFAIL_SURFACE } }),
      withdrawCard: () => true,
      restateCard: () => true,
      insertMessage: (m: { text: string; card: unknown }) => (cards.push({ text: m.text, card: m.card }), [cards.length]),
      pendingCardHeader: () => (cards.length === 0 ? null : [{ ts: String(cards.length) }, cards.at(-1)!.card]),
      subscribe: () => () => {},
    },
    chat: () => ({ post: async () => String(cards.length + 1) }),
    shared: () => {},
    notify: (k: string, text: string) => notified.push([k, text]),
  };
  const dir = mkdtempSync(join(tmpdir(), "vault-ws-tools-"));
  const getLock = () => personalVaultLock(owner, WS, s, heldBy(vaults));
  const secrets = new Secrets({ db: withoutUseReader(db), vaults, plain, home: () => WS, hub: hub as never, data: dir, lock: () => getLock(), now: () => 1_000_000 });
  const tools = vaultTools(secrets, () => dir);
  const callTool = (name: string, args: Record<string, unknown>) => tools.find((t) => t.name === name)!.run("s-bob", args);
  try {
    vaults.putBox(alice.cert());
    vaults.putBox(bob.cert());

    // secret_save schema must not expose a scope parameter (agents never pre-bind workspace vault).
    const saveSchema = tools.find((t) => t.name === "secret_save")!.inputSchema as { properties: Record<string, unknown> };
    assert.equal("scope" in saveSchema.properties, false);

    // Create a workspace vault owned by Alice with members [Alice, Bob], plus Bob's personal vault.
    const wsVaultId = "v_01HZZZZZZZZZZZZZZZZZZZZZZW";
    const pVaultId = "v_01HZZZZZZZZZZZZZZZZZZZZZZP";
    const wsVault: Vault = signed(
      {
        v: 1 as const, ws: WS, id: wsVaultId, seq: 0, owner: "alice", name: "Team Vault", scope: "workspace" as const,
        members: ["alice", "bob"], epoch: 0,
        keys: [
          { cert: alice.cert(), wrapped: seal(alice.box.pub, fill(1), keyContext(WS, wsVaultId, 0)) },
          { cert: bob.cert(), wrapped: seal(bob.box.pub, fill(1), keyContext(WS, wsVaultId, 0)) },
        ],
        at: 1000,
      },
      TAG.vault, alice.signer,
    );
    const pVault: Vault = signed(
      {
        v: 1 as const, ws: WS, id: pVaultId, seq: 0, owner: "bob", name: "Bob Personal",
        members: ["bob"], epoch: 0,
        keys: [{ cert: bob.cert(), wrapped: seal(bob.box.pub, fill(2), keyContext(WS, pVaultId, 0)) }],
        at: 1000,
      },
      TAG.vault, bob.signer,
    );
    vaults.putVault(wsVault);
    vaults.putVault(pVault);

    const wsItemId = "i_01HZZZZZZZZZZZZZZZZZZZZZZW";
    const pItemId = "i_01HZZZZZZZZZZZZZZZZZZZZZZP";
    const wsItem: Item = signed(
      { v: 1 as const, ws: WS, vault: wsVaultId, id: wsItemId, version: 0, epoch: 0, ct: "A".repeat(48), listing: { name: "Team API Key", kind: "token" as const, modes: ["env" as const], hosts: [] }, at: 1000 },
      TAG.item, alice.signer,
    );
    const pItem: Item = signed(
      { v: 1 as const, ws: WS, vault: pVaultId, id: pItemId, version: 0, epoch: 0, ct: "B".repeat(48), listing: { name: "My Key", kind: "token" as const, modes: ["env" as const], hosts: [] }, at: 1000 },
      TAG.item, bob.signer,
    );
    vaults.putItem(wsItem);
    vaults.putItem(pItem);

    // 1. secret_list reports scope and vaultName.
    const listed = JSON.parse(await callTool("secret_list", {}));
    const teamRow = listed.secrets.find((x: any) => x.item === wsItemId);
    const personalRow = listed.secrets.find((x: any) => x.item === pItemId);
    assert.equal(teamRow.scope, "workspace");
    assert.equal(teamRow.vaultName, "Team Vault");
    assert.equal(personalRow.scope, "personal");
    assert.equal(personalRow.vaultName, "Bob Personal");

    // 2. secret_use from Bob's chat for Alice's workspace vault secret assigns the card to Bob (not Alice), and Bob can approve.
    await callTool("secret_use", { item: "Team API Key", reason: "deploy" });
    assert.equal(cards.at(-1)!.card.assignee, "bob@x.com");
    const [useReq] = secrets.pending(WS, getLock(), { sub: "bob", email: "bob@x.com" });
    assert.equal(useReq?.vault, wsVaultId);
    const grant: Grant = signed(
      {
        v: 1 as const, ws: WS, request: useReq!.id, vault: wsVaultId, item: wsItemId, mode: "env" as const, hosts: [], scope: "once" as const, exp: 2000,
        secret: seal(useReq!.box, Buffer.from(JSON.stringify({ kind: "token", name: "Team API Key", fields: { value: "sec_123" } })), grantContext(WS, useReq!.id)),
        at: 1000,
      },
      TAG.grant, bob.signer,
    );
    assert.equal(secrets.grant(getLock(), "bob", grant), null);

    // 3. secret_save always defaults to Bob's personal vault (never pre-binds workspace vault, even if extra scope arg is passed).
    await callTool("secret_save", { name: "Shared Token", about: "CI token", kind: "token", reason: "shared", value: "tok_shared", scope: "workspace" });
    const [saveReq] = secrets.pending(WS, getLock(), { sub: "bob", email: "bob@x.com" });
    assert.equal(saveReq?.vault, pVaultId);
    assert.equal(saveReq?.save?.shared, undefined);
    assert.equal(saveReq?.save?.vaultName, undefined);
    assert.equal(cards.at(-1)!.card.vault.save.shared, undefined);
    assert.equal(cards.at(-1)!.card.vault.save.vaultName, undefined);
    // Sealed to Bob's own device (so Bob can approve and save to personal or manually pick workspace vault).
    assert.deepEqual(
      JSON.parse(Buffer.from(openSeal(bob.box.priv, saveReq!.sealed!.find((x) => x.box === bob.box.pub)!.secret, saveContext(WS, saveReq!.id))).toString()),
      { value: "tok_shared" },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("non-security mode PUT /vault/vaults: owner/admin creates & copies workspace vault with unseen members; non-admin & security mode stay rejected", async () => {
  const alice = person("alice");
  const bob = person("bob");
  const dave = person("dave");
  const roles = new Map([["alice", "owner"], ["bob", "admin"], ["dave", "member"]]);
  const s = { ...sources([alice, bob, dave], { alice: "alice@x.com", bob: "bob@x.com", dave: "dave@x.com" }) };
  (s.members as any).roles = () => roles;

  const owner = {};
  const db = new DatabaseSync(":memory:");
  const vaults = new VaultStore(db);
  const getLock = () => personalVaultLock(owner, WS, s, heldBy(vaults));
  const routeList = vaultRoutes({ vaults, lock: () => getLock() });
  const putVault = routeList.find((x) => x.method === "PUT" && x.pattern.test("/vault/vaults"))!;
  const getVaults = routeList.find((x) => x.method === "GET" && x.pattern.test("/vault/vaults"))!;
  const viewerOf = (sub: string, role: string, dev: string) => ({ sub, workspace: WS, email: `${sub}@x.com`, name: sub, role, device: dev });

  const lockBefore = getLock();
  assert.equal(lockBefore.members.has("carol"), false, "carol has never connected to this station");

  const wsVaultId = "v_01HZZZZZZZZZZZZZZZZZZZZZZC";
  // 1. Ordinary member (dave) cannot create a workspace vault with unseen members.
  const forgedByMember: Vault = signed(
    {
      v: 1 as const, ws: WS, id: wsVaultId, seq: 0, owner: "dave", name: "Forged", scope: "workspace" as const,
      members: ["dave", "carol"], epoch: 0,
      keys: [{ cert: dave.cert(), wrapped: seal(dave.box.pub, fill(9), keyContext(WS, wsVaultId, 0)) }],
      at: 1000,
    },
    TAG.vault, dave.signer,
  );
  const memberRes = await putVault.handle({
    method: "PUT", path: "/vault/vaults", query: [], headers: {},
    body: Buffer.from(JSON.stringify(forgedByMember)), viewer: viewerOf("dave", "member", dave.base.hex), lang: "en",
  } as never, []);
  assert.equal(memberRes.status, 400);
  assert.equal(JSON.parse(String(memberRes.body)).code, "vault_invalid");

  // 2. Owner (alice) creates workspace vault including unseen member "carol".
  const wsVault0: Vault = signed(
    {
      v: 1 as const, ws: WS, id: wsVaultId, seq: 0, owner: "alice", name: "Team Vault", scope: "workspace" as const,
      members: ["alice", "bob", "carol"], epoch: 0,
      keys: [
        { cert: alice.cert(), wrapped: seal(alice.box.pub, fill(1), keyContext(WS, wsVaultId, 0)) },
        { cert: bob.cert(), wrapped: seal(bob.box.pub, fill(1), keyContext(WS, wsVaultId, 0)) },
      ],
      at: 1000,
    },
    TAG.vault, alice.signer,
  );
  const createRes = await putVault.handle({
    method: "PUT", path: "/vault/vaults", query: [], headers: {},
    body: Buffer.from(JSON.stringify(wsVault0)), viewer: viewerOf("alice", "owner", alice.base.hex), lang: "en",
  } as never, []);
  assert.equal(createRes.status, 200);
  // Original lock object was not mutated.
  assert.equal(lockBefore.members.has("carol"), false);
  // After write, vaults.version() incremented and personalVaultLock refreshes with carol as member while preserving roles.
  const lockAfter = getLock();
  assert.notEqual(lockAfter, lockBefore);
  assert.equal(lockAfter.members.get("carol")?.role, "member");
  assert.equal(lockAfter.members.get("alice")?.role, "owner");
  assert.equal(lockAfter.members.get("bob")?.role, "admin");
  // Carol sees the workspace vault via GET /vault/vaults.
  const carolGet = await getVaults.handle({
    method: "GET", path: "/vault/vaults", query: [], headers: {}, body: Buffer.alloc(0),
    viewer: viewerOf("carol", "member", ed().hex), lang: "en",
  } as never, []);
  assert.equal(carolGet.status, 200);
  assert.deepEqual(JSON.parse(String(carolGet.body)).vaults.map((v: Vault) => v.id), [wsVaultId]);

  // 3. Cross-station ?copy=1 onto a second station that has never seen carol (nor alice) succeeds when signed by admin bob.
  const s2 = { ...sources([bob], { bob: "bob@x.com" }) };
  (s2.members as any).roles = () => new Map([["bob", "admin"]]);
  const owner2 = {};
  const db2 = new DatabaseSync(":memory:");
  const vaults2 = new VaultStore(db2);
  const getLock2 = () => personalVaultLock(owner2, WS, s2, heldBy(vaults2));
  const putVault2 = vaultRoutes({ vaults: vaults2, lock: () => getLock2() }).find((x) => x.method === "PUT" && x.pattern.test("/vault/vaults"))!;
  const wsVault1: Vault = signed(
    {
      v: 1 as const, ws: WS, id: wsVaultId, seq: 1, owner: "alice", name: "Team Vault", scope: "workspace" as const,
      members: ["alice", "bob", "carol"], epoch: 0,
      keys: [{ cert: bob.cert(), wrapped: seal(bob.box.pub, fill(1), keyContext(WS, wsVaultId, 0)) }],
      at: 1005,
    },
    TAG.vault, bob.signer,
  );
  const copyRes = await putVault2.handle({
    method: "PUT", path: "/vault/vaults", query: [["copy", "1"]], headers: {},
    body: Buffer.from(JSON.stringify(wsVault1)), viewer: viewerOf("bob", "admin", bob.base.hex), lang: "en",
  } as never, []);
  assert.equal(copyRes.status, 200);
  assert.equal(getLock2().members.get("carol")?.role, "member");
  assert.equal(getLock2().members.get("bob")?.role, "admin");

  // 4. Keys sealed to an unauthenticated device (carol's unknown device) are still rejected.
  const carol = person("carol");
  const badKeyVault: Vault = signed(
    {
      v: 1 as const, ws: WS, id: wsVaultId, seq: 1, owner: "alice", name: "Team Vault", scope: "workspace" as const,
      members: ["alice", "bob", "carol"], epoch: 0,
      keys: [
        { cert: alice.cert(), wrapped: seal(alice.box.pub, fill(1), keyContext(WS, wsVaultId, 0)) },
        { cert: carol.cert(), wrapped: seal(carol.box.pub, fill(1), keyContext(WS, wsVaultId, 0)) },
      ],
      at: 1006,
    },
    TAG.vault, alice.signer,
  );
  const badKeyRes = await putVault.handle({
    method: "PUT", path: "/vault/vaults", query: [], headers: {},
    body: Buffer.from(JSON.stringify(badKeyVault)), viewer: viewerOf("alice", "owner", alice.base.hex), lang: "en",
  } as never, []);
  assert.equal(badKeyRes.status, 400);
  assert.equal(JSON.parse(String(badKeyRes.body)).code, "vault_invalid");

  // 5. Security mode (l.genesis !== ""): unseen member is STILL strictly rejected with "member carol is not in the lock".
  const gEntry: Omit<Entry, "sig"> = {
    v: 1, ws: WS, seq: 0, prev: null, at: 1000, kind: "genesis",
    body: {
      ws: WS, owner: "alice", origins: ["https://app.still.fail"], rp_id: "still.fail", cloud_keys: { keys: [] },
      members: [{ sub: "alice", email: "alice@x.com", role: "owner" }],
      devices: [{ id: alice.base.hex, sub: "alice", kind: "app", label: "alice", sign_key: alice.signer.id }],
      passkeys: [], stations: [], gateways: [],
    },
  };
  const safeGenesis: Entry = { ...gEntry, sig: { key: alice.signer.id, alg: "Ed25519", sig: alice.signer.sign(lockBytes(entryHash(gEntry as Entry))) } };
  const safeLock = makeGenesis(safeGenesis);
  assert.notEqual(safeLock.genesis, "");
  const safeDb = new DatabaseSync(":memory:");
  const safeVaults = new VaultStore(safeDb);
  const safePut = vaultRoutes({ vaults: safeVaults, lock: () => safeLock }).find((x) => x.method === "PUT" && x.pattern.test("/vault/vaults"))!;
  const safeWsVault: Vault = signed(
    {
      v: 1 as const, ws: WS, id: wsVaultId, seq: 0, owner: "alice", name: "Safe Team", scope: "workspace" as const,
      members: ["alice", "carol"], epoch: 0,
      keys: [{ cert: alice.cert(), wrapped: seal(alice.box.pub, fill(1), keyContext(WS, wsVaultId, 0)) }],
      at: 1000,
    },
    TAG.vault, alice.signer,
  );
  const safeRes = await safePut.handle({
    method: "PUT", path: "/vault/vaults", query: [], headers: {},
    body: Buffer.from(JSON.stringify(safeWsVault)), viewer: viewerOf("alice", "owner", alice.base.hex), lang: "en",
  } as never, []);
  assert.equal(safeRes.status, 400);
  assert.match(JSON.parse(String(safeRes.body)).error, /member carol is not in the lock/);
});

test("Round 4: >32 roots overflow fails closed as conflict, GET /vault/boxes emits superseded witness chains, and cross-sub duplicate device IDs use sorted-sub first-wins", async () => {
  // 1. P1 #6: 33 distinct valid roots for alice — even when roots 0..31 form a linear supersedes chain to root 31,
  //    overflowing PERSON_CHAIN_CANDIDATES_MAX (32) MUST fail closed as an explicit conflict (never a false singleton)!
  const logKey = ed();
  const baseKey = ed();
  const signerKey = ed();
  const mkRoot = (at: number, supersedes?: string[]): Entry => {
    const raw: Omit<Entry, "sig"> = {
      v: 1, ws: "person:alice", seq: 0, prev: null, at, kind: "genesis",
      body: {
        sub: "alice",
        device: {
          key: logKey.id, id: baseKey.hex, label: `r-${at}`, sign_key: signerKey.id,
          ...(supersedes ? { supersedes } : {}),
        },
      },
    };
    return { ...raw, sig: { key: logKey.id, alg: "Ed25519", sig: logKey.sign(lockBytes(entryHash(raw as Entry))) } };
  };
  const linear33: Entry[][] = [];
  let prevHash: string | undefined = undefined;
  for (let i = 0; i < 33; i++) {
    const e = mkRoot(1000 + i, prevHash ? [prevHash] : undefined);
    linear33.push([e]);
    prevHash = entryHash(e);
  }
  const sOver = {
    chains: { version: () => 1, every: () => linear33.map((ch) => [entryHash(ch[0]!), ch] as [string, Entry[]]) },
    members: { version: () => 0, members: () => new Map([["alice", "alice@x.com"]]), roles: () => new Map([["alice", "owner"]]) },
  };
  assert.equal(personalVaultLock({}, WS, sOver).persons?.get("alice"), undefined, ">32 roots must never pick a false singleton");
  assert.equal(personalVaultChains(WS, sOver).alice, undefined);
  assert.ok((personalVaultConflicts(WS, sOver).alice?.length ?? 0) >= 1, ">32 roots must report explicit conflict");

  // 2. P2: Transitive A -> B -> C emits superseded witness chains on personalVaultSuperseded & GET /vault/boxes!
  const a0 = mkRoot(1000);
  const b0 = mkRoot(1010, [entryHash(a0)]);
  const c0 = mkRoot(1020, [entryHash(b0)]);
  const sTrans = {
    chains: { version: () => 1, every: () => [[entryHash(a0), [a0]], [entryHash(b0), [b0]], [entryHash(c0), [c0]]] as [string, Entry[]][] },
    members: { version: () => 0, members: () => new Map([["alice", "alice@x.com"]]), roles: () => new Map([["alice", "owner"]]) },
  };
  assert.equal(personalVaultLock({}, WS, sTrans).persons?.get("alice"), entryHash(c0));
  const supMap = personalVaultSuperseded(WS, sTrans);
  assert.deepEqual(new Set((supMap.alice ?? []).map((ch) => entryHash(ch[0]! as Entry))), new Set([entryHash(a0), entryHash(b0)]));
  const db = new DatabaseSync(":memory:");
  const vaults = new VaultStore(db);
  const getBoxes = vaultRoutes({
    vaults,
    lock: () => personalVaultLock({}, WS, sTrans),
    chains: () => personalVaultChains(WS, sTrans),
    conflicts: () => personalVaultConflicts(WS, sTrans),
    superseded: () => personalVaultSuperseded(WS, sTrans),
  }).find((x) => x.method === "GET" && x.pattern.test("/vault/boxes"))!;
  const res = await getBoxes.handle({
    method: "GET", path: "/vault/boxes", query: [], headers: {}, body: Buffer.alloc(0),
    viewer: { sub: "alice", workspace: WS, email: "alice@x.com", name: "Alice", role: "owner", device: baseKey.hex }, lang: "en",
  } as never, []);
  assert.equal(res.status, 200);
  const body = JSON.parse(String(res.body));
  assert.equal(entryHash(body.chains.alice[0]), entryHash(c0));
  assert.deepEqual(new Set(body.superseded.alice.map((ch: Entry[]) => entryHash(ch[0]!))), new Set([entryHash(a0), entryHash(b0)]));

  // 3. P2: Cross-sub duplicate device ID uses deterministic sorted-`sub` first-wins regardless of chain order!
  const dupDev = ed().hex;
  const mkDup = (sub: string): Entry => {
    const lk = ed(), sk = ed();
    const raw: Omit<Entry, "sig"> = {
      v: 1, ws: `person:${sub}`, seq: 0, prev: null, at: 1000, kind: "genesis",
      body: { sub, device: { key: lk.id, id: dupDev, label: sub, sign_key: sk.id } },
    };
    return { ...raw, sig: { key: lk.id, alg: "Ed25519", sig: lk.sign(lockBytes(entryHash(raw as Entry))) } };
  };
  const aliceDup = mkDup("alice");
  const bobDup = mkDup("bob");
  const sDupBA = {
    chains: { version: () => 1, every: () => [[entryHash(bobDup), [bobDup]], [entryHash(aliceDup), [aliceDup]]] as [string, Entry[]][] },
    members: { version: () => 0, members: () => new Map([["bob", "bob@x.com"], ["alice", "alice@x.com"]]), roles: () => new Map() },
  };
  const sDupAB = {
    chains: { version: () => 1, every: () => [[entryHash(aliceDup), [aliceDup]], [entryHash(bobDup), [bobDup]]] as [string, Entry[]][] },
    members: { version: () => 0, members: () => new Map([["alice", "alice@x.com"], ["bob", "bob@x.com"]]), roles: () => new Map() },
  };
  assert.equal(personalVaultLock({}, WS, sDupBA).devices.get(dupDev)?.sub, "alice");
  assert.equal(personalVaultLock({}, WS, sDupAB).devices.get(dupDev)?.sub, "alice");
});

test("FB-85: non-security mode personalVaultLock scopes chains to the workspace so another workspace's account on the same device cannot overwrite the signer", async () => {
  const WS_B = "01HYYYYYYYYYYYYYYYYYYYYYYY";
  const data = mkdtempSync(join(tmpdir(), "vault-lock-fb85-"));
  const hDir = mkdtempSync(join(tmpdir(), "vault-fb85-run-"));
  try {
    writeState(data, {
      origin: "https://stillfail.test", station: "st", workspace: WS, workspace_name: "W-A", name: "studio",
      relay_url: "", relay_urls: [], grant_keys: { keys: [] }, peers: [], revocations: [],
      joined: [{ workspace: WS_B, workspace_name: "W-B", name: "studio", peers: [], revocations: [] }],
    } as never);
    const c = new Cloud(data, false);
    // Two accounts signed in on the same desktop app: identical device base id and signing key.
    const sharedBase = ed();
    const sharedSigner = ed();
    const makeOnShared = (sub: string, at: number) => {
      const logKey = ed();
      const box = newBoxPair();
      const e = { v: 1, ws: `person:${sub}`, seq: 0, prev: null, at, kind: "genesis", body: { sub, device: { key: logKey.id, id: sharedBase.hex, label: "MacBook Pro", sign_key: sharedSigner.id } } } as Omit<Entry, "sig">;
      const chain = [{ ...e, sig: { key: logKey.id, alg: "Ed25519" as const, sig: logKey.sign(lockBytes(entryHash(e as Entry))) } } as Entry];
      return { sub, log: logKey, base: sharedBase, signer: sharedSigner, box, chain, genesis: entryHash(chain[0]!), cert: (ws: string, boxAt = at): BoxCert => signed({ v: 1 as const, ws, device: sharedBase.hex, box: box.pub, at: boxAt }, TAG.box, sharedSigner) };
    };
    const accountA = makeOnShared("account-a", 1000);
    const accountB = makeOnShared("account-b", 2000);
    // Account A heard in WS, Account B written later in WS_B.
    personChainsOf(c).keep(accountA.genesis, accountA.chain, WS);
    personChainsOf(c).keep(accountB.genesis, accountB.chain, WS_B);
    seenDevicesOf(c).saw(1000, { workspace: WS, sub: "account-a", email: "a@x.com", role: "owner" }, sharedBase.hex, sharedBase.hex, { kind: "app" });
    seenDevicesOf(c).saw(2000, { workspace: WS_B, sub: "account-b", email: "b@x.com", role: "owner" }, sharedBase.hex, sharedBase.hex, { kind: "app" });

    const lockA = c.vaultLock(WS)!;
    assert.equal(lockA.devices.get(sharedBase.hex)?.sub, "account-a", "WS must keep account-a as the shared device owner");
    assert.equal(lockA.members.has("account-b"), false, "WS lock must not include WS_B member account-b");
    assert.equal(lockA.persons.has("account-b"), false);
    assert.deepEqual(Object.keys(c.vaultChains(WS)), ["account-a"], "GET /vault/boxes chains in WS must not leak WS_B");

    const lockB = c.vaultLock(WS_B)!;
    assert.equal(lockB.devices.get(sharedBase.hex)?.sub, "account-b", "WS_B must keep account-b as the shared device owner");
    assert.equal(lockB.members.has("account-a"), false, "WS_B lock must not include WS member account-a");
    assert.deepEqual(Object.keys(c.vaultChains(WS_B)), ["account-b"]);

    // End-to-end grant approval in WS signed by the shared desktop key succeeds (previously failed with
    // "a grant is signed by a vault member's device in the lock").
    const db = new DatabaseSync(":memory:");
    const vaults = new VaultStore(db);
    const plain = new PlainStore(db);
    const hub = {
      store: {
        getSession: (k: string) => (k === "s-a" ? { key: "s-a", ws: null, workspace: hDir, archivedAt: null } : null),
        starter: () => "a@x.com",
        participants: (k: string) => new Map(k === "s-a" ? [["s-a", ["a@x.com"]]] : []),
        latestThread: () => ({ connect: "c", thread: { id: 1, channel: "CHAT", threadTs: "1.0", surface: STILLFAIL_SURFACE } }),
        sessionThreadById: () => ({ connect: "c", thread: { id: 1, channel: "CHAT", threadTs: "1.0", surface: STILLFAIL_SURFACE } }),
        withdrawCard: () => true,
        restateCard: () => true,
        insertMessage: () => [1],
        pendingCardHeader: () => null,
        subscribe: () => () => {},
      },
      chat: () => ({ post: async () => "1" }),
      shared: () => {},
      notify: () => {},
    };
    const getLock = (ws: string) => c.vaultLock(ws, heldBy(vaults))!;
    const secrets = new Secrets({ db: withoutUseReader(db), vaults, plain, home: () => WS, hub: hub as never, data: hDir, lock: (ws) => getLock(ws ?? WS), now: () => 1_000_000 });
    const itemId = "i_01HZZZZZZZZZZZZZZZZZZZZZAA";
    const vaultA: Vault = signed(
      { v: 1 as const, ws: WS, id: VAULT, seq: 0, owner: "account-a", name: "Personal", members: ["account-a"], epoch: 0, keys: [{ cert: accountA.cert(WS), wrapped: seal(accountA.box.pub, fill(3), keyContext(WS, VAULT, 0)) }], at: 1000 },
      TAG.vault, sharedSigner,
    );
    const itemA: Item = signed(
      { v: 1 as const, ws: WS, vault: VAULT, id: itemId, version: 0, epoch: 0, ct: "A".repeat(48), listing: { name: "Router Password", kind: "login" as const, modes: ["env" as const], hosts: [] }, at: 1000 },
      TAG.item, sharedSigner,
    );
    vaults.putBox(accountA.cert(WS));
    vaults.putVault(vaultA);
    vaults.putItem(itemA);

    await secrets.ask("s-a", { item: itemId, reason: "check qos", command: "python3 check.py" });
    const [req] = secrets.pending(WS, getLock(WS), { sub: "account-a", email: "a@x.com" });
    assert.ok(req !== undefined && req.box !== "");
    const grant: Grant = signed(
      { v: 1 as const, ws: WS, request: req.id, vault: VAULT, item: itemId, mode: "env" as const, hosts: [], scope: "hour" as const, timeout: { kind: "idle" as const, seconds: 3600 }, exp: 1000 + 3600, secret: seal(req.box, Buffer.from(JSON.stringify({ kind: "login", name: "Router Password", fields: { password: "pw" } })), grantContext(WS, req.id)), at: 1000 },
      TAG.grant, sharedSigner,
    );
    const postGrant = requestRoutes({ secrets, plain, lock: (ws) => getLock(ws) }).find((x) => x.method === "POST" && x.pattern.test("/vault/grants"))!;
    const ans = await postGrant.handle({ method: "POST", path: "/vault/grants", query: [], headers: {}, body: Buffer.from(JSON.stringify(grant)), viewer: { sub: "account-a", email: "a@x.com", workspace: WS, device: sharedBase.hex }, lang: "en" } as never, []);
    assert.equal(ans.status, 200, `expected grant approval in WS to succeed, got ${ans.status}: ${ans.body}`);
    await secrets.close();

    // Cache invalidation: a chain first heard only in WS_B becomes visible in WS once newly heard in WS.
    const carol = person("carol", 3000);
    personChainsOf(c).keep(carol.genesis, carol.chain, WS_B);
    const beforeHeard = c.vaultLock(WS)!;
    assert.equal(beforeHeard.persons.has("carol"), false);
    const verBefore = personChainsOf(c).version();
    personChainsOf(c).keep(carol.genesis, carol.chain, WS);
    assert.ok(personChainsOf(c).version() > verBefore, "hearing an existing chain in a new workspace must bump version");
    const afterHeard = c.vaultLock(WS)!;
    assert.notEqual(afterHeard, beforeHeard);
    assert.equal(afterHeard.devices.get(carol.base.hex)?.sub, "carol");

    // Same member in both workspaces: a member known in WS via seenDevices still gets their chain even if heard only in WS_B.
    const dave = person("dave", 4000);
    personChainsOf(c).keep(dave.genesis, dave.chain, WS_B);
    assert.equal(c.vaultLock(WS)!.persons.has("dave"), false);
    seenDevicesOf(c).remember(WS, "dave", "dave@x.com", "member");
    assert.equal(c.vaultLock(WS)!.devices.get(dave.base.hex)?.sub, "dave");

    await Promise.all([personChainsOf(c).written(), seenDevicesOf(c).written()]);
    c.close();
  } finally {
    rmSync(data, { recursive: true, force: true });
    rmSync(hDir, { recursive: true, force: true });
  }
});

test("personalVaultLock preserves sign_key across duplicate device ids of the same person and does not bleed signKeys across different accounts", () => {
  // Same person with two entries sharing one base device id: first sets sign_key, second omits sign_key.
  const base = ed();
  const log1 = ed(), log2 = ed(), signer1 = ed();
  const e0 = { v: 1, ws: "person:alice", seq: 0, prev: null, at: 1000, kind: "genesis", body: { sub: "alice", device: { key: log1.id, id: base.hex, label: "Mac", sign_key: signer1.id } } } as Omit<Entry, "sig">;
  const s0 = { ...e0, sig: { key: log1.id, alg: "Ed25519" as const, sig: log1.sign(lockBytes(entryHash(e0 as Entry))) } } as Entry;
  const e1 = { v: 1, ws: "person:alice", seq: 1, prev: entryHash(s0), at: 1001, kind: "device", body: { key: log2.id, id: base.hex, label: "Mac" } } as Omit<Entry, "sig">;
  const s1 = { ...e1, sig: { key: log1.id, alg: "Ed25519" as const, sig: log1.sign(lockBytes(entryHash(e1 as Entry))) } } as Entry;
  const aliceDup = { genesis: entryHash(s0), chain: [s0, s1] };

  const sSame = {
    chains: { version: () => 0, every: () => [[aliceDup.genesis, aliceDup.chain]] as [string, unknown[]][] },
    members: { version: () => 0, members: () => new Map([["alice", "alice@x.com"]]) },
  };
  const lockSame = personalVaultLock({}, WS, sSame);
  assert.equal(lockSame.devices.get(base.hex)?.sign_key, signer1.id);
  assert.deepEqual(lockSame.signKeys.get(base.hex), [signer1.id]);

  // Two distinct members in the same workspace sharing one base device id: deterministic sorted-sub first-wins, signKeys must not mix accounts.
  const signer2 = ed(), logB = ed();
  const b0 = { v: 1, ws: "person:bob", seq: 0, prev: null, at: 1002, kind: "genesis", body: { sub: "bob", device: { key: logB.id, id: base.hex, label: "Mac", sign_key: signer2.id } } } as Omit<Entry, "sig">;
  const sb0 = { ...b0, sig: { key: logB.id, alg: "Ed25519" as const, sig: logB.sign(lockBytes(entryHash(b0 as Entry))) } } as Entry;
  const sTwo = {
    chains: { version: () => 0, every: () => [[aliceDup.genesis, aliceDup.chain], [entryHash(sb0), [sb0]]] as [string, unknown[]][] },
    members: { version: () => 0, members: () => new Map([["alice", "alice@x.com"], ["bob", "bob@x.com"]]) },
  };
  const lockTwo = personalVaultLock({}, WS, sTwo);
  assert.equal(lockTwo.devices.get(base.hex)?.sub, "alice");
  assert.deepEqual(lockTwo.signKeys.get(base.hex), [signer1.id]);
});

test("non-security mode allows an owner/member's untrusted app device to deny pending save and use requests even after their personal lock exists elsewhere, while keeping security mode strict", async () => {
  const aliceOffice = person("alice");
  const bob = person("bob");
  const s = sources([aliceOffice, bob], { alice: "alice@x.com", bob: "bob@x.com" });
  const owner = {};
  const lock = () => personalVaultLock(owner, WS, s, heldBy(h.vaults));
  const h = harness(lock);
  try {
    // Alice already has her personal lock + personal vault on her office computer.
    const vid = "v_01ARZ3NDEKTSV4RRFFQ69G5V99";
    const key = fill(7);
    const v: Vault = signed(
      {
        v: 1 as const, ws: WS, id: vid, seq: 0, owner: "alice", name: "Personal",
        members: ["alice"], epoch: 0,
        keys: [{ cert: aliceOffice.cert(), wrapped: seal(aliceOffice.box.pub, key, keyContext(WS, vid, 0)) }],
        at: 1000,
      },
      TAG.vault, aliceOffice.signer,
    );
    h.vaults.putBox(aliceOffice.cert());
    h.vaults.putVault(v);
    const item = signed(
      {
        v: 1 as const, ws: WS, vault: vid, id: "i_01ARZ3NDEKTSV4RRFFQ69G5I99", version: 0, epoch: 0,
        ct: "deadbeef", listing: { name: "API Token", kind: "token" as const, modes: ["env" as const], hosts: [] }, at: 1000,
      },
      TAG.item, aliceOffice.signer,
    );
    h.vaults.putItem(item);

    // 1. Agent posts a secret_save request while Alice is on an unenrolled home device (`homeKey` not in lock).
    void h.secrets.save("s1", { name: "Home Token", kind: "token", reason: "need", cwd: h.dir });
    await tick();
    const [saveReq] = h.secrets.pending(WS, lock(), { sub: "alice", email: "alice@x.com" });
    assert.ok(saveReq);
    const homeKey = ed();
    const route = requestRoutes({ secrets: h.secrets, plain: h.plain, lock })
      .find((x) => x.method === "POST" && x.pattern.test("/vault/denials"))!;
    const sendDeny = (denyBody: Deny, sub: string, email: string) =>
      route.handle({
        method: "POST", path: "/vault/denials", query: [], headers: {},
        body: Buffer.from(JSON.stringify(denyBody)),
        viewer: { sub, email, workspace: WS, device: homeKey.hex }, lang: "en",
      } as never, []);

    const homeSaveDeny = signed({ v: 1 as const, ws: WS, request: saveReq.id, at: 1001 }, TAG.deny, homeKey);
    const bobSignedSaveDeny = signed({ v: 1 as const, ws: WS, request: saveReq.id, at: 1001 }, TAG.deny, bob.signer);
    // Another member cannot deny Alice's save request.
    assert.equal((await sendDeny(homeSaveDeny, "bob", "bob@x.com")).status, 409);
    // Alice cannot submit a denial signed by Bob's lock key.
    assert.equal((await sendDeny(bobSignedSaveDeny, "alice", "alice@x.com")).status, 409);
    // Alice's unenrolled home app device CAN deny her save request.
    assert.equal((await sendDeny(homeSaveDeny, "alice", "alice@x.com")).status, 200);
    assert.deepEqual(h.secrets.pending(WS, lock(), { sub: "alice", email: "alice@x.com" }), []);

    // 2. Agent posts a secret_use request for Alice's personal vault; Alice's unenrolled home device can deny it too.
    void h.secrets.ask("s1", { item: item.id, mode: "env", reason: "use" });
    await tick();
    const [useReq] = h.secrets.pending(WS, lock(), { sub: "alice", email: "alice@x.com" });
    assert.ok(useReq);
    const homeUseDeny = signed({ v: 1 as const, ws: WS, request: useReq.id, at: 1002 }, TAG.deny, homeKey);
    const bobSignedUseDeny = signed({ v: 1 as const, ws: WS, request: useReq.id, at: 1002 }, TAG.deny, bob.signer);
    // Non-member Bob cannot deny; Alice with Bob's non-member lock key cannot deny.
    assert.equal((await sendDeny(homeUseDeny, "bob", "bob@x.com")).status, 409);
    assert.equal((await sendDeny(bobSignedUseDeny, "alice", "alice@x.com")).status, 409);
    // Alice's unenrolled home device succeeds.
    assert.equal((await sendDeny(homeUseDeny, "alice", "alice@x.com")).status, 200);
    assert.deepEqual(h.secrets.pending(WS, lock(), { sub: "alice", email: "alice@x.com" }), []);

    // 2b. An ownerless ownerOnly request (e.g., browse with empty owner) cannot be denied even if viewer email is empty.
    const ownerlessId = "r_01ARZ3NDEKTSV4RRFFQ69G5OL";
    const ownerlessBody = JSON.stringify({
      v: 1, ws: WS, id: ownerlessId, session: "s1", vault: "", item: "",
      mode: "env", hosts: [], reason: "list", box: "", at: 1002, status: "pending",
      owner: "", browse: {},
    });
    h.db.prepare("INSERT INTO vault_requests (ws, id, session, status, body, thread, card_ts) VALUES (?, ?, ?, ?, ?, NULL, NULL)")
      .run(WS, ownerlessId, "s1", "pending", ownerlessBody);
    const ownerlessDeny = signed({ v: 1 as const, ws: WS, request: ownerlessId, at: 1002 }, TAG.deny, homeKey);
    assert.equal((await sendDeny(ownerlessDeny, "alice", "")).status, 409);
    assert.equal((await sendDeny(ownerlessDeny, "alice", "alice@x.com")).status, 409);
    assert.match(h.secrets.deny(lock(), "alice", ownerlessDeny, "")!, /only the person it is kept for decides it/);
    h.db.prepare("DELETE FROM vault_requests WHERE ws = ? AND id = ?").run(WS, ownerlessId);

    // 3. In security mode (genesis !== ""), an unenrolled device is STILL strictly rejected for both save and use.
    const gEntry: Omit<Entry, "sig"> = {
      v: 1, ws: WS, seq: 0, prev: null, at: 1000, kind: "genesis",
      body: {
        ws: WS, owner: "alice", origins: ["https://app.still.fail"], rp_id: "still.fail", cloud_keys: { keys: [] },
        members: [{ sub: "alice", email: "alice@x.com", role: "owner" }],
        devices: [{ id: aliceOffice.base.hex, sub: "alice", kind: "app", label: "office", sign_key: aliceOffice.signer.id }],
        passkeys: [], stations: [], gateways: [],
      },
    };
    const safeLock = makeGenesis({ ...gEntry, sig: { key: aliceOffice.signer.id, alg: "Ed25519", sig: aliceOffice.signer.sign(lockBytes(entryHash(gEntry as Entry))) } });
    assert.notEqual(safeLock.genesis, "");
    void h.secrets.save("s1", { name: "Safe Token", kind: "token", reason: "need", cwd: h.dir });
    await tick();
    const [safeSaveReq] = h.secrets.pending(WS, safeLock, { sub: "alice", email: "alice@x.com" });
    assert.ok(safeSaveReq);
    const safeHomeDeny = signed({ v: 1 as const, ws: WS, request: safeSaveReq.id, at: 1003 }, TAG.deny, homeKey);
    assert.match(h.secrets.deny(safeLock, "alice", safeHomeDeny, "alice@x.com")!, /one of their devices in the lock/);
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("personalVaultLock: pure directed supersession, fail-closed conflicts, GET /vault/boxes conflicts, and anti-Eve defenses (#9639)", async () => {
  const mkEntry = (signer: Key, seq: number, prev: string | null, at: number, kind: string, body: unknown): Entry => {
    const e = { v: 1, ws: "person:alice", seq, prev, at, kind, body } as Omit<Entry, "sig">;
    return { ...e, sig: { key: signer.id, alg: "Ed25519" as const, sig: signer.sign(lockBytes(entryHash(e as Entry))) } } as Entry;
  };
  const mkDevice = (label: string) => ({ log: ed(), base: ed(), signer: ed(), box: newBoxPair(), label });
  const certOf = (d: ReturnType<typeof mkDevice>, boxAt = 1000): BoxCert =>
    signed({ v: 1 as const, ws: WS, device: d.base.hex, box: d.box.pub, at: boxAt }, TAG.box, d.signer);
  const wrapKey = (d: ReturnType<typeof mkDevice>, vid = VAULT) => ({
    cert: certOf(d),
    wrapped: seal(d.box.pub, fill(5), keyContext(WS, vid, 0)),
  });
  const devBody = (d: ReturnType<typeof mkDevice>, extra: Record<string, unknown> = {}) => ({
    key: d.log.id, id: d.base.hex, label: d.label, sign_key: d.signer.id, ...extra,
  });
  const mkGenesis = (d: ReturnType<typeof mkDevice>, at: number, extra: Record<string, unknown> = {}) =>
    mkEntry(d.log, 0, null, at, "genesis", { sub: "alice", device: devBody(d, extra) });
  const mkSources = (chains: [string, Entry[]][]) => ({
    chains: { version: () => 0, every: () => chains as [string, unknown[]][] },
    members: { version: () => 0, members: () => new Map([["alice", "alice@x.com"], ["bob", "bob@x.com"]]) },
  });
  const choose = (chains: [string, Entry[]][], vaults: Vault[] = [], boxes: BoxCert[] = []) =>
    personalVaultLock({}, WS, mkSources(chains), held(vaults, boxes));

  const d1 = mkDevice("d1"), d2 = mkDevice("d2"), d3 = mkDevice("d3"), eve = mkDevice("eve");
  const vaultShared: Vault = signed(
    {
      v: 1 as const, ws: WS, id: VAULT, seq: 0, owner: "alice", name: "Personal", members: ["alice"], epoch: 0,
      keys: [wrapKey(d1), wrapKey(d2), wrapKey(d3)], at: 1200,
    },
    TAG.vault, d1.signer,
  );

  // 1. Unattested multi-root conflict ALWAYS fails closed (`undefined`, omitted from chains, listed in conflicts),
  //    regardless of chain order, vaults, shared vaults, BoxCerts, or newer timestamps — Eve can never win by heuristics.
  const a0 = mkGenesis(d1, 1000);
  const gA = entryHash(a0);
  const e0 = mkGenesis(eve, 9000);
  const e1 = mkEntry(eve.log, 1, entryHash(e0), 9001, "device", devBody(d1));
  const e2 = mkEntry(eve.log, 2, entryHash(e1), 9002, "device", devBody(d2));
  const gE = entryHash(e0);
  const bob = mkDevice("bob");
  const teamVault: Vault = signed(
    {
      v: 1 as const, ws: WS, id: "v_01HZZZZZZZZZZZZZZZZZZZZZTM", seq: 0, owner: "bob", name: "Team",
      members: ["bob", "alice"], epoch: 0,
      keys: [wrapKey(bob, "v_01HZZZZZZZZZZZZZZZZZZZZZTM"), wrapKey(d1, "v_01HZZZZZZZZZZZZZZZZZZZZZTM")], at: 1300,
    },
    TAG.vault, bob.signer,
  );
  assert.equal(choose([[gE, [e0, e1, e2]], [gA, [a0]]], [vaultShared, teamVault], [certOf(d1, 1000), certOf(eve, 9_999_999_999)]).persons.get("alice"), undefined);
  assert.equal(choose([[gA, [a0]], [gE, [e0, e1, e2]]], [vaultShared, teamVault], [certOf(d1, 1000), certOf(eve, 9_999_999_999)]).persons.get("alice"), undefined);
  assert.deepEqual(
    (personalVaultConflicts(WS, mkSources([[gA, [a0]], [gE, [e0, e1, e2]]])).alice ?? []).map((c) => entryHash(c[0] as Entry)),
    [gA, gE].sort(),
  );
  assert.equal(personalVaultChains(WS, mkSources([[gA, [a0]], [gE, [e0, e1, e2]]])).alice, undefined);

  // 2. Forged supersession by Eve (signer eve.log is NOT active on A2, and body.key !== sig.key) is ignored -> fails closed.
  const a2_0 = mkGenesis(d1, 2800);
  const gA2 = entryHash(a2_0);
  const a2_1 = mkEntry(d1.log, 1, gA2, 2900, "device", devBody(d2));
  const a2Chain = [a2_0, a2_1];
  const f0 = mkGenesis(eve, 2500);
  const f1 = mkEntry(eve.log, 1, entryHash(f0), 2501, "device", devBody(d1, { supersedes: [gA2] }));
  assert.equal(choose([[entryHash(f0), [f0, f1]], [gA2, a2Chain]]).persons.get("alice"), undefined);
  assert.deepEqual(
    (personalVaultConflicts(WS, mkSources([[entryHash(f0), [f0, f1]], [gA2, a2Chain]])).alice ?? []).map((c) => entryHash(c[0] as Entry)),
    [entryHash(f0), gA2].sort(),
  );

  // 3. Single surviving device d1 of multi-device root [d1, d2] (when d2 was lost) joins new chain P (begun by d3)
  //    and self-signs `supersedes: [gA2]` -> P strictly supersedes A2 regardless of order, clearing conflicts.
  const p0 = mkGenesis(d3, 2600);
  const gP = entryHash(p0);
  const p1 = mkEntry(d3.log, 1, gP, 2601, "device", devBody(d1));
  const p2 = mkEntry(d1.log, 2, entryHash(p1), 2602, "device", devBody(d1, { supersedes: [gA2] }));
  const pChain = [p0, p1, p2];
  assert.equal(choose([[gA2, a2Chain], [gP, pChain]]).persons.get("alice"), gP);
  assert.equal(choose([[gP, pChain], [gA2, a2Chain]]).persons.get("alice"), gP);
  assert.deepEqual(personalVaultConflicts(WS, mkSources([[gA2, a2Chain], [gP, pChain]])), {});

  // 4. restart() key reuse non-reversal and transitivity: oldR -> midR -> newR selects newR regardless of order.
  const oldR = [mkGenesis(d1, 3000)];
  const gOldR = entryHash(oldR[0]!);
  const midR = [mkGenesis(d1, 3100, { supersedes: [gOldR] })];
  const gMidR = entryHash(midR[0]!);
  const newR = [mkGenesis(d1, 3200, { supersedes: [gMidR] })];
  const gNewR = entryHash(newR[0]!);
  assert.equal(choose([[gOldR, oldR], [gMidR, midR], [gNewR, newR]]).persons.get("alice"), gNewR);
  assert.equal(choose([[gNewR, newR], [gOldR, oldR], [gMidR, midR]]).persons.get("alice"), gNewR);
  assert.deepEqual(personalVaultConflicts(WS, mkSources([[gOldR, oldR], [gMidR, midR], [gNewR, newR]])), {});

  // 5. Mutual cycle (c1 <-> c2): neither is strictly dropped -> fails closed (`undefined`, conflict reported).
  const c1_0 = mkGenesis(d1, 4000);
  const gC1 = entryHash(c1_0);
  const c2_0 = mkGenesis(d1, 4100, { supersedes: [gC1] });
  const gC2 = entryHash(c2_0);
  const c1_1 = mkEntry(d1.log, 1, gC1, 4050, "device", devBody(d1, { supersedes: [gC2] }));
  assert.equal(choose([[gC1, [c1_0, c1_1]], [gC2, [c2_0]]]).persons.get("alice"), undefined);
  assert.deepEqual(
    (personalVaultConflicts(WS, mkSources([[gC1, [c1_0, c1_1]], [gC2, [c2_0]]])).alice ?? []).map((c) => entryHash(c[0] as Entry)),
    [gC1, gC2].sort(),
  );

  // 6. GET /vault/boxes surfaces full conflicting candidate chains in `conflicts` and always includes `conflicts: {}`
  //    once resolved (distinguishing upgraded zero-conflict stations from legacy stations that omit `conflicts`).
  const db = new DatabaseSync(":memory:");
  try {
    const vaults = new VaultStore(db);
    let currentChains: [string, Entry[]][] = [[gA, [a0]], [gE, [e0, e1, e2]]];
    const getBoxes = vaultRoutes({
      vaults,
      lock: () => choose(currentChains),
      chains: () => personalVaultChains(WS, mkSources(currentChains)),
      conflicts: () => personalVaultConflicts(WS, mkSources(currentChains)),
      superseded: () => personalVaultSuperseded(WS, mkSources(currentChains)),
      incomplete: () => personalVaultIncomplete(WS, mkSources(currentChains)),
      boxed: () => {},
    }).find((r) => r.method === "GET" && r.pattern.test("/vault/boxes"))!;
    const req = { method: "GET", path: "/vault/boxes", query: [], headers: {}, body: Buffer.alloc(0), viewer: { sub: "bob", workspace: WS, email: "bob@x.com", name: "Bob", role: "member", device: d1.base.hex }, lang: "en" } as never;
    const conflictedAns = await getBoxes.handle(req, []);
    assert.equal(conflictedAns.status, 200);
    const conflicted = JSON.parse(String(conflictedAns.body)) as {
      chains?: Record<string, unknown[]>;
      conflicts?: Record<string, Entry[][]>;
      incomplete?: string[];
    };
    assert.deepEqual(
      (conflicted.conflicts?.alice ?? []).map((c) => entryHash(c[0]!)),
      [gA, gE].sort(),
    );
    assert.equal(conflicted.chains?.alice, undefined);
    assert.equal(conflicted.incomplete, undefined);

    currentChains = [[gA2, a2Chain], [gP, pChain]];
    const resolvedAns = await getBoxes.handle(req, []);
    assert.equal(resolvedAns.status, 200);
    const resolved = JSON.parse(String(resolvedAns.body)) as {
      chains?: Record<string, unknown[]>;
      conflicts?: Record<string, Entry[][]>;
      incomplete?: string[];
    };
    assert.deepEqual(resolved.conflicts, {});
    assert.equal(entryHash((resolved.chains?.alice as Entry[])[0]!), gP);
    assert.equal(resolved.incomplete, undefined);

    // 7. Round 6 P1 #3: 32-root linear supersession chain selects R31 with empty `incomplete`;
    //    33-root linear chain overflows cap -> fails closed (`chains.alice` omitted, `incomplete: ["alice"]` emitted
    //    even though the retained 32-root prefix itself has a linear winner).
    const linear33: [string, Entry[]][] = [];
    let prevRoot = "";
    for (let i = 0; i < 33; i++) {
      const ge = mkGenesis(d1, 20000 + i, prevRoot === "" ? {} : { supersedes: [prevRoot] });
      const gh = entryHash(ge);
      linear33.push([gh, [ge]]);
      prevRoot = gh;
    }
    currentChains = linear33.slice(0, 32);
    assert.equal(choose(currentChains).persons.get("alice"), linear33[31]![0]);
    assert.deepEqual(personalVaultIncomplete(WS, mkSources(currentChains)), []);
    const ok32 = JSON.parse(String((await getBoxes.handle(req, [])).body)) as {
      chains?: Record<string, unknown[]>;
      incomplete?: string[];
    };
    assert.equal(entryHash((ok32.chains?.alice as Entry[])[0]!), linear33[31]![0]);
    assert.equal(ok32.incomplete, undefined);

    currentChains = linear33;
    assert.equal(choose(currentChains).persons.get("alice"), undefined);
    assert.deepEqual(personalVaultIncomplete(WS, mkSources(currentChains)), ["alice"]);
    const over33 = JSON.parse(String((await getBoxes.handle(req, [])).body)) as {
      chains?: Record<string, unknown[]>;
      conflicts?: Record<string, Entry[][]>;
      incomplete?: string[];
    };
    assert.equal(over33.chains?.alice, undefined, "overflowed 33-root chain must omit chains.alice");
    assert.deepEqual(over33.incomplete, ["alice"], "GET /vault/boxes must emit explicit incomplete: ['alice']");
    assert.ok((over33.conflicts?.alice ?? []).length > 0, "conflicts.alice still exported for older clients");
  } finally {
    db.close();
  }
});

test("personalVaultLock member-input parity: orphaned historical vaults excluded; active workspace vaults and heardIn(ws) included", () => {
  const active = person("u-active", 10);
  const unseen = person("u-unseen", 20);
  const departed = person("u-departed", 30);
  const heardWs = person("u-heard", 40);
  const otherWs = person("u-other", 50);

  const activeSharedVault: Vault = signed(
    { v: 1 as const, id: "v_shared", ws: WS, seq: 1, name: "Shared", owner: "u-unseen", epoch: 1, at: 10, members: ["u-unseen", "u-active"], keys: [] },
    TAG.vault,
    unseen.signer,
  );
  const orphanedDepartedVault: Vault = signed(
    { v: 1 as const, id: "v_hist", ws: WS, seq: 1, name: "Hist", owner: "u-departed", epoch: 1, at: 10, members: ["u-departed"], keys: [] },
    TAG.vault,
    departed.signer,
  );

  const src = {
    chains: {
      version: () => 0,
      every: () => [active, unseen, departed, heardWs, otherWs].map((p) => [p.genesis, p.chain] as [string, unknown[]]),
      heardIn: (w: string) => (w === WS ? [[heardWs.genesis, heardWs.chain] as [string, unknown[]]] : []),
    },
    members: {
      version: () => 0,
      members: () => new Map([["u-active", "active@x.test"]]),
    },
  };
  const vHeld = {
    version: () => 0,
    vaults: () => [activeSharedVault, orphanedDepartedVault],
    boxes: () => [],
    certOk: okCert,
  };

  const lock = personalVaultLock({}, WS, src, vHeld);
  const chains = personalVaultChains(WS, src, vHeld);

  assert.ok(lock.members.has("u-active") && chains["u-active"], "active member stays included");
  assert.ok(lock.members.has("u-unseen") && chains["u-unseen"], "unseen owner/member of active workspace vault stays included");
  assert.ok(lock.members.has("u-heard") && chains["u-heard"], "chain explicitly heardIn(ws) stays included");
  assert.equal(lock.members.has("u-departed"), false, "orphaned historical vault of departed member must be excluded from lock.members");
  assert.equal(chains["u-departed"], undefined, "orphaned historical vault of departed member must be excluded from chains");
  assert.equal(lock.members.has("u-other"), false, "other-workspace member must stay excluded");
  assert.equal(chains["u-other"], undefined, "other-workspace member must stay excluded from chains");

  // Once the last active member leaves (`members` empty), the active workspace vault is no longer active either.
  const emptyMembersSrc = {
    chains: src.chains,
    members: { version: () => 1, members: () => new Map<string, string>() },
  };
  const emptyLock = personalVaultLock({}, WS, emptyMembersSrc, vHeld);
  const emptyChains = personalVaultChains(WS, emptyMembersSrc, vHeld);
  assert.equal(emptyLock.members.has("u-unseen"), false, "vault with no active members must not re-admit unseen/departed subjects");
  assert.equal(emptyChains["u-unseen"], undefined);
  assert.equal(emptyLock.members.has("u-departed"), false);
  assert.ok(emptyLock.members.has("u-heard") && emptyChains["u-heard"], "heardIn(ws) remains included");
});


