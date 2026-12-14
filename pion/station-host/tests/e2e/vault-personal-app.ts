// A member's still.fail app keeping and giving secrets in a workspace without security mode (station/src/vault/
// secrets.ts with Cloud `vaultLock`'s members' own locks; vault-personal-lock.test.ts `person`): their own lock begun by
// the app's device (`POST /lock/person`), its box key (`PUT /vault/boxes`) and a personal vault keyed to it
// (`PUT /vault/vaults`); a secret an agent asked to keep opened from what was sealed to that box, written into the vault
// (`PUT /vault/items`) and kept (`POST /vault/saves`); a use granted sealed to its request's box (`POST /vault/grants`).
import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, randomBytes, sign as nodeSign } from "node:crypto";
import { type Entry, entryHash, signedBytes as lockBytes } from "../../../../shared/lock.ts";
import { type Sig, TAG, encryptWith, grantContext, itemContext, keyContext, newBoxPair, openSeal, saveContext, seal, signedBytes } from "../../../../station/src/vault/crypto.ts";

export function edKey() {
  const key = generateKeyPairSync("ed25519").privateKey;
  const hex = Buffer.from(createPublicKey(key).export({ format: "jwk" }).x as string, "base64url").toString("hex");
  return { hex, id: `ed25519:${hex}`, sign: (bytes: Buffer | Uint8Array) => nodeSign(null, bytes, key).toString("hex") };
}
export type EdKey = ReturnType<typeof edKey>;

export function signedBy<T extends Record<string, unknown>>(o: T, tag: string, key: EdKey): T & { sig: Sig } {
  return { ...o, sig: { key: key.id, alg: "Ed25519", sig: key.sign(signedBytes(o, tag)) } };
}

export type Asked = { status: number; text: string; json: any };
export type Ask = (method: string, path: string, body?: unknown) => Promise<Asked>;

const ULID = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ulidOf = (bytes: Buffer) => [...bytes].slice(0, 26).map((b) => ULID[b % 32]).join("").padEnd(26, "0");
const now = () => Math.floor(Date.now() / 1000);

/// `sub`'s app on device `device` (its endpoint's id) in workspace `ws`, reaching the station through `ask`.
export function personalApp(ws: string, sub: string, device: string, ask: Ask) {
  const log = edKey();
  const signer = edKey();
  const box = newBoxPair();
  const vault = `v_${ulidOf(randomBytes(32))}`;
  const vaultKey = new Uint8Array(randomBytes(32));
  const g = { v: 1, ws: `person:${sub}`, seq: 0, prev: null, at: now(), kind: "genesis", body: { sub, device: { key: log.id, id: device, label: sub, sign_key: signer.id } } } as Omit<Entry, "sig">;
  const chain = [{ ...g, sig: { key: log.id, alg: "Ed25519" as const, sig: log.sign(lockBytes(entryHash(g as Entry))) } }];
  /// What was kept of each item here, as the app knows it (its vault's plaintext): what a grant gives.
  const kept = new Map<string, { kind: string; name: string; fields: Record<string, string> }>();
  const listings = new Map<string, { version: number; listing: Record<string, unknown> }>();
  const ok = (r: Asked, what: string) => assert.equal(r.status, 200, `${what}: ${r.text}`);

  /// Their own lock, box key and personal vault brought to the station.
  const setUp = async () => {
    ok(await ask("POST", "/lock/person", { chain }), "POST /lock/person");
    const cert = signedBy({ v: 1 as const, ws, device, box: box.pub, at: now() }, TAG.box, signer);
    ok(await ask("PUT", "/vault/boxes", cert), "PUT /vault/boxes");
    const v = signedBy({ v: 1 as const, ws, id: vault, seq: 0, owner: sub, name: "Personal", members: [sub], epoch: 0, keys: [{ cert, wrapped: seal(box.pub, vaultKey, keyContext(ws, vault, 0)) }], at: now() }, TAG.vault, signer);
    ok(await ask("PUT", "/vault/vaults", v), "PUT /vault/vaults");
  };
  /// A request waiting for this person, as their app reads it.
  const request = async (id: string) => {
    const r = await ask("GET", "/vault/requests");
    ok(r, "GET /vault/requests");
    return (r.json.requests as any[]).find((x) => x.id === id) ?? assert.fail(`no request ${id} waiting: ${r.text}`);
  };
  /// The secret request `id` asked to keep, kept in their vault: opened from what was sealed to their box (or `typed` in
  /// on the card), its item written, the save approved (with `grant`, the chat's grant of it).
  const keep = async (id: string, opts: { typed?: Record<string, string>; grant?: boolean } = {}) => {
    const req = await request(id);
    assert.ok(req.save, `request ${id} keeps a secret`);
    const fields: Record<string, string> = opts.typed ?? JSON.parse(Buffer.from(openSeal(box.priv, (req.sealed as any[]).find((s) => s.box === box.pub)!.secret, saveContext(ws, id))).toString());
    const plain = { kind: req.save.kind as string, name: req.save.name as string, fields };
    const listing = { name: req.save.name, kind: req.save.kind, modes: req.save.modes, hosts: req.save.hosts ?? [], ...(req.save.env ? { env: req.save.env } : {}), ...(req.save.about ? { about: req.save.about } : {}) };
    ok(await ask("PUT", "/vault/items", itemOf(req.item, 0, plain, listing)), "PUT /vault/items");
    kept.set(req.item, plain);
    listings.set(req.item, { version: 0, listing });
    const grant = opts.grant ? grantOf({ ...req, vault }, "chat") : undefined;
    return { ...(await ask("POST", "/vault/saves", { request: id, vault, ...(grant ? { grant } : {}) })), item: req.item as string, fields };
  };
  /// An item's version as this app writes it: its fields encrypted with the vault's key (none, deleted).
  const itemOf = (id: string, version: number, plain: { kind: string; name: string; fields: Record<string, string> } | null, listing: Record<string, unknown>) => signedBy({
    v: 1 as const, ws, vault, id, version, epoch: 0, ...(plain === null ? { deleted: true as const } : {}),
    ct: plain === null ? "" : encryptWith(vaultKey, Buffer.from(JSON.stringify({ ...plain, notes: listing.about ?? "" })), itemContext(ws, vault, id, version, 0), new Uint8Array(randomBytes(12))),
    ...(plain === null ? {} : { listing }), at: now(),
  }, TAG.item, signer);
  /// The request `id` to rename an item or say what it is, approved: the item's next version says so.
  const describe = async (id: string) => {
    const req = await request(id);
    const was = listings.get(req.item) ?? assert.fail(`item ${req.item} not kept by this app`);
    const listing = { ...was.listing, name: req.describe.name, about: req.describe.about };
    ok(await ask("PUT", "/vault/items", itemOf(req.item, was.version + 1, { ...kept.get(req.item)!, name: req.describe.name }, listing)), "PUT /vault/items");
    listings.set(req.item, { version: was.version + 1, listing });
    return ask("POST", "/vault/described", { request: id });
  };
  /// The request `id` to delete an item, approved: its deleted version written.
  const remove = async (id: string) => {
    const req = await request(id);
    const was = listings.get(req.item) ?? assert.fail(`item ${req.item} not kept by this app`);
    ok(await ask("PUT", "/vault/items", itemOf(req.item, was.version + 1, null, was.listing)), "PUT /vault/items");
    return ask("POST", "/vault/removed", { request: id });
  };
  const grantOf = (req: any, scope: string, timeout?: { kind: string; seconds: number }) => signedBy({
    v: 1 as const, ws, request: req.id, vault: req.vault, item: req.item, mode: req.mode, hosts: req.hosts ?? [], scope, exp: now() + 3600,
    secret: seal(req.box, Buffer.from(JSON.stringify(kept.get(req.item) ?? assert.fail(`item ${req.item} not kept by this app`))), grantContext(ws, req.id)),
    at: now(), ...(timeout ? { timeout } : {}),
  }, TAG.grant, signer);
  /// The use request `id` asked granted for `scope`, with the timeout it asked for (or `timeout`).
  const grant = async (id: string, scope = "hour", timeout?: { kind: string; seconds: number }) => {
    const req = await request(id);
    return ask("POST", "/vault/grants", grantOf(req, scope, scope === "once" ? undefined : timeout ?? req.timeout));
  };
  /// The request `id` turned down.
  const deny = async (id: string) => ask("POST", "/vault/denials", signedBy({ v: 1 as const, ws, request: id, at: now() }, TAG.deny, signer));
  return { sub, device, vault, box, signer, setUp, request, keep, describe, remove, grant, deny };
}
