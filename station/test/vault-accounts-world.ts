// Two members of a workspace and the vault's routes over a store of their own, for tests of whose a request is: Lin
// (`alice`, the lock's owner) had lin@example.com and has lin.new@example.com now; Mei (`bob`) was given lin@example.com
// after that. Every member's step goes through the routes, as a device's request does.
import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { type Entry, type LockState, entryHash, genesis, signedBytes as lockBytes } from "../../shared/lock.ts";
import type { Request as ApiRequest } from "../src/api/request.ts";
import { routes as requestRoutes } from "../src/api/routes/vault-requests.ts";
import { routes as vaultRoutes } from "../src/api/routes/vault.ts";
import { Cloud } from "../src/cloud/state.ts";
import { type BoxCert, type Request, TAG, certOk, newBoxPair, signedBytes, vaultResetOk } from "../src/vault/crypto.ts";
import { PlainStore } from "../src/vault/plain.ts";
import { handlePutVaultReset } from "../src/vault/reset.ts";
import { Secrets } from "../src/vault/secrets.ts";
import { VaultStore } from "../src/vault/store.ts";

export const WS = "w1", OLD = "lin@example.com", NEW = "lin.new@example.com", MEI = "mei@example.com", VALUE = "sk_made_up", AT = 1_700_001_000_000;
export type Sub = "alice" | "bob";
export type Who = { sub: Sub; email: string };
export const lin: Who = { sub: "alice", email: NEW };

function ed() {
  const key = generateKeyPairSync("ed25519").privateKey;
  const hex = Buffer.from(createPublicKey(key).export({ format: "jwk" }).x as string, "base64url").toString("hex");
  return { hex, id: `ed25519:${hex}`, sign: (bytes: Buffer) => nodeSign(null, bytes, key).toString("hex") };
}

/// `roster`: the email the lock's roster has for each, the one of the day they joined it.
/// `as`: the lock the station goes by instead of that one (none, or a member not in it).
export function world(t: TestContext, roster: Record<Sub, string>, as: (lock: LockState) => LockState | null = (l) => l) {
  const people = { alice: { signer: ed(), base: ed(), box: newBoxPair() }, bob: { signer: ed(), base: ed(), box: newBoxPair() } };
  const e = { v: 1, ws: WS, seq: 0, prev: null, at: 1000, kind: "genesis", body: {
    owner: "alice", origins: ["https://app.example.com"], rp_id: "app.example.com", cloud_keys: { keys: [] },
    members: [{ sub: "alice", email: roster.alice, role: "owner" }, { sub: "bob", email: roster.bob, role: "member" }],
    devices: (["alice", "bob"] as const).map((sub) => ({ id: people[sub].base.hex, sub, kind: "app", label: sub, sign_key: people[sub].signer.id })),
    passkeys: [], stations: [], gateways: [],
  } } as Omit<Entry, "sig">;
  const whole = genesis({ ...e, sig: { key: people.alice.signer.id, alg: "Ed25519" as const, sig: people.alice.signer.sign(lockBytes(entryHash(e as Entry))) } });
  const lock = as(whole);
  const dir = mkdtempSync(join(tmpdir(), "vault-request-accounts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE sessions (key TEXT PRIMARY KEY, ws TEXT);
    CREATE TABLE session_creators (session_key TEXT PRIMARY KEY, email_lower TEXT, sub TEXT NOT NULL, initial_folder TEXT);`);
  const plain = new PlainStore(db), vaults = new VaultStore(db);
  const starters = new Map<string, string>();
  const hub = {
    store: {
      getSession: (k: string) => (starters.has(k) ? { key: k, ws: WS, workspace: "/tmp" } : null),
      starter: (k: string) => starters.get(k) ?? null, participants: () => new Map(), latestThread: () => null, withdrawCard: () => true, subscribe: () => () => {},
    },
    notify: () => {},
  };
  const made = () => {
    const secrets = new Secrets({ db, vaults, plain, home: () => WS, hub: hub as never, data: dir, lock: () => lock, now: () => AT, title: () => "chat" });
    t.after(() => secrets.close());
    return secrets;
  };
  const secrets = made();
  let used = secrets;
  const putReset = (viewer: never, b: unknown) => {
    const cloud = new Cloud(dir, false);
    return handlePutVaultReset({
      db, vaults, cloud, now: () => AT, beginReset: (...a: [string, string, number]) => used.beginReset(...a), endReset: (...a: [string, string, number]) => used.endReset(...a),
      applyResetCleanup: (...a: unknown[]) => (used.applyResetCleanup as (...a: unknown[]) => void)(...a), requestOwners: (ws: string) => used.requestOwners(ws),
    } as never, viewer, b as never, {
      version: () => vaults.version(), vaults: (ws) => vaults.vaults(ws), boxes: (ws) => vaults.boxes(ws), resets: (ws) => vaults.resets(ws),
      certOk: (l, c) => certOk(l, c) === null, resetOk: (l, v) => vaultResetOk(l, v) === null,
    });
  };
  const routes = [
    ...requestRoutes({ secrets, plain, lock: () => lock, events: undefined as never }),
    ...vaultRoutes({ vaults, lock: () => lock, putReset: putReset as never, boxed: (l, c) => used.boxed(l, c), now: () => AT }),
  ];
  const signed = <T extends Record<string, unknown>>(o: T, tag: string, by: Sub) => ({ ...o, sig: { key: people[by].signer.id, alg: "Ed25519" as const, sig: people[by].signer.sign(signedBytes(o, tag)) } });
  const w = {
    dir, db, lock, plain, vaults, secrets, made, signed, device: (sub: Sub) => people[sub].base.hex,
    async ask(who: Who, method: string, path: string, body: unknown = {}, device: string = people[who.sub].base.hex): Promise<{ status: number; body: any }> {
      const route = routes.find((r) => r.method === method && r.pattern.test(path)) ?? assert.fail(`no route ${method} ${path}`);
      const r = { method, path, query: [], headers: {}, body: Buffer.from(JSON.stringify(body)), viewer: { ...who, workspace: WS, role: "member", device }, lang: "en" } as unknown as ApiRequest;
      const a = await route.handle(r, route.pattern.exec(path)!.slice(1));
      return { status: a.status, body: JSON.parse(String(a.body)) };
    },
    /// The device of `sub` says the key it is sealed to, as it turns the vault on.
    boxes(sub: Sub, to: Secrets | null = secrets) {
      const cert = signed({ v: 1 as const, ws: WS, device: people[sub].base.hex, box: people[sub].box.pub, at: 1000 }, TAG.box, sub) as BoxCert;
      vaults.putBox(cert);
      if (lock !== null) to?.boxed(lock, cert);
    },
    /// The same, as the device's own request.
    async putsBox(who: Who) {
      const cert = signed({ v: 1 as const, ws: WS, device: people[who.sub].base.hex, box: people[who.sub].box.pub, at: 1000 }, TAG.box, who.sub);
      const a = await w.ask(who, "PUT", "/vault/boxes", cert);
      assert.equal(a.status, 200, JSON.stringify(a.body));
      await new Promise((r) => setImmediate(r));
    },
    /// Takes up what process `from` left as a station from before left it: a staged secret says its owner's email alone.
    takesUp(from: Secrets): Secrets {
      const c = JSON.parse(JSON.stringify(from.carried()));
      for (const [, , scopes] of c.unsaved) for (const s of scopes ?? []) delete s.sub;
      used = made();
      used.carry(c);
      return used;
    },
    /// `who` starts their own vault over, from a new device of theirs.
    async startsOver(who: Who): Promise<{ status: number; body: any }> {
      const person = (at: number) => {
        const log = ed(), signer = ed();
        const e = { v: 1, ws: `person:${who.sub}`, seq: 0, prev: null, at, kind: "genesis", body: { sub: who.sub, device: { key: log.id, id: log.hex, label: "device", sign_key: signer.id } } } as unknown as Entry;
        const root = entryHash(e);
        return { signer, dev: log.hex, root, chain: [{ ...e, sig: { key: log.id, alg: "Ed25519", sig: log.sign(Buffer.from(lockBytes(root))) } }] };
      };
      const [old, next] = [person(1000), person(1010)];
      mkdirSync(join(dir, "mesh"), { recursive: true });
      writeFileSync(join(dir, "mesh", "cloud.json"), JSON.stringify({ workspace: WS, station: "st1", name: "Willow", origin: "http://127.0.0.1:1", peers: [], joined: [], revocations: [], members: [{ sub: who.sub, email: who.email, role: "owner" }] }));
      writeFileSync(join(dir, "mesh", "person-chains.json"), JSON.stringify({ chains: { [old.root]: old.chain } }));
      const o = { v: 1, kind: "vault.reset", ws: WS, sub: who.sub, gen: 1, prev: "", from: old.root, to: next.root, device: next.dev, at: 2000 };
      const reset = { ...o, sig: { key: next.signer.id, alg: "Ed25519", sig: next.signer.sign(signedBytes(o, TAG.reset)) } };
      return w.ask(who, "PUT", "/vault/reset", { reset, toChain: next.chain }, next.dev);
    },
    status: (id: string) => (db.prepare("SELECT status FROM vault_requests WHERE ws = ? AND id = ?").get(WS, id) as { status: string }).status,
    chat(key: string, email: string, sub: string) {
      starters.set(key, email);
      db.prepare("INSERT INTO sessions VALUES (?, ?)").run(key, WS);
      if (sub !== "") db.prepare("INSERT INTO session_creators (session_key, email_lower, sub) VALUES (?, ?, ?)").run(key, email, sub);
      return key;
    },
    /// secret_save in chat `key`: its request.
    async save(key: string): Promise<Request> {
      await secrets.save(key, { name: "API", kind: "token", reason: "deploys", value: VALUE, cwd: dir });
      return w.request((db.prepare("SELECT id FROM vault_requests WHERE session = ?").get(key) as { id: string }).id);
    },
    request: (id: string) => JSON.parse((db.prepare("SELECT body FROM vault_requests WHERE ws = ? AND id = ?").get(WS, id) as { body: string }).body) as Request,
    sealedTo: (id: string) => (w.request(id).sealed ?? []).map((s) => s.device),
    async sees(who: Who): Promise<string[]> {
      const a = await w.ask(who, "GET", "/vault/requests");
      assert.equal(a.status, 200);
      return a.body.requests.map((r: Request) => r.id);
    },
    denies: (who: Who, id: string) => w.ask(who, "POST", "/vault/denials", signed({ v: 1, ws: WS, request: id, at: AT / 1000 }, TAG.deny, who.sub)),
    /// As a station from before asked it: by the owner's email alone.
    fromBefore(id: string) { db.prepare("UPDATE vault_requests SET body = json_remove(body, '$.ownerSub') WHERE ws = ? AND id = ?").run(WS, id); },
  };
  return w;
}
