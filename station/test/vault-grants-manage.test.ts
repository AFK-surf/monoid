// The grants held on a station as people see and change them (授权管理, src/vault/secrets.ts `grantsFor`,
// `revokeGrant`, `amendGrant`, keeper.ts `grants`, `take`, `amend`): who sees which, that only a device of whoever may
// signs a change and only for this station, that a change signed before is not taken again, that an end is never more
// than the item allows nor given to a grant gone, and that a grant taken back leaves the chat's browser and the station
// its command runs on at once. The clock is the test's.
import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Entry, entryHash, genesis, signedBytes as lockBytes } from "../../shared/lock.ts";
import { type BoxCert, type Grant, type Item, type Listing, type Request, type Sig, type Vault, TAG, encryptWith, grantContext, itemContext, keyContext, newBoxPair, seal, signedBytes } from "../src/vault/crypto.ts";
import { PLAIN, PlainStore } from "../src/vault/plain.ts";
import { Secrets } from "../src/vault/secrets.ts";
import { VaultStore } from "../src/vault/store.ts";
import { STILLFAIL_SURFACE } from "../src/store/store.ts";
import type { Json } from "../src/store/store.ts";

const WS = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const STATION = "st-here";
const VAULT = "v_01HZZZZZZZZZZZZZZZZZZZZZZZ";
const SHARED = "v_01HZZZZZZZZZZZZZZZZZZZZZZW";
const ITEM = "i_01HZZZZZZZZZZZZZZZZZZZZZZZ";
const SIGNIN = "i_01HZZZZZZZZZZZZZZZZZZZZZZS";
const HOURLY = "i_01HZZZZZZZZZZZZZZZZZZZZZZH";
const SHARED_ITEM = "i_01HZZZZZZZZZZZZZZZZZZZZZZW";
const PLAIN_ITEM = "i_01HZZZZZZZZZZZZZZZZZZZZZZN";
const TOKEN = "ghp_0123456789abcdefghijklmnopqrstuvwxyz";
const T0 = 1_000_000;

function ed() {
  const key = generateKeyPairSync("ed25519").privateKey;
  const hex = Buffer.from(createPublicKey(key).export({ format: "jwk" }).x as string, "base64url").toString("hex");
  return { hex, id: `ed25519:${hex}`, sign: (bytes: Buffer) => nodeSign(null, bytes, key).toString("hex") };
}
type Key = ReturnType<typeof ed>;
type Person = { sub: string; email: string; signer: Key; base: Key };
const fill = (b: number, n = 32) => new Uint8Array(n).fill(b);
const signed = <T extends Record<string, unknown>>(o: T, tag: string, key: Key): T & { sig: Sig } => ({ ...o, sig: { key: key.id, alg: "Ed25519", sig: key.sign(signedBytes(o, tag)) } });

/// alice (owner) has a personal vault; a workspace vault alice, bob and carol are members of; dan is in neither.
function world() {
  const [alice, bob, carol, dan] = ["alice", "bob", "carol", "dan"].map((sub) => ({ sub, email: `${sub}@example.com`, signer: ed(), base: ed() })) as [Person, Person, Person, Person];
  const body = {
    owner: "alice", origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: { keys: [] },
    members: [alice, bob, carol, dan].map((p) => ({ sub: p.sub, email: p.email, role: p.sub === "alice" ? "owner" : "member" })),
    devices: [alice, bob, carol, dan].map((p) => ({ id: p.base.hex, sub: p.sub, kind: "app", label: p.sub, sign_key: p.signer.id })),
    passkeys: [], stations: [], gateways: [],
  };
  const e = { v: 1, ws: WS, seq: 0, prev: null, at: 1000, kind: "genesis", body } as Omit<Entry, "sig">;
  const state = genesis({ ...e, sig: { key: alice.signer.id, alg: "Ed25519" as const, sig: alice.signer.sign(lockBytes(entryHash(e as Entry))) } });
  const cert = (p: Person): BoxCert => signed({ v: 1 as const, ws: WS, device: p.base.hex, box: newBoxPair().pub, at: 1000 }, TAG.box, p.signer);
  const vaultOf = (id: string, o: Partial<Vault>, people: Person[]): Vault => signed(
    { v: 1 as const, ws: WS, id, seq: 0, owner: "alice", name: "Personal", members: people.map((p) => p.sub), epoch: 0, keys: people.map((p) => { const c = cert(p); return { cert: c, wrapped: seal(c.box, fill(4), keyContext(WS, id, 0)) }; }), at: 1000, ...o },
    TAG.vault, alice.signer,
  );
  const token = { kind: "token", name: "API Token (demo)", fields: { value: TOKEN }, domains: [], notes: "" };
  const itemOf = (vault: string, id: string, l: Listing, secret: Record<string, unknown> = token): Item => signed(
    { v: 1 as const, ws: WS, vault, id, version: 0, epoch: 0, ct: encryptWith(fill(4), Buffer.from(JSON.stringify(secret)), itemContext(WS, vault, id, 0, 0), fill(5, 12)), listing: l, at: 1000 },
    TAG.item, alice.signer,
  );
  const listing: Listing = { name: "API Token (demo)", kind: "token", modes: ["proxy", "env"], hosts: ["api.example.com"], env: "API_TOKEN", mine: true };
  return {
    alice, bob, carol, dan, state, token, listing, itemOf,
    vault: vaultOf(VAULT, {}, [alice]),
    shared: vaultOf(SHARED, { scope: "workspace", name: "Team" }, [alice, bob, carol]),
  };
}
type World = ReturnType<typeof world>;
const view = (p: Person) => ({ sub: p.sub, email: p.email });

function station(w: World, o: { lock?: boolean } = {}) {
  const db = new DatabaseSync(":memory:");
  const vaults = new VaultStore(db);
  const plain = new PlainStore(db);
  const chats = new Map<string, { starter: string }>();
  const threadOf = (k: string) => ({ connect: "c", thread: { id: [...chats.keys()].indexOf(k) + 1, channel: `CH-${k}`, threadTs: "1.0", surface: STILLFAIL_SURFACE } });
  let ts = 0;
  let nowMs = T0 * 1000;
  const store = {
    getSession: (k: string) => (chats.has(k) ? { key: k, ws: null, workspace: "/tmp", archivedAt: null } : null),
    starter: (k: string) => chats.get(k)?.starter ?? null,
    participants: (k: string) => new Map(chats.has(k) ? [[k, [chats.get(k)!.starter]]] : []),
    openerOf: () => null, agentAuthors: () => [], movedHere: () => false, ledChildren: () => [],
    latestThread: (k: string) => (chats.has(k) ? threadOf(k) : null),
    sessionThreadById: (k: string) => threadOf(k),
    withdrawCard: () => true, restateCard: () => true,
    insertMessage: () => [1], pendingCardHeader: () => null, subscribe: () => () => {},
  };
  const chat = () => ({ post: async () => String(++ts) });
  const hub = { store, chat, shared: () => {}, notify: () => {}, deps: { store, chat } };
  const dir = mkdtempSync(join(tmpdir(), "vault-grants-"));
  vaults.putVault(w.vault);
  vaults.putVault(w.shared);
  vaults.putItem(w.itemOf(VAULT, ITEM, w.listing));
  vaults.putItem(w.itemOf(VAULT, HOURLY, { ...w.listing, name: "Hourly", lasts: "hour", mine: undefined }));
  vaults.putItem(w.itemOf(VAULT, SIGNIN, { name: "Example sign-in", kind: "browser", modes: ["browser"], hosts: ["example.com"] }, { kind: "browser", name: "Example sign-in", fields: { cookies: "[]" } }));
  vaults.putItem(w.itemOf(SHARED, SHARED_ITEM, { ...w.listing, name: "Team token", mine: undefined }));
  const browser: string[] = [];
  const asked: Json[] = [];
  const changed: string[] = [];
  const make = () => {
    const s = new Secrets({
      db, vaults, plain, home: () => WS, hub: hub as never, data: dir, lock: () => (o.lock === false ? null : w.state), now: () => nowMs,
      station: () => STATION,
      peer: (g) => ({ id: "st-other", name: g }),
      ask: async (_station, request) => {
        asked.push(request);
        const m = (request as { method?: string }).method;
        return m === "vault.capabilities" ? { timeouts: true } : { started: true };
      },
      browsers: {
        cookies: async () => "[]", signIn: async () => {},
        extendSignIn: (session, request, until) => { browser.push(`extend ${session} ${request} ${until}`); },
        revokeSignIn: async (session, request) => { browser.push(`revoke ${session} ${request}`); },
      },
    });
    s.onGrantsChanged((ws) => changed.push(ws));
    return s;
  };
  const secrets = make();
  return {
    db, vaults, plain, secrets, make, browser, asked, changed,
    now: () => Math.floor(nowMs / 1000),
    advance: (s: number) => { nowMs += s * 1000; },
    open: (k: string, starter = "alice@example.com") => chats.set(k, { starter }),
    pendingOf: (session: string, by: Person) => secrets.pending(WS, o.lock === false ? null : w.state, view(by)).filter((r) => r.session === session).at(-1)!,
    close: () => rmSync(dir, { recursive: true, force: true }),
  };
}
type Station = ReturnType<typeof station>;

function grantOf(w: World, r: Request, by: Person, o: Record<string, unknown> = {}, secret: unknown = w.token): Grant {
  const mode = r.mode === "browse" ? "proxy" : r.mode;
  const at = (o.at as number | undefined) ?? T0;
  const g: Record<string, unknown> = { v: 1, ws: WS, request: r.id, vault: r.vault, item: r.item, mode, hosts: r.hosts ?? [], scope: "chat", exp: at + 3600, timeout: { kind: "idle", seconds: 3600 }, secret: seal(r.box, Buffer.from(JSON.stringify(secret)), grantContext(WS, r.id)), at, ...o };
  for (const k of Object.keys(g)) if (g[k] === undefined) delete g[k];
  return signed(g, TAG.grant, by.signer) as unknown as Grant;
}

/// A chat (`session`, started by `starter`) asks for `item` and `by` approves it (`o`: what the grant says otherwise).
async function granted(w: World, s: Station, session: string, item: string, by: Person, o: Record<string, unknown> = {}, a: { mode?: string; station?: string; starter?: string } = {}) {
  s.open(session, a.starter ?? "alice@example.com");
  assert.match(await s.secrets.ask(session, { item, reason: "deploy", ...(a.mode ? { mode: a.mode } : {}), ...(a.station ? { station: a.station } : {}) }), /^Asked for/);
  const r = s.pendingOf(session, by);
  const secret = a.mode === "browser" ? { kind: "browser", name: item, fields: { cookies: "[]" } } : w.token;
  assert.equal(s.secrets.grant(w.state, by.sub, grantOf(w, r, by, o, secret)), null);
  return r;
}

const revoke = (by: Person, request: string, kind: "grant" | "pool" | "session", o: Record<string, unknown> = {}) =>
  signed({ v: 1 as const, ws: WS, station: STATION, request, kind, at: T0, ...o }, TAG.grantRevoke, by.signer);
const amend = (by: Person, request: string, o: Record<string, unknown> = {}) => {
  const at = (o.at as number | undefined) ?? T0 + 10;
  const body: Record<string, unknown> = { v: 1, ws: WS, station: STATION, request, kind: "grant", scope: "hour", exp: at + 900, timeout: { kind: "fixed", seconds: 900 }, at, ...o };
  for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
  return signed(body, TAG.grantAmend, by.signer);
};

test("who sees which grant: a personal vault's its owner, a shared vault's its members, never its secret", async () => {
  const w = world();
  const s = station(w);
  try {
    const own = await granted(w, s, "s1", "API Token (demo)", w.alice, { mine: true });
    const team = await granted(w, s, "s2", "Team token", w.bob, { scope: "hour", timeout: { kind: "fixed", seconds: 3600 }, exp: T0 + 3600 }, { starter: "bob@example.com" });
    const alice = await s.secrets.grantsFor(WS, w.state, view(w.alice));
    assert.deepEqual(alice.map((g) => [g.id, g.isPool, g.vaultScope, g.canRevoke]).sort(), [[own.id, false, "personal", true], [own.id, true, "personal", true], [team.id, false, "workspace", true]].sort());
    const one = alice.find((g) => g.id === own.id && !g.isPool)!;
    assert.deepEqual([one.itemName, one.itemKind, one.vaultName, one.mode, one.scope, one.expiresAt, one.uses, one.signerSub, one.maxLasts, one.needsTimeout, one.canAmend],
      ["API Token (demo)", "token", "Personal", "proxy", "chat", T0 + 3600, 0, "alice", "chat", true, true]);
    assert.doesNotMatch(JSON.stringify(alice), new RegExp(TOKEN), "no secret in what is listed");
    // bob: the shared vault's member who approved it; carol: a member who did not (sees, may not change); dan: none.
    assert.deepEqual((await s.secrets.grantsFor(WS, w.state, view(w.bob))).map((g) => [g.id, g.canRevoke]), [[team.id, true]]);
    assert.deepEqual((await s.secrets.grantsFor(WS, w.state, view(w.carol))).map((g) => [g.id, g.canRevoke, g.canAmend]), [[team.id, false, false]]);
    assert.deepEqual(await s.secrets.grantsFor(WS, w.state, view(w.dan)), []);
    assert.deepEqual(await s.secrets.grantsFor("another-ws", w.state, view(w.alice)), []);
    assert.deepEqual(await s.secrets.grantsFor(WS, null, view(w.alice)), [], "no lock: no encrypted vault's grant shown");
    // The vault's owner changes what carol may not: a workspace owner of its members.
    assert.equal((s.secrets.revokeGrant(w.state, view(w.carol), revoke(w.carol, team.id, "grant")) as { status: number }).status, 403);
    assert.ok("revoked" in s.secrets.revokeGrant(w.state, view(w.alice), revoke(w.alice, team.id, "grant")));
    assert.deepEqual((await s.secrets.grantsFor(WS, w.state, view(w.bob))), []);
  } finally { s.close(); }
});

test("a change is signed by the viewer's own device, for this station, its signature whole; else refused, nothing changed", async () => {
  const w = world();
  const s = station(w);
  try {
    const r = await granted(w, s, "s1", "API Token (demo)", w.alice);
    const still = () => typeof s.secrets.keeper.usable("s1", r.id) !== "string";
    // A credential saying alice, the body signed by bob's device: the cloud cannot make one person another.
    assert.deepEqual((s.secrets.revokeGrant(w.state, view(w.alice), revoke(w.bob, r.id, "grant")) as { status: number }).status, 403);
    // bob's own, for a grant of alice's personal vault: not his to see.
    assert.deepEqual((s.secrets.revokeGrant(w.state, view(w.bob), revoke(w.bob, r.id, "grant")) as { status: number }).status, 404);
    // Signed for another station (sent on to this one), or another workspace.
    assert.match((s.secrets.revokeGrant(w.state, view(w.alice), revoke(w.alice, r.id, "grant", { station: "st-other" })) as { status: number; error: string }).error, /another station/);
    assert.match(s.secrets.amendGrant(w.state, view(w.alice), amend(w.alice, r.id, { station: "st-other" }))!.error, /another station/);
    assert.match((s.secrets.revokeGrant(w.state, view(w.alice), revoke(w.alice, r.id, "grant", { ws: "ws-2" })) as { status: number; error: string }).error, /not for this workspace/);
    // Changed after signing, unsigned, an unknown field.
    assert.match((s.secrets.revokeGrant(w.state, view(w.alice), { ...revoke(w.alice, r.id, "grant"), kind: "session" }) as { status: number; error: string }).error, /signature is invalid/);
    assert.match(s.secrets.amendGrant(w.state, view(w.alice), { ...amend(w.alice, r.id), scope: "chat" })!.error, /signature is invalid/);
    const { sig: _, ...unsigned } = revoke(w.alice, r.id, "grant");
    assert.equal((s.secrets.revokeGrant(w.state, view(w.alice), unsigned) as { status: number; error: string }).status, 400);
    assert.equal(s.secrets.amendGrant(w.state, view(w.alice), amend(w.alice, r.id, { mode: "env" }))!.status, 400, "a mode is never changed");
    assert.equal(s.secrets.amendGrant(w.state, view(w.alice), amend(w.alice, r.id, { hosts: ["evil.example"] }))!.status, 400, "nor hosts");
    // The plain route never takes an encrypted vault's grant.
    assert.equal((s.secrets.revokeGrantPlain(WS, w.alice.email, { request: r.id, kind: "grant" }) as { status: number; error: string }).status, 400);
    assert.ok(still());
    assert.ok("revoked" in s.secrets.revokeGrant(w.state, view(w.alice), revoke(w.alice, r.id, "grant")));
    assert.ok(!still());
    assert.equal((s.secrets.revokeGrant(w.state, view(w.alice), revoke(w.alice, r.id, "grant")) as { status: number; error: string }).status, 404, "taken back already");
  } finally { s.close(); }
});

test("a change's end: within its item's lasts, a one-use grant never, monotonic in its signing, nothing gone brought back", async () => {
  const w = world();
  const s = station(w);
  try {
    const r = await granted(w, s, "s1", "API Token (demo)", w.alice);
    assert.equal(s.secrets.amendGrant(w.state, view(w.alice), amend(w.alice, r.id, { at: T0 + 10 })), null);
    let g = (await s.secrets.grantsFor(WS, w.state, view(w.alice))).find((x) => x.id === r.id)!;
    assert.deepEqual([g.scope, g.timeout, g.expiresAt], ["hour", { kind: "fixed", seconds: 900 }, T0 + 910]);
    // The same change again, or one signed before it: refused.
    assert.match(s.secrets.amendGrant(w.state, view(w.alice), amend(w.alice, r.id, { at: T0 + 10 }))!.error, /older than the grant/);
    assert.match(s.secrets.amendGrant(w.state, view(w.alice), amend(w.alice, r.id, { at: T0 + 5 }))!.error, /older than the grant/);
    assert.match((s.secrets.revokeGrant(w.state, view(w.alice), revoke(w.alice, r.id, "grant", { at: T0 + 9 })) as { status: number; error: string }).error, /not signed just now/);
    // Out of range for its scope, longer than its timeout, signed long ago.
    assert.match(s.secrets.amendGrant(w.state, view(w.alice), amend(w.alice, r.id, { at: T0 + 20, exp: T0 + 20 + 7200, timeout: { kind: "fixed", seconds: 7200 } }))!.error, /invalid grant timeout/);
    assert.match(s.secrets.amendGrant(w.state, view(w.alice), amend(w.alice, r.id, { at: T0 + 20, scope: "chat", exp: T0 + 20 + 7200, timeout: undefined }))!.error, /keeps a timeout/);
    assert.match(s.secrets.amendGrant(w.state, view(w.alice), amend(w.alice, r.id, { at: T0 + 20, exp: T0 + 20 + 901 }))!.error, /invalid grant timeout/);
    assert.match(s.secrets.amendGrant(w.state, view(w.alice), amend(w.alice, r.id, { at: T0 - 7200 }))!.error, /older than the grant/);
    // Longer again, for the chat until it is archived.
    assert.equal(s.secrets.amendGrant(w.state, view(w.alice), amend(w.alice, r.id, { at: T0 + 30, scope: "chat", exp: T0 + 30 + 30 * 86400, timeout: { kind: "fixed", seconds: 30 * 86400 } })), null);
    g = (await s.secrets.grantsFor(WS, w.state, view(w.alice))).find((x) => x.id === r.id)!;
    assert.deepEqual([g.scope, g.timeout, g.expiresAt], ["chat", { kind: "fixed", seconds: 30 * 86400 }, T0 + 30 + 30 * 86400]);

    // An item granted for an hour at most: never the chat.
    const hourly = await granted(w, s, "s2", "Hourly", w.alice, { scope: "hour", timeout: { kind: "fixed", seconds: 3600 }, exp: T0 + 3600 });
    assert.equal((await s.secrets.grantsFor(WS, w.state, view(w.alice))).find((x) => x.id === hourly.id)!.maxLasts, "hour");
    assert.match(s.secrets.amendGrant(w.state, view(w.alice), amend(w.alice, hourly.id, { scope: "chat", exp: T0 + 10 + 86400, timeout: { kind: "fixed", seconds: 86400 } }))!.error, /granted for hour at most/);
    // One use: never changed.
    const once = await granted(w, s, "s3", "Hourly", w.alice, { scope: "once", timeout: undefined, exp: T0 + 3600 });
    assert.equal((await s.secrets.grantsFor(WS, w.state, view(w.alice))).find((x) => x.id === once.id)!.canAmend, false);
    assert.match(s.secrets.amendGrant(w.state, view(w.alice), amend(w.alice, once.id))!.error, /one use/);
    // Run out: gone, not brought back.
    s.advance(3601);
    assert.equal(s.secrets.amendGrant(w.state, view(w.alice), amend(w.alice, hourly.id, { at: T0 + 3601 }))!.status, 404);
    assert.equal((s.secrets.revokeGrant(w.state, view(w.alice), revoke(w.alice, hourly.id, "grant", { at: T0 + 3601 })) as { status: number; error: string }).status, 404);
  } finally { s.close(); }
});

test("shortened, a grant ends then; the change carried to the next process with when it was signed", async () => {
  const w = world();
  const s = station(w);
  try {
    const r = await granted(w, s, "s1", "API Token (demo)", w.alice);
    assert.equal(s.secrets.amendGrant(w.state, view(w.alice), amend(w.alice, r.id, { at: T0 + 10, exp: T0 + 70, timeout: { kind: "fixed", seconds: 60 } })), null);
    const next = s.make();
    next.carry(s.secrets.carried());
    assert.equal(next.keeper.find(r.id, false)!.amendAt, T0 + 10);
    assert.match(next.amendGrant(w.state, view(w.alice), amend(w.alice, r.id, { at: T0 + 10 }))!.error, /older than the grant/);
    s.advance(71);
    assert.equal(typeof next.keeper.usable("s1", r.id), "string");
    assert.deepEqual(await next.grantsFor(WS, w.state, view(w.alice)), []);
  } finally { s.close(); }
});

test("a sign-in taken back leaves the chat's browser; given another end, its browser keeps it so long", async () => {
  const w = world();
  const s = station(w);
  try {
    const r = await granted(w, s, "s1", "Example sign-in", w.alice, { hosts: ["example.com"], scope: "hour", timeout: { kind: "fixed", seconds: 3600 }, exp: T0 + 3600 }, { mode: "browser" });
    assert.equal(s.secrets.amendGrant(w.state, view(w.alice), amend(w.alice, r.id, { at: T0 + 10, exp: T0 + 310, timeout: { kind: "fixed", seconds: 300 } })), null);
    assert.deepEqual(s.browser.filter((x) => x.startsWith("extend")), [`extend s1 ${r.id} ${T0 + 310}`], "shortened in the browser too");
    assert.ok("revoked" in s.secrets.revokeGrant(w.state, view(w.alice), revoke(w.alice, r.id, "grant", { at: T0 + 20 })));
    assert.deepEqual(s.browser.filter((x) => x.startsWith("revoke")), [`revoke s1 ${r.id}`]);
    const audit = s.secrets.audit(WS, VAULT).map((a) => a.kind);
    assert.ok(audit.includes("amended") && audit.includes("revoked"));
  } finally { s.close(); }
});

test("a grant taken back ends its command on the station it runs on", async () => {
  const w = world();
  const s = station(w);
  try {
    const r = await granted(w, s, "s1", "Hourly", w.alice, { scope: "hour", timeout: { kind: "fixed", seconds: 3600 }, exp: T0 + 3600, mode: "env" }, { mode: "env", station: "studio" });
    const running = s.secrets.run("s1", { grant: r.id, command: "true", cwd: "/tmp", timeoutMs: 60_000 });
    running.catch(() => {});
    for (let i = 0; i < 20 && !s.asked.some((a) => (a as any).method === "vault.run"); i++) await new Promise((x) => setImmediate(x));
    const run = s.asked.find((a) => (a as any).method === "vault.run") as { id: string };
    assert.ok(run, "sent to the other station");
    assert.ok("revoked" in s.secrets.revokeGrant(w.state, view(w.alice), revoke(w.alice, r.id, "grant")));
    assert.deepEqual(s.asked.filter((a) => (a as any).method === "vault.revoke"), [{ method: "vault.revoke", workspace: WS, id: run.id }]);
  } finally { s.close(); }
});

test("the station's shared grant: taken back with the chats' taken from it (cascade), or alone; a chat's all at once", async () => {
  const w = world();
  const s = station(w);
  try {
    const source = await granted(w, s, "s1", "API Token (demo)", w.alice, { mine: true });
    s.open("s2");
    assert.match(await s.secrets.ask("s2", { item: "API Token (demo)", reason: "x" }), /^Granted at once/);
    s.open("s3");
    assert.match(await s.secrets.ask("s3", { item: "API Token (demo)", reason: "x" }), /^Granted at once/);
    const listed = await s.secrets.grantsFor(WS, w.state, view(w.alice));
    assert.equal(listed.filter((g) => g.reusedFrom === source.id).length, 2);
    // A pool's change: for the chat, with a timeout; its approval's end follows.
    assert.match(s.secrets.amendGrant(w.state, view(w.alice), amend(w.alice, source.id, { kind: "pool" }))!.error, /for the chat, with a timeout/);
    assert.equal(s.secrets.amendGrant(w.state, view(w.alice), amend(w.alice, source.id, { kind: "pool", scope: "chat", exp: T0 + 10 + 7200, timeout: { kind: "fixed", seconds: 7200 } })), null);
    const pool = (await s.secrets.grantsFor(WS, w.state, view(w.alice))).find((g) => g.isPool)!;
    assert.deepEqual([pool.expiresAt, pool.mineEnd], [T0 + 10 + 7200, T0 + 10 + 30 * 86400]);
    // A chat taken from it is never given an end past its approval's.
    const child = listed.find((g) => g.session === "s2")!;
    assert.match(s.secrets.amendGrant(w.state, view(w.alice), amend(w.alice, child.id, { scope: "chat", exp: T0 + 10 + 30 * 86400, timeout: { kind: "fixed", seconds: 30 * 86400 } }))!.error, /ends with it/);
    // Taken back alone (cascade false): the chats keep theirs.
    const before = s.changed.length;
    assert.ok("revoked" in s.secrets.revokeGrant(w.state, view(w.alice), revoke(w.alice, source.id, "pool", { cascade: false, at: T0 + 20 })));
    assert.ok(s.changed.length > before, "told");
    let now = await s.secrets.grantsFor(WS, w.state, view(w.alice));
    assert.deepEqual([now.some((g) => g.isPool), now.filter((g) => g.reusedFrom === source.id).length], [false, 2]);
    // A chat's every grant at once.
    assert.ok("revoked" in s.secrets.revokeGrant(w.state, view(w.alice), revoke(w.alice, child.id, "session", { at: T0 + 20 })));
    now = await s.secrets.grantsFor(WS, w.state, view(w.alice));
    assert.deepEqual(now.map((g) => g.session).sort(), ["s1", "s3"]);
  } finally { s.close(); }

  const t = station(w);
  try {
    const source = await granted(w, t, "s1", "API Token (demo)", w.alice, { mine: true });
    t.open("s2");
    assert.match(await t.secrets.ask("s2", { item: "API Token (demo)", reason: "x" }), /^Granted at once/);
    // With cascade (the default), the chats' taken from it go too; the approving chat's own stays.
    assert.ok("revoked" in t.secrets.revokeGrant(w.state, view(w.alice), revoke(w.alice, source.id, "pool")));
    assert.deepEqual((await t.secrets.grantsFor(WS, w.state, view(w.alice))).map((g) => [g.session, g.isPool]), [["s1", false]]);
  } finally { t.close(); }
});

test("the plain library: its owner sees, takes back and changes its grants, unsigned; nobody else", async () => {
  const w = world();
  const p = station(w, { lock: false });
  try {
    p.plain.put({ ws: WS, id: PLAIN_ITEM, owner: "alice@example.com", version: 0, kind: "token", name: "Plain token", fields: { value: TOKEN }, notes: "", listing: { ...w.listing, name: "Plain token", mine: undefined, lasts: "hour" }, at: 1000 });
    p.open("plain");
    assert.match(await p.secrets.ask("plain", { item: "Plain token", reason: "x" }), /^Asked for/);
    const r = p.pendingOf("plain", w.alice);
    assert.equal(r.vault, PLAIN);
    assert.equal(p.secrets.grantPlain(WS, null, "alice@example.com", { request: r.id, scope: "hour", timeout: { kind: "fixed", seconds: 3600 } }), null);
    const listed = await p.secrets.grantsFor(WS, null, view(w.alice));
    assert.deepEqual(listed.map((g) => [g.id, g.vaultScope, g.itemName, g.maxLasts, g.canRevoke, g.canAmend]), [[r.id, "plain", "Plain token", "hour", true, true]]);
    assert.deepEqual(await p.secrets.grantsFor(WS, null, view(w.bob)), []);
    assert.equal((p.secrets.revokeGrantPlain(WS, "bob@example.com", { request: r.id, kind: "grant" }) as { status: number; error: string }).status, 404);
    assert.match(p.secrets.amendGrantPlain(WS, "alice@example.com", { request: r.id, kind: "grant", scope: "chat" })!.error, /hour at most/);
    assert.equal(p.secrets.amendGrantPlain(WS, "alice@example.com", { request: r.id, kind: "grant", scope: "hour", timeout: { kind: "fixed", seconds: 600 } }), null);
    const row = JSON.parse((p.db.prepare("SELECT body FROM vault_grants WHERE ws = ? AND id = ?").get(WS, r.id) as { body: string }).body);
    assert.deepEqual([row.grant.exp, row.grant.timeout], [T0 + 600, { kind: "fixed", seconds: 600 }], "written down as changed");
    assert.equal(p.secrets.amendGrantPlain(WS, "alice@example.com", { request: r.id, kind: "grant", scope: "hour", timeout: { kind: "fixed", seconds: 900 } }), null, "twice in a second");
    assert.ok("revoked" in p.secrets.revokeGrantPlain(WS, "alice@example.com", { request: r.id, kind: "grant" }));
    assert.equal(p.db.prepare("SELECT body FROM vault_grants WHERE ws = ? AND id = ?").get(WS, r.id), undefined, "gone from the store too");
    assert.deepEqual(await p.secrets.grantsFor(WS, null, view(w.alice)), []);
  } finally { p.close(); }
});

/// Another workspace's lock on the same station, `owner` its owner (and so an admin of everything in it).
function lockOf(ws: string, owner: Person) {
  const body = {
    owner: owner.sub, origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: { keys: [] },
    members: [{ sub: owner.sub, email: owner.email, role: "owner" }],
    devices: [{ id: owner.base.hex, sub: owner.sub, kind: "app", label: owner.sub, sign_key: owner.signer.id }],
    passkeys: [], stations: [], gateways: [],
  };
  const e = { v: 1, ws, seq: 0, prev: null, at: 1000, kind: "genesis", body } as Omit<Entry, "sig">;
  return genesis({ ...e, sig: { key: owner.signer.id, alg: "Ed25519" as const, sig: owner.signer.sign(lockBytes(entryHash(e as Entry))) } });
}

test("another workspace's owner, on the same station, neither sees nor changes this workspace's grants", async () => {
  const w = world();
  const s = station(w);
  try {
    const team = await granted(w, s, "s1", "Team token", w.bob, { scope: "hour", timeout: { kind: "fixed", seconds: 3600 }, exp: T0 + 3600 }, { starter: "bob@example.com" });
    const own = await granted(w, s, "s2", "API Token (demo)", w.alice, { mine: true });
    // dan owns workspace B; he signs for B, naming A's grants by their ids.
    const WS_B = "01HZZZZZZZZZZZZZZZZZZZZZZB";
    const b = lockOf(WS_B, w.dan);
    for (const [id, kind] of [[team.id, "grant"], [own.id, "pool"], [own.id, "session"]] as const) {
      assert.equal((s.secrets.revokeGrant(b, view(w.dan), revoke(w.dan, id, kind, { ws: WS_B })) as { status: number }).status, 404, `${kind} of A refused`);
    }
    assert.equal(s.secrets.amendGrant(b, view(w.dan), amend(w.dan, team.id, { ws: WS_B }))!.status, 404);
    assert.equal(s.secrets.amendGrant(b, view(w.dan), amend(w.dan, own.id, { ws: WS_B, kind: "pool", scope: "chat", exp: T0 + 10 + 7200, timeout: { kind: "fixed", seconds: 7200 } }))!.status, 404);
    assert.deepEqual(await s.secrets.grantsFor(WS, b, view(w.dan)), [], "A's grants listed under B's lock: none");
    assert.equal(typeof s.secrets.keeper.usable("s1", team.id), "object", "still held");
    assert.equal((await s.secrets.grantsFor(WS, w.state, view(w.alice))).length, 3);
  } finally { s.close(); }
});

test("a cross-workspace grant is its signer's alone: an email the cloud vouches for is never enough", async () => {
  const w = world();
  const s = station(w);
  try {
    const r = await granted(w, s, "s1", "API Token (demo)", w.alice, { scope: "hour", timeout: { kind: "fixed", seconds: 3600 }, exp: T0 + 3600 });
    const h = s.secrets.keeper.find(r.id, false)!;
    const id = "r_cross";
    s.secrets.keeper.restore({ ...structuredClone(h), request: { ...structuredClone(h.request), id, owner: "alice@example.com", cross: { workspace: "ws-home", workspaceName: "Home", vaultName: "Home vault" } } });
    // bob, with a credential saying alice's email (a cloud making one person another), signing with his own device.
    const forged = { sub: w.bob.sub, email: w.alice.email };
    assert.ok(!(await s.secrets.grantsFor(WS, w.state, forged)).some((g) => g.id === id), "not shown");
    assert.equal((s.secrets.revokeGrant(w.state, forged, revoke(w.bob, id, "grant")) as { status: number }).status, 404);
    assert.equal(s.secrets.amendGrant(w.state, forged, amend(w.bob, id))!.status, 404);
    // Her own device's signer sees and changes it.
    assert.ok((await s.secrets.grantsFor(WS, w.state, view(w.alice))).some((g) => g.id === id && g.canRevoke));
    assert.ok("revoked" in s.secrets.revokeGrant(w.state, view(w.alice), revoke(w.alice, id, "grant")));
  } finally { s.close(); }
});

test("one use spent tells the workspace; a revocation signed the second of its last change is taken", async () => {
  const w = world();
  const s = station(w);
  try {
    const once = await granted(w, s, "s1", "Hourly", w.alice, { scope: "once", timeout: undefined, exp: T0 + 3600 });
    const before = s.changed.length;
    assert.ok(s.secrets.keeper.spend(once.id));
    assert.ok(s.changed.length > before, "told when used");
    const r = await granted(w, s, "s2", "API Token (demo)", w.alice);
    assert.equal(s.secrets.amendGrant(w.state, view(w.alice), amend(w.alice, r.id, { at: T0 + 10 })), null);
    assert.ok("revoked" in s.secrets.revokeGrant(w.state, view(w.alice), revoke(w.alice, r.id, "grant", { at: T0 + 10 })));
  } finally { s.close(); }
});

test("missing grants retain the approved timing and only explain the asking session's own grant", async () => {
  const w = world();
  const s = station(w);
  try {
    const first = s.secrets;
    first.finishHandover(false, "boot-a");
    const r = await granted(w, s, "s1", "API Token (demo)", w.alice);
    const raw = String(s.db.prepare("SELECT body FROM vault_requests WHERE ws=? AND id=?").get(WS, r.id)!.body);
    assert.ok(!raw.includes(TOKEN));
    const body = JSON.parse(raw);
    assert.deepEqual([body.grantedAt, body.grantedScope, body.grantedExp, body.grantedTimeout],
      [T0, "chat", T0 + 3600, { kind: "idle", seconds: 3600 }]);
    const missing = (secrets: Secrets) => String(secrets.keeper.usable("s1", r.id));
    const fresh = s.make();
    assert.match(missing(fresh), /ran out or ended/);
    assert.match(String(fresh.keeper.usable("s2", r.id)), /another session's/);
    assert.match(String(fresh.keeper.usable("s1", "unknown")), /no such grant here/);
    s.advance(1);
    fresh.finishHandover(false, "boot-a");
    assert.match(missing(fresh), /process restarted cold/);
    const reboot = s.make();
    reboot.finishHandover(false, "boot-b");
    assert.match(missing(reboot), /host machine rebooted/);
    const empty = s.make();
    empty.finishHandover(true, "boot-c");
    assert.match(missing(empty), /ran out or ended/);
    assert.deepEqual(s.db.prepare("SELECT detail FROM vault_audit WHERE ws=? AND kind='cold_start' AND vault='' ORDER BY rowid").all(WS).map((row) => row.detail), ["process_cold", "host_reboot"]);
    assert.ok("revoked" in first.revokeGrant(w.state, view(w.alice), revoke(w.alice, r.id, "grant")));
    assert.match(missing(first), /was revoked/);
    assert.match(missing(reboot), /was revoked/);
    assert.match(String(first.keeper.usable("s2", r.id)), /another session's/);
  } finally { s.close(); }
});

test("spent once, archived and fixed expiry retain distinct reasons", async () => {
  const w = world();
  const s = station(w);
  try {
    const once = await granted(w, s, "s1", "Hourly", w.alice, { scope: "once", timeout: undefined, exp: T0 + 3600 });
    const k = s.secrets.keeper;
    assert.ok(k.spend(once.id));
    k.drop(once.id);
    assert.match(String(k.usable("s1", once.id)), /one use and is used/);
    assert.match(String(s.make().keeper.usable("s1", once.id)), /one use or cleared/);
    const archived = await granted(w, s, "s2", "Hourly", w.alice, { scope: "hour" });
    k.end("s2");
    assert.match(String(k.usable("s2", archived.id)), /archived/);
    const fixed = await granted(w, s, "s3", "Hourly", w.alice, { scope: "hour", timeout: { kind: "fixed", seconds: 3600 } });
    s.advance(3600);
    assert.match(String(k.usable("s3", fixed.id)), /fixed 1h/);
    assert.match(String(s.make().keeper.usable("s3", fixed.id)), /fixed 1h/);
  } finally { s.close(); }
});

test("a reused grant and its amended source keep independent deadlines across a reboot", async () => {
  const w = world();
  const s = station(w);
  try {
    s.secrets.finishHandover(false, "a");
    const source = await granted(w, s, "s1", "API Token (demo)", w.alice, { mine: true, timeout: { kind: "fixed", seconds: 3600 } });
    s.open("s2");
    assert.match(await s.secrets.ask("s2", { item: "API Token (demo)", reason: "deploy" }), /^Granted at once/);
    const child = (await s.secrets.grantsFor(WS, w.state, view(w.alice))).find((g) => g.reusedFrom === source.id)!;
    s.advance(1);
    const cold = s.make();
    cold.finishHandover(false, "b");
    assert.match(String(cold.keeper.usable("s2", child.id)), /host machine rebooted/);
    const seconds = 30 * 86400;
    assert.equal(s.secrets.amendGrant(w.state, view(w.alice), amend(w.alice, source.id, {
      scope: "chat", exp: T0 + 10 + seconds, timeout: { kind: "fixed", seconds },
    })), null);
    s.advance(7200);
    cold.finishHandover(false, "c");
    assert.match(String(cold.keeper.usable("s1", source.id)), /host machine rebooted/);
    assert.match(String(cold.keeper.usable("s2", child.id)), /fixed 1h/);
    s.advance(seconds);
    assert.match(String(cold.keeper.usable("s1", source.id)), /fixed 30d/);
  } finally { s.close(); }
});

test("revoking only the shared pool does not revoke the original chat's grant across a reboot", async () => {
  const w = world();
  const s = station(w);
  try {
    s.secrets.finishHandover(false, "a");
    const r = await granted(w, s, "s1", "API Token (demo)", w.alice, { mine: true });
    assert.ok("revoked" in s.secrets.revokeGrant(w.state, view(w.alice), revoke(w.alice, r.id, "pool", { cascade: false })));
    assert.equal(typeof s.secrets.keeper.usable("s1", r.id), "object");
    s.advance(1);
    const cold = s.make();
    cold.finishHandover(false, "b");
    assert.match(String(cold.keeper.usable("s1", r.id)), /host machine rebooted/);
  } finally { s.close(); }
});

test("a pending request stays private and a legacy hour grant expires before the next boot", async () => {
  const w = world();
  const s = station(w);
  try {
    s.secrets.finishHandover(false, "a");
    s.open("s1");
    s.open("s2");
    assert.match(await s.secrets.ask("s1", { item: "Hourly", reason: "deploy" }), /^Asked for/);
    const r = s.pendingOf("s1", w.alice);
    assert.match(String(s.secrets.keeper.usable("s2", r.id)), /no such grant here/);
    s.db.prepare("UPDATE vault_requests SET body=json_remove(body,'$.timeout') WHERE ws=? AND id=?").run(WS, r.id);
    assert.equal(s.secrets.grant(w.state, w.alice.sub, grantOf(w, r, w.alice, { scope: "hour", timeout: undefined })), null);
    s.advance(3601);
    const cold = s.make();
    cold.finishHandover(false, "b");
    assert.equal(cold.keeper.usable("s1", r.id), "this grant ran out: ask again");
  } finally { s.close(); }
});
