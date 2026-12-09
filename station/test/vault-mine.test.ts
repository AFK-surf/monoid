// A vault item's grant shared by its owner's own chats (`mine`, src/vault/secrets.ts `ask`, keeper.ts `source`/`reuse`):
// offered only for an item its owner shares so, in their personal vault, in a chat they alone started and wrote in;
// approved for all their chats only as offered, for the chat with a timeout, by the vault's owner; then used by another
// chat of theirs at once, with no card, until the item is no longer shared or the grant ends. The clock is the test's.
import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Entry, entryHash, genesis, signedBytes as lockBytes } from "../../shared/lock.ts";
import { type BoxCert, type Grant, type Item, type Listing, type Request, type Sig, type Vault, TAG, encryptWith, grantContext, itemContext, keyContext, listingOk, newBoxPair, seal, signedBytes } from "../src/vault/crypto.ts";
import { PLAIN, PlainStore, plainOk } from "../src/vault/plain.ts";
import { Secrets } from "../src/vault/secrets.ts";
import { VaultStore } from "../src/vault/store.ts";
import { STILLFAIL_SURFACE } from "../src/store/store.ts";

const WS = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const VAULT = "v_01HZZZZZZZZZZZZZZZZZZZZZZZ";
const SHARED = "v_01HZZZZZZZZZZZZZZZZZZZZZZW";
const ITEM = "i_01HZZZZZZZZZZZZZZZZZZZZZZZ";
const PLAIN_ITEM = "i_01HZZZZZZZZZZZZZZZZZZZZZZN";
const SHARED_ITEM = "i_01HZZZZZZZZZZZZZZZZZZZZZZW";
const TOKEN = "ghp_0123456789abcdefghijklmnopqrstuvwxyz";
/// Unix seconds when each test begins.
const T0 = 1_000_000;

function ed() {
  const key = generateKeyPairSync("ed25519").privateKey;
  const hex = Buffer.from(createPublicKey(key).export({ format: "jwk" }).x as string, "base64url").toString("hex");
  return { hex, id: `ed25519:${hex}`, sign: (bytes: Buffer) => nodeSign(null, bytes, key).toString("hex") };
}
type Key = ReturnType<typeof ed>;
type Person = { sub: string; signer: Key; base: Key };
const fill = (b: number, n = 32) => new Uint8Array(n).fill(b);
const signed = <T extends Record<string, unknown>>(o: T, tag: string, key: Key): T & { sig: Sig } => ({ ...o, sig: { key: key.id, alg: "Ed25519", sig: key.sign(signedBytes(o, tag)) } });

/// alice owns a personal vault bob is a member of too; she owns a shared workspace vault as well; carol is in neither.
function world() {
  const [alice, bob, carol] = ["alice", "bob", "carol"].map((sub) => ({ sub, signer: ed(), base: ed() })) as [Person, Person, Person];
  const body = {
    owner: "alice", origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: { keys: [] },
    members: [{ sub: "alice", email: "alice@x.com", role: "owner" }, { sub: "bob", email: "bob@x.com", role: "member" }, { sub: "carol", email: "carol@x.com", role: "member" }],
    devices: [alice, bob, carol].map((p) => ({ id: p.base.hex, sub: p.sub, kind: "app", label: p.sub, sign_key: p.signer.id })),
    passkeys: [], stations: [], gateways: [],
  };
  const e = { v: 1, ws: WS, seq: 0, prev: null, at: 1000, kind: "genesis", body } as Omit<Entry, "sig">;
  const state = genesis({ ...e, sig: { key: alice.signer.id, alg: "Ed25519" as const, sig: alice.signer.sign(lockBytes(entryHash(e as Entry))) } });
  const cert = (p: Person): BoxCert => signed({ v: 1 as const, ws: WS, device: p.base.hex, box: newBoxPair().pub, at: 1000 }, TAG.box, p.signer);
  const vaultOf = (id: string, o: Partial<Vault>): Vault => signed(
    { v: 1 as const, ws: WS, id, seq: 0, owner: "alice", name: "Personal", members: ["alice", "bob"], epoch: 0, keys: [alice, bob].map((p) => { const c = cert(p); return { cert: c, wrapped: seal(c.box, fill(4), keyContext(WS, id, 0)) }; }), at: 1000, ...o },
    TAG.vault, alice.signer,
  );
  const plain = { kind: "token", name: "GitHub", fields: { value: TOKEN }, domains: [], notes: "" };
  const listing: Listing = { name: "GitHub", kind: "token", modes: ["proxy", "env"], hosts: ["api.github.com", "*.example.com"], env: "GH_TOKEN", mine: true };
  const itemOf = (vault: string, id: string, l: Listing | undefined, version = 0): Item => signed(
    { v: 1 as const, ws: WS, vault, id, version, epoch: 0, ct: encryptWith(fill(4), Buffer.from(JSON.stringify(plain)), itemContext(WS, vault, id, version, 0), fill(5, 12)), ...(l ? { listing: l } : {}), at: 1000 + version },
    TAG.item, alice.signer,
  );
  return { alice, bob, carol, state, vault: vaultOf(VAULT, {}), shared: vaultOf(SHARED, { scope: "workspace", name: "Team" }), listing, itemOf, plain };
}
type World = ReturnType<typeof world>;

/// Who started each chat and who wrote in it; archived or not.
type Chat = { starter: string; people: string[]; archived?: boolean };

/// A station's vault with chats of its own: each chat its own thread in the still.fail app, what is said in it kept.
function station(w: World, o: { lock?: boolean } = {}) {
  const db = new DatabaseSync(":memory:");
  const vaults = new VaultStore(db);
  const plain = new PlainStore(db);
  const chats = new Map<string, Chat>();
  const said: { session: string; text: string; card: any; notice: any }[] = [];
  const notified: [string, string][] = [];
  const threadOf = (k: string) => ({ connect: "c", thread: { id: [...chats.keys()].indexOf(k) + 1, channel: `CH-${k}`, threadTs: "1.0", surface: STILLFAIL_SURFACE } });
  const sessionOfThread = (id: number) => [...chats.keys()][id - 1]!;
  let ts = 0;
  let nowMs = T0 * 1000;
  const store = {
    getSession: (k: string) => (chats.has(k) ? { key: k, ws: null, workspace: "/tmp", archivedAt: chats.get(k)!.archived ? 1 : null } : null),
    starter: (k: string) => chats.get(k)?.starter ?? null,
    participants: (k: string) => new Map(chats.has(k) ? [[k, chats.get(k)!.people]] : []),
    latestThread: (k: string) => (chats.has(k) ? threadOf(k) : null),
    sessionThreadById: (k: string) => threadOf(k),
    withdrawCard: () => true,
    restateCard: () => true,
    insertMessage: (m: { thread: number; text: string; card: unknown; notice?: unknown }) => (said.push({ session: sessionOfThread(m.thread), text: m.text, card: m.card, notice: m.notice ?? null }), [said.length]),
    pendingCardHeader: () => null,
    subscribe: () => () => {},
  };
  const chat = () => ({ post: async () => String(++ts) });
  const hub = { store, chat, shared: () => {}, notify: (k: string, text: string) => notified.push([k, text]), deps: { store, chat } };
  const dir = mkdtempSync(join(tmpdir(), "vault-mine-"));
  vaults.putVault(w.vault);
  vaults.putVault(w.shared);
  vaults.putItem(w.itemOf(VAULT, ITEM, w.listing));
  vaults.putItem(w.itemOf(SHARED, SHARED_ITEM, { ...w.listing, name: "Team GitHub" }));
  const make = () => new Secrets({
    db, vaults, plain, home: () => WS, hub: hub as never, data: dir, lock: () => (o.lock === false ? null : w.state), now: () => nowMs,
    peer: (g) => ({ id: "st-other", name: g }),
  });
  const secrets = make();
  const seen: Request[] = [];
  secrets.listen((r) => seen.push(r));
  const alice = { sub: "alice", email: "alice@x.com" };
  return {
    db, vaults, plain, chats, said, notified, seen, secrets, make, dir,
    now: () => Math.floor(nowMs / 1000),
    advance: (s: number) => { nowMs += s * 1000; },
    open: (k: string, c: Chat) => chats.set(k, c),
    /// The request `id` as kept.
    kept: (id: string) => JSON.parse((db.prepare("SELECT body FROM vault_requests WHERE ws = ? AND id = ?").get(WS, id) as { body: string }).body) as Request,
    /// The request a chat's latest ask left waiting.
    pendingOf: (session: string, s: Secrets = secrets) => s.pending(WS, w.state, alice).filter((r) => r.session === session).at(-1)!,
    cardsIn: (session: string) => said.filter((m) => m.session === session && m.card !== null),
    close: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function grantOf(w: World, r: Request, by: Person, o: Partial<Grant> & Record<string, unknown> = {}): Grant {
  const mode = r.mode === "browse" ? "proxy" : r.mode;
  const at = (o.at as number | undefined) ?? T0;
  const g = { v: 1 as const, ws: WS, request: r.id, vault: r.vault, item: r.item, mode, hosts: r.hosts ?? [], scope: "chat" as const, exp: at + 3600, timeout: { kind: "idle" as const, seconds: 3600 }, secret: seal(r.box, Buffer.from(JSON.stringify(w.plain)), grantContext(WS, r.id)), at, mine: true as const, ...o };
  return signed(g, TAG.grant, by.signer);
}

/// Alice's first chat asks and she approves it for all her chats: the source.
async function approved(w: World, s: ReturnType<typeof station>, session = "s1", o: Partial<Grant> & Record<string, unknown> = {}, hosts?: string[]) {
  if (!s.chats.has(session)) s.open(session, { starter: "alice@x.com", people: ["alice@x.com"] });
  assert.match(await s.secrets.ask(session, { item: "GitHub", reason: "rerun CI", ...(hosts ? { hosts } : {}) }), /^Asked for 「GitHub」/);
  const r = s.pendingOf(session);
  assert.equal(r.mine, true);
  assert.equal(s.secrets.grant(w.state, "alice", grantOf(w, r, w.alice, o)), null);
  return r;
}

test("listings and plain items: mine is true or absent", () => {
  const w = world();
  assert.equal(listingOk(w.listing), null);
  assert.equal(listingOk({ ...w.listing, mine: undefined }), null);
  assert.match(listingOk({ ...w.listing, mine: false as never })!, /mine is true or absent/);
  assert.match(listingOk({ ...w.listing, mine: "yes" as never })!, /mine is true or absent/);
  const item = { ws: WS, id: PLAIN_ITEM, owner: "alice@x.com", version: 0, kind: "token" as const, name: "GitHub", fields: { value: TOKEN }, notes: "", at: 1000 };
  assert.equal(plainOk(null, { ...item, listing: w.listing }, "alice@x.com"), null);
  assert.match(plainOk(null, { ...item, listing: { ...w.listing, mine: 1 as never } }, "alice@x.com")!, /mine is true or absent/);
});

test("offered only when every condition holds: the item shared so, a personal vault, its owner's chat alone, here, not the plain library", async () => {
  const w = world();
  const s = station(w);
  try {
    const ask = async (session: string, chat: Chat, a: { item?: string; station?: string } = {}) => {
      s.open(session, chat);
      assert.match(await s.secrets.ask(session, { item: a.item ?? "GitHub", reason: "rerun CI", ...(a.station ? { station: a.station } : {}) }), /^Asked for/);
      return { request: s.pendingOf(session), card: s.cardsIn(session).at(-1)!.card };
    };
    const own = { starter: "alice@x.com", people: ["alice@x.com"] };
    const offered = await ask("ok", own);
    assert.equal(offered.request.mine, true);
    assert.equal(offered.card.vault.mine, true, "the card's payload offers it");
    assert.equal(s.kept(offered.request.id).mine, true);

    // Each condition broken once.
    const notOffered = (r: { request: Request; card: any }, why: string) => {
      assert.equal(r.request.mine, undefined, why);
      assert.equal(r.card.vault.mine, undefined, why);
    };
    s.vaults.putItem(w.itemOf(VAULT, ITEM, { ...w.listing, mine: undefined }, 1));
    notOffered(await ask("off", own), "the item is not shared with its owner's chats");
    s.vaults.putItem(w.itemOf(VAULT, ITEM, w.listing, 2));
    notOffered(await ask("team", own, { item: "Team GitHub" }), "a shared workspace vault");
    notOffered(await ask("bobs", { starter: "bob@x.com", people: ["bob@x.com"] }), "started by a member who is not the vault's owner");
    notOffered(await ask("two", { starter: "alice@x.com", people: ["alice@x.com", "bob@x.com"] }), "someone else wrote in it");
    notOffered(await ask("there", own, { station: "studio" }), "its commands run on another station");
    assert.equal((await ask("again", own)).request.mine, true, "the item shared again");
  } finally { s.close(); }

  // The plain library: never offered, whatever its listing says.
  const p = station(w, { lock: false });
  try {
    p.plain.put({ ws: WS, id: PLAIN_ITEM, owner: "alice@x.com", version: 0, kind: "token", name: "Plain", fields: { value: TOKEN }, notes: "", listing: { ...w.listing, name: "Plain" }, at: 1000 });
    p.open("plain", { starter: "alice@x.com", people: ["alice@x.com"] });
    assert.match(await p.secrets.ask("plain", { item: "Plain", reason: "x" }), /^Asked for/);
    const [r] = p.secrets.pending(WS, null, { sub: "alice", email: "alice@x.com" });
    assert.equal(r!.vault, PLAIN);
    assert.equal(r!.mine, undefined);
    assert.equal(p.cardsIn("plain").at(-1)!.card.vault.mine, undefined);
  } finally { p.close(); }
});

test("approved for all their chats only as offered, for the chat with a timeout, by the vault's owner", async () => {
  const w = world();
  const s = station(w);
  try {
    s.open("two", { starter: "alice@x.com", people: ["alice@x.com", "bob@x.com"] });
    await s.secrets.ask("two", { item: "GitHub", reason: "x" });
    const unoffered = s.pendingOf("two");
    assert.equal(unoffered.mine, undefined);
    assert.match(s.secrets.grant(w.state, "alice", grantOf(w, unoffered, w.alice))!, /not offered for all your chats/);

    s.open("s1", { starter: "alice@x.com", people: ["alice@x.com"] });
    await s.secrets.ask("s1", { item: "GitHub", reason: "x" });
    const r = s.pendingOf("s1");
    assert.equal(r.mine, true);
    assert.match(s.secrets.grant(w.state, "alice", grantOf(w, r, w.alice, { scope: "hour" }))!, /for the chat, with a timeout/);
    assert.match(s.secrets.grant(w.state, "alice", grantOf(w, r, w.alice, { timeout: undefined, exp: T0 + 3600 }))!, /timeout/);
    assert.match(s.secrets.grant(w.state, "bob", grantOf(w, r, w.bob))!, /only the vault's owner/);
    assert.match(s.secrets.grant(w.state, "alice", grantOf(w, r, w.alice, { mine: "yes" as never }))!, /mine is true or absent/);
    // Turned off meanwhile: refused.
    s.vaults.putItem(w.itemOf(VAULT, ITEM, { ...w.listing, mine: undefined }, 1));
    assert.match(s.secrets.grant(w.state, "alice", grantOf(w, r, w.alice))!, /not shared with its owner's chats/);
    s.vaults.putItem(w.itemOf(VAULT, ITEM, w.listing, 2));
    // Without mine, an offered request is approved as before, for this chat alone.
    const { mine: _, ...plainGrant } = grantOf(w, r, w.alice);
    assert.equal(s.secrets.grant(w.state, "alice", signed({ ...plainGrant, sig: undefined } as never, TAG.grant, w.alice.signer) as never), null);
    const held = s.secrets.keeper.usable("s1", r.id);
    assert.ok(typeof held !== "string" && held.grant.mine === undefined);
    // So nothing for another chat to use: it asks.
    s.open("s2", { starter: "alice@x.com", people: ["alice@x.com"] });
    assert.match(await s.secrets.ask("s2", { item: "GitHub", reason: "x" }), /^Asked for/);
  } finally { s.close(); }
});

test("another chat of the owner's uses it at once: no card, its request reused, audited, told, a line in the chat, secret_run's grant", async () => {
  const w = world();
  const s = station(w);
  try {
    const source = await approved(w, s);
    s.open("s2", { starter: "alice@x.com", people: ["alice@x.com"] });
    const before = s.said.length;
    const answer = await s.secrets.ask("s2", { item: "github", reason: "deploy", command: "gh release list" });
    assert.match(answer, /^Granted at once, with no card: its owner approved 「GitHub」 for all the chats they start on this station\. Granted: 「GitHub」, grant r_/);
    const id = /grant (r_[0-9A-Z]+)/.exec(answer)![1]!;
    assert.deepEqual(s.cardsIn("s2"), [], "no card");
    const lines = s.said.slice(before);
    assert.equal(lines.length, 1);
    assert.deepEqual([lines[0]!.session, lines[0]!.notice], ["s2", { key: "station.notice.vaultReused", args: { name: "GitHub" } }]);
    const kept = s.kept(id);
    assert.deepEqual([kept.status, kept.reused, kept.mine, kept.box, kept.session], ["granted", source.id, true, "", "s2"]);
    assert.deepEqual(s.secrets.pending(WS, w.state, { sub: "alice", email: "alice@x.com" }).filter((r) => r.session === "s2"), []);
    const audit = s.secrets.audit(WS, VAULT).filter((a) => a.request === id).reverse();
    assert.deepEqual(audit.map((a) => [a.kind, a.detail]), [["request", "proxy · gh release list · api.github.com *.example.com"], ["granted", `reused ${source.id}`]]);
    assert.deepEqual(s.seen.filter((r) => r.id === id).map((r) => [r.status, r.reused]), [["granted", source.id]]);
    // What secret_run takes: this chat's own grant, the value as approved, by the same device.
    const held = s.secrets.keeper.usable("s2", id);
    assert.ok(typeof held !== "string", String(held));
    assert.equal(held.secret.fields.value, TOKEN);
    assert.deepEqual([held.grant.mine, held.grant.scope, held.grant.mode, held.grant.timeout, held.grant.sig], [true, "chat", "proxy", { kind: "idle", seconds: 3600 }, undefined]);
    assert.deepEqual(held.signer, (s.secrets.keeper.usable("s1", source.id) as typeof held).signer);
    assert.match(s.secrets.keeper.usable("s1", id) as string, /another session's/);
  } finally { s.close(); }
});

test("no reuse for another member's chat, a chat someone else wrote in, another mode, or hosts the approval did not name", async () => {
  const w = world();
  const s = station(w);
  try {
    await approved(w, s, "s1", {}, ["api.github.com"]);
    const asks = async (session: string, chat: Chat, a: { mode?: string; hosts?: string[] } = {}) => {
      s.open(session, chat);
      return s.secrets.ask(session, { item: "GitHub", reason: "x", ...a });
    };
    assert.match(await asks("bobs", { starter: "bob@x.com", people: ["bob@x.com"] }), /^Asked for/);
    assert.match(await asks("two", { starter: "alice@x.com", people: ["alice@x.com", "bob@x.com"] }), /^Asked for/);
    assert.match(await asks("env", { starter: "alice@x.com", people: ["alice@x.com"] }, { mode: "env" }), /^Asked for/);
    assert.match(await asks("hosts", { starter: "alice@x.com", people: ["alice@x.com"] }, {}), /^Asked for/, "all the item's hosts, beyond the one approved");
    for (const k of ["bobs", "two", "env", "hosts"]) assert.equal(s.cardsIn(k).length, 1, k);
    // Hosts within the approval's: reused.
    assert.match(await asks("within", { starter: "alice@x.com", people: ["alice@x.com"] }, { hosts: ["api.github.com"] }), /^Granted at once/);
  } finally { s.close(); }
});

test("a reused grant is itself a source once the first chat is archived", async () => {
  const w = world();
  const s = station(w);
  try {
    const source = await approved(w, s);
    s.open("s2", { starter: "alice@x.com", people: ["alice@x.com"] });
    const second = /grant (r_[0-9A-Z]+)/.exec(await s.secrets.ask("s2", { item: "GitHub", reason: "x" }))![1]!;
    s.chats.get("s1")!.archived = true;
    s.open("s3", { starter: "alice@x.com", people: ["alice@x.com"] });
    const third = /grant (r_[0-9A-Z]+)/.exec(await s.secrets.ask("s3", { item: "GitHub", reason: "x" }))![1]!;
    assert.equal(s.kept(third).reused, second);
    // (the archived chat's grant was let go as the source was looked for)
    assert.match(s.secrets.keeper.usable("s1", source.id) as string, /no such grant/);
    assert.equal(typeof s.secrets.keeper.usable("s3", third), "object");
  } finally { s.close(); }
});

test("the item no longer shared: reused grants end, none is reused, the approved one goes on for its own chat", async () => {
  const w = world();
  const s = station(w);
  try {
    const source = await approved(w, s);
    s.open("s2", { starter: "alice@x.com", people: ["alice@x.com"] });
    const second = /grant (r_[0-9A-Z]+)/.exec(await s.secrets.ask("s2", { item: "GitHub", reason: "x" }))![1]!;
    s.vaults.putItem(w.itemOf(VAULT, ITEM, { ...w.listing, mine: undefined }, 1));
    assert.deepEqual(s.secrets.keeper.recheck(WS).map((h) => h.request.id), [second]);
    assert.match(s.secrets.keeper.usable("s2", second) as string, /no such grant/);
    assert.equal(typeof s.secrets.keeper.usable("s1", source.id), "object");
    s.open("s3", { starter: "alice@x.com", people: ["alice@x.com"] });
    assert.match(await s.secrets.ask("s3", { item: "GitHub", reason: "x" }), /^Asked for/);
    assert.equal(s.pendingOf("s3").mine, undefined);
    // Shared again: the approval the owner gave for all their chats is a source again.
    s.vaults.putItem(w.itemOf(VAULT, ITEM, w.listing, 2));
    s.open("s4", { starter: "alice@x.com", people: ["alice@x.com"] });
    assert.match(await s.secrets.ask("s4", { item: "GitHub", reason: "x" }), /^Granted at once/);
    // A vault that became a shared one ends them too.
    s.vaults.putVault({ ...w.vault, seq: 1, scope: "workspace" });
    assert.equal(s.secrets.keeper.recheck(WS).length, 1);
  } finally { s.close(); }
});

test("a handover carries a reused grant as it carries every grant", async () => {
  const w = world();
  const s = station(w);
  try {
    await approved(w, s);
    s.open("s2", { starter: "alice@x.com", people: ["alice@x.com"] });
    const second = /grant (r_[0-9A-Z]+)/.exec(await s.secrets.ask("s2", { item: "GitHub", reason: "x" }))![1]!;
    const carried = JSON.parse(JSON.stringify(s.secrets.carried()));
    const next = s.make();
    assert.match(next.keeper.usable("s2", second) as string, /no such grant/);
    next.carry(carried);
    const held = next.keeper.usable("s2", second);
    assert.ok(typeof held !== "string" && held.secret.fields.value === TOKEN && held.grant.mine === true, String(held));
    // And is a source there too.
    s.open("s3", { starter: "alice@x.com", people: ["alice@x.com"] });
    assert.match(await next.ask("s3", { item: "GitHub", reason: "x" }), /^Granted at once/);
  } finally { s.close(); }
});

test("idle: the reused grant lasts its timeout from now; fixed: no later than the approval it reuses", async () => {
  const w = world();
  const idle = station(w);
  try {
    await approved(w, idle);
    idle.advance(1800);
    idle.open("s2", { starter: "alice@x.com", people: ["alice@x.com"] });
    const id = /grant (r_[0-9A-Z]+)/.exec(await idle.secrets.ask("s2", { item: "GitHub", reason: "x" }))![1]!;
    const held = idle.secrets.keeper.usable("s2", id);
    assert.ok(typeof held !== "string");
    assert.equal(held.grant.exp, T0 + 1800 + 3600);
    idle.advance(1800);
    assert.equal(typeof idle.secrets.keeper.usable("s2", id), "object", "past the first chat's approval: its own timeout");
    idle.advance(1800);
    assert.match(idle.secrets.keeper.usable("s2", id) as string, /ran out/);
  } finally { idle.close(); }

  const fixed = station(w);
  try {
    await approved(w, fixed, "s1", { timeout: { kind: "fixed", seconds: 3600 } });
    fixed.advance(1800);
    fixed.open("s2", { starter: "alice@x.com", people: ["alice@x.com"] });
    const id = /grant (r_[0-9A-Z]+)/.exec(await fixed.secrets.ask("s2", { item: "GitHub", reason: "x" }))![1]!;
    const held = fixed.secrets.keeper.usable("s2", id);
    assert.ok(typeof held !== "string");
    assert.equal(held.grant.exp, T0 + 3600);
    fixed.advance(1800);
    assert.match(fixed.secrets.keeper.usable("s2", id) as string, /ran out/);
    // Run out everywhere: the next chat asks.
    fixed.open("s3", { starter: "alice@x.com", people: ["alice@x.com"] });
    assert.match(await fixed.secrets.ask("s3", { item: "GitHub", reason: "x" }), /^Asked for/);
  } finally { fixed.close(); }
});
