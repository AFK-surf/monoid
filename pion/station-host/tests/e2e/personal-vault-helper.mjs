// A workspace's vault where the workspace is not in security mode, as the binary keeps it (src/cloud/vault-lock.ts,
// Cloud `vaultLock`): its members' own locks, each begun by an app device of theirs (`person`), kept in
// mesh/person-chains.json, and what that device's app writes and signs into the vault (box certificates, vaults, items,
// grants, denials) the way station/test/vault-personal-lock.test.ts writes them. The station learns a member's email
// from their hello at the member door; their chats' secrets are theirs to keep and decide from that device alone.
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign as nodeSign } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { entryHash, signedBytes as lockBytes } from "../../../../shared/lock.ts";
import { TAG, encryptWith, grantContext, itemContext, keyContext, newBoxPair, openSeal, saveContext, seal, signedBytes } from "../../../../station/test/support/vault/crypto.ts";
import { VaultStore } from "../../../../station/test/support/vault/store.ts";

/** An Ed25519 key: its hex, its id (`ed25519:<hex>`) and a signer. */
export function edKey() {
  const key = generateKeyPairSync("ed25519").privateKey;
  const hex = Buffer.from(createPublicKey(key).export({ format: "jwk" }).x, "base64url").toString("hex");
  return { hex, id: `ed25519:${hex}`, sign: (bytes) => nodeSign(null, bytes, key).toString("hex") };
}

/** The Ed25519 key of a 32-byte seed: the key an iroh endpoint bound with that seed is (its id, `hex`). */
export function seedKey(seed) {
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
  const hex = Buffer.from(createPublicKey(key).export({ format: "jwk" }).x, "base64url").toString("hex");
  return { hex, id: `ed25519:${hex}`, sign: (bytes) => nodeSign(null, bytes, key).toString("hex") };
}

/** `o` signed under `tag` by `key`, as the app signs a vault's records. */
export const signedBy = (o, tag, key) => ({ ...o, sig: { key: key.id, alg: "Ed25519", sig: key.sign(signedBytes(o, tag)) } });

/** A random ULID after `prefix` (`v_`, `i_`). */
export function ulidOf(prefix) {
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  return prefix + "01H" + [...randomBytes(23)].map((b) => alphabet[b % 32]).join("");
}

/**
 * A person's own lock begun by one app device: its log's key, its base key (the device's id: the member door's
 * endpoint bound with `seed`, so the door is that device), the signer it signs the workspace's things with and its box
 * key pair; its box certificate for `ws`.
 */
export function person(sub, ws, { at = 1000, seed = randomBytes(32) } = {}) {
  const p = { sub, ws, seed, log: edKey(), base: seedKey(seed), signer: edKey(), box: newBoxPair() };
  const e = { v: 1, ws: `person:${sub}`, seq: 0, prev: null, at, kind: "genesis", body: { sub, device: { key: p.log.id, id: p.base.hex, label: sub, sign_key: p.signer.id } } };
  const chain = [{ ...e, sig: { key: p.log.id, alg: "Ed25519", sig: p.log.sign(lockBytes(entryHash(e))) } }];
  return { ...p, chain, genesis: entryHash(chain[0]), cert: (boxAt = at) => signedBy({ v: 1, ws, device: p.base.hex, box: p.box.pub, at: boxAt }, TAG.box, p.signer) };
}

/** The people's own logs as the station keeps them, heard in `ws` (written before it starts). */
export function writePersonChains(data, people) {
  mkdirSync(join(data, "mesh"), { recursive: true });
  const chains = {}, heard = {};
  for (const p of people) {
    chains[p.genesis] = p.chain;
    heard[p.genesis] = [...new Set([...(heard[p.genesis] ?? []), p.ws])];
  }
  writeFileSync(join(data, "mesh", "person-chains.json"), JSON.stringify({ chains, heard }));
}

/**
 * The vault of a person's app on the station's store (`db`, its stillfail.db): their device's box certificate, a
 * personal vault of theirs keyed to it, and items in it (`put`), as the app writes them once its vault is on.
 */
export function personalVault(db, p, { name = `${p.sub}'s vault`, at = 1000 } = {}) {
  const store = new VaultStore(db);
  const id = ulidOf("v_");
  const key = new Uint8Array(randomBytes(32));
  const cert = p.cert(at);
  store.putBox(cert);
  store.putVault(signedBy({ v: 1, ws: p.ws, id, seq: 0, owner: p.sub, name, members: [p.sub], epoch: 0, keys: [{ cert, wrapped: seal(cert.box, key, keyContext(p.ws, id, 0)) }], at }, TAG.vault, p.signer));
  return {
    id,
    name,
    /** An item of the vault: its listing as the agent sees it, its secret sealed with the vault's key alone. */
    put({ name: itemName, kind = "token", modes = ["env"], hosts = [], env, about, lasts, fields, id: itemId = ulidOf("i_"), version = 0 }) {
      const listing = { name: itemName, kind, modes, hosts, ...(env ? { env } : {}), ...(about ? { about } : {}), ...(lasts ? { lasts } : {}) };
      const secret = { kind, name: itemName, fields };
      const ct = encryptWith(key, Buffer.from(JSON.stringify(secret)), itemContext(p.ws, id, itemId, version, 0), new Uint8Array(randomBytes(12)));
      store.putItem(signedBy({ v: 1, ws: p.ws, vault: id, id: itemId, version, epoch: 0, ct, listing, at }, TAG.item, p.signer));
      return { id: itemId, listing, secret };
    },
    /** The item deleted (its next `version`), as the app deletes it. */
    remove(itemId, version) {
      store.putItem(signedBy({ v: 1, ws: p.ws, vault: id, id: itemId, version, epoch: 0, deleted: true, ct: "", at }, TAG.item, p.signer));
    },
  };
}

/** What a request to keep a secret sealed to `p`'s device carries (its fields), opened by their app. */
export function openSaved(p, request) {
  const sealed = (request.sealed ?? []).find((s) => s.box === p.box.pub);
  if (sealed === undefined) return null;
  return JSON.parse(Buffer.from(openSeal(p.box.priv, sealed.secret, saveContext(p.ws, request.id))).toString("utf8"));
}

/**
 * The grant `p`'s app signs for a request (`request`, as GET /vault/requests shows it) of item `item` (from `put`):
 * the secret sealed to the request's box, for `scope`, until `exp`; but once, with the timeout the request asks.
 */
export function grantFor(p, request, item, { scope = "once", exp, at = Math.floor(Date.now() / 1000), vault = request.vault, timeout = scope === "once" ? undefined : request.timeout, mine } = {}) {
  const until = exp ?? at + (scope === "once" ? 600 : timeout?.seconds ?? 3600);
  return signedBy({
    v: 1, ws: p.ws, request: request.id, vault, item: item.id, mode: request.mode, hosts: request.hosts ?? [], scope, exp: until,
    secret: seal(request.box, Buffer.from(JSON.stringify(item.secret)), grantContext(p.ws, request.id)), at,
    ...(timeout ? { timeout } : {}), ...(mine !== undefined ? { mine } : {}),
  }, TAG.grant, p.signer);
}

/** `p`'s app turning a request down. */
export const denialFor = (p, request, at = Math.floor(Date.now() / 1000)) => signedBy({ v: 1, ws: p.ws, request: request.id, at }, TAG.deny, p.signer);
