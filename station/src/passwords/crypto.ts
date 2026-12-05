// Wire formats and cryptographic tags for third-party password-manager requests, grants, and saves.
// Kept separate from `station/src/vault/` with its own signature tags and seal domain separation.
//
// Canonical wire spec (referenced by `client/core-ts/src/passwords/crypto.ts`
// and `pion/station-host/host_passwords/src/crypto.pion`):
// - Signature (`Sig`): `{ key: "ed25519:<64hex>" | "p256:<b64url>", alg: "Ed25519" | "ES256", sig: "<hex|b64url>" }`.
//   Signed bytes: `utf8("<tag>\0") || sha256(utf8(canonical(withoutSig(obj))))` (same as `secret-run/seal.ts`).
//   Tags: `stillfail-password-grant/1` (grant), `stillfail-password-deny/1` (denial),
//   `stillfail-password-box/1` (device receive box certificate), `stillfail-password-save-complete/1` (save completion).
// - Seal (`secret` on `PasswordGrant` and `sealed[].ct` on `password_save` requests): one-time X25519 ephemeral box:
//   `shared = X25519(ephPriv, boxPub)`, `salt = ephPub (32B) || boxPub (32B)`,
//   `key = HKDF-SHA256(ikm=shared, salt=salt, info=utf8("stillfail-password-seal/1"), len=32)`,
//   `ct = ChaCha20-Poly1305(key, nonce=12x0x00, aad=utf8("<context>"), plain)`,
//   encoded as unpadded `base64url(ephPub || ct)`.
//   Grant AAD: `stillfail-password-grant/1\0<ws>\0<request>`.
//   Save AAD: `stillfail-password-save/1\0<ws>\0<request>`.
// - Sealed grant plaintext (`PasswordSecret`): `{ kind: "token"|"login"|"ssh_key", name: string, provider: string, fields: Record<string,string> }`.
//   Primary field by kind: `token` -> `fields.value`, `login` -> `fields.password` (+ optional `fields.username`),
//   `ssh_key` -> `fields.private_key`.
// - Sealed save plaintext (`PasswordSavePayload`): `{ kind: "token"|"login"|"ssh_key"|"note", fields: Record<string,string>, customFields?: Array<{ name: string, value: string, hidden?: boolean }> }`.
// - Matched item field name: `matchedName` on `PasswordGrant` and `PasswordHistoryEntry`; `matched: { provider, name, kind }` on `PasswordRequest` and card outcomes.
// - Request shape: `{ id, ws, session, chat, owner, query, uri?, kind?, reason, command?, mode, hosts, env?, timeout?, box, at, status, decidedAt?, matched?, uses?, save?, sealed?, saved?, granted? }`.
import { type LockState, deviceEntriesFor } from "../../../shared/lock.ts";
import { type Sig, newBoxPair, openSeal, seal, sealWith, sigShapeOk, signedBytes, signedOk, signerOf, signersOf, usableBoxKey } from "../secret-run/seal.ts";

export { type Sig, newBoxPair, openSeal, seal, sealWith, sigShapeOk, signedBytes, signedOk, signerOf, signersOf, usableBoxKey };

export type PasswordKind = "token" | "login" | "ssh_key";
export type PasswordSaveKind = PasswordKind | "note";
export type PasswordMode = "proxy" | "ssh" | "env" | "file";
export type PasswordScope = "once" | "hour" | "chat";
export type PasswordTimeout = { kind: "idle" | "fixed"; seconds: number };

export const PASSWORD_KINDS: readonly PasswordKind[] = ["token", "login", "ssh_key"];
export const PASSWORD_SAVE_KINDS: readonly PasswordSaveKind[] = ["token", "login", "ssh_key", "note"];
export type PasswordProviderId = "typed" | "bitwarden" | "1password";
export const PASSWORD_PROVIDERS: readonly PasswordProviderId[] = ["typed", "bitwarden", "1password"];
export const PASSWORD_SAVE_PROVIDERS: readonly PasswordProviderId[] = ["bitwarden", "1password"];
export const isPasswordProvider = (v: unknown): v is PasswordProviderId =>
  typeof v === "string" && (PASSWORD_PROVIDERS as readonly string[]).includes(v);
export const isPasswordSaveProvider = (v: unknown): v is PasswordProviderId =>
  typeof v === "string" && (PASSWORD_SAVE_PROVIDERS as readonly string[]).includes(v);
export const PASSWORD_MODES: readonly PasswordMode[] = ["proxy", "ssh", "env", "file"];
export const PASSWORD_SCOPES: readonly PasswordScope[] = ["once", "hour", "chat"];

/// Signature tags for third-party password-manager decisions, box certs, and saves (distinct from `stillfail-vault-*`).
export const PASSWORD_TAG = {
  grant: "stillfail-password-grant/1",
  deny: "stillfail-password-deny/1",
  box: "stillfail-password-box/1",
  saveComplete: "stillfail-password-save-complete/1",
} as const;

/// HKDF info string for one-time X25519 boxes carrying third-party password-manager secrets.
export const PASSWORD_SEAL_INFO = "stillfail-password-seal/1";

/// AEAD additional data binding a sealed grant secret to one workspace and one request id.
export const passwordGrantContext = (ws: string, request: string): string => `stillfail-password-grant/1\0${ws}\0${request}`;

/// AEAD additional data binding a sealed save payload to one workspace and one request id.
export const passwordSaveContext = (ws: string, request: string): string => `stillfail-password-save/1\0${ws}\0${request}`;

/// Device receive box certificate published via `PUT /passwords/boxes` when a device connects a password manager.
/// Completely independent from built-in vault `BoxCert` (`stillfail-vault-box/1`).
export type PasswordBoxCert = {
  v: 1;
  ws: string;
  device: string;
  box: string;
  at: number;
  sig: Sig;
};

/// Custom field descriptor stored in `PasswordSavePayload` (encrypted) vs `PasswordSaveMeta` (names/hidden only).
export type PasswordSaveCustomField = {
  name: string;
  value: string;
  hidden?: boolean;
};

export type PasswordSaveCustomFieldSummary = {
  name: string;
  hidden?: boolean;
};

/// Plaintext payload sealed into `PasswordSealed.ct` (under `passwordSaveContext`) and held in station RAM only.
export type PasswordSavePayload = {
  kind: PasswordSaveKind;
  fields: Record<string, string>;
  customFields?: PasswordSaveCustomField[];
};

/// Ciphertext copy of `PasswordSavePayload` sealed to one registered owner device's `PasswordBoxCert`.
export type PasswordSealed = {
  device: string;
  box: string;
  ct: string;
};

/// Optional immediate `password_run` grant requested alongside `password_save`.
export type PasswordSaveGrantSpec = {
  mode: PasswordMode;
  hosts: string[];
  env?: string;
  command?: string;
  timeout?: PasswordTimeout;
};

/// Non-secret metadata for a `password_save` request, stored in SQLite and sent to approval cards.
export type PasswordSaveMeta = {
  kind: PasswordSaveKind;
  name: string;
  username?: string;
  uri?: string;
  publicKey?: string;
  notes?: string;
  folder?: string;
  customFields?: PasswordSaveCustomFieldSummary[];
  source: "value" | "command" | "path" | "typed";
  path?: string;
  command?: string;
  typed?: true;
  grant?: PasswordSaveGrantSpec;
};

/// Recorded outcome of a completed `password_save` request.
export type PasswordSavedInfo = {
  provider: PasswordProviderId;
  name: string;
  kind: PasswordSaveKind;
  itemId?: string;
  folder?: string;
};

/// Signed completion receipt sent by the approving device after creating the item in the password manager.
export type PasswordSaveComplete = {
  v: 1;
  ws: string;
  request: string;
  provider: PasswordProviderId;
  name: string;
  kind: PasswordSaveKind;
  itemId?: string;
  folder?: string;
  grant?: PasswordGrant;
  at: number;
  sig: Sig;
};

const HEX32 = /^[0-9a-f]{64}$/;
const BOX_CERT_KEYS = new Set(["v", "ws", "device", "box", "at", "sig"]);

/// Validate a `PasswordBoxCert` against `lock` (and optionally `expectedSub`), returning null when valid or an error string.
export function passwordBoxCertOk(lock: LockState, raw: unknown, expectedSub?: string): string | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return "a password box certificate is an object";
  const keys = Object.keys(raw);
  if (keys.length !== BOX_CERT_KEYS.size || !keys.every((k) => BOX_CERT_KEYS.has(k))) {
    return "a password box certificate is {v: 1, ws, device, box, at, sig}";
  }
  const c = raw as Partial<PasswordBoxCert>;
  if (c.v !== 1 || c.ws !== lock.ws) return "a password box certificate is of this workspace";
  if (typeof c.device !== "string" || !HEX32.test(c.device)) return "a password box certificate's device is a 32-byte hex id";
  if (typeof c.box !== "string" || !usableBoxKey(c.box)) return "a password box certificate's box is a usable x25519 key";
  if (typeof c.at !== "number" || !Number.isSafeInteger(c.at) || c.at < 0) return "a password box certificate's at is a whole number";
  if (!sigShapeOk(c.sig)) return "a password box certificate's sig is invalid";
  const entries = deviceEntriesFor(lock, c.device);
  const matching = entries.filter(
    (e) =>
      e.device.kind === "app" &&
      e.device.own &&
      lock.members.has(e.device.sub) &&
      e.device.sign_key === c.sig!.key &&
      (expectedSub === undefined || e.device.sub === expectedSub),
  );
  if (matching.length === 0) {
    return "a password box certificate must be signed by an own app device of the member currently on the lock";
  }
  if (!signedOk(c as PasswordBoxCert, PASSWORD_TAG.box)) return "the password box certificate's signature is invalid";
  return null;
}

/// Every member `sub` on `lock` whose own app device owns `cert` (empty if `cert` is invalid against `lock`).
export function passwordBoxCertOwners(lock: LockState, cert: PasswordBoxCert): string[] {
  if (passwordBoxCertOk(lock, cert) !== null) return [];
  const out: string[] = [];
  for (const e of deviceEntriesFor(lock, cert.device)) {
    if (e.device.kind !== "app" || !e.device.own || !lock.members.has(e.device.sub)) continue;
    if (e.device.sign_key !== cert.sig.key) continue;
    if (!out.includes(e.device.sub)) out.push(e.device.sub);
  }
  return out;
}

/// Seal a `PasswordSavePayload` for one registered owner device.
export function sealPasswordSave(cert: Pick<PasswordBoxCert, "device" | "box">, ws: string, requestId: string, payload: PasswordSavePayload): PasswordSealed {
  const ct = seal(cert.box, Buffer.from(JSON.stringify(payload), "utf8"), passwordSaveContext(ws, requestId), PASSWORD_SEAL_INFO);
  return { device: cert.device, box: cert.box, ct };
}

/// One recorded use of a granted password-manager credential on this station.
export type PasswordUseEntry = {
  at: number;
  command: string;
  host?: string;
};

/// What an agent asks for from (or to save into) the person's password manager.
/// For `password_use`, the station keeps no listing and no copy. For `password_save`, SQLite stores only
/// `sealed[]` ciphertexts encrypted to the owner's lock-verified device receive keys (never plaintext).
export type PasswordRequest = {
  id: string;
  ws: string;
  session: string;
  chat: string;
  owner: string;
  query: string;
  uri?: string;
  kind?: PasswordKind;
  reason: string;
  command?: string;
  mode: PasswordMode;
  hosts: string[];
  env?: string;
  timeout?: PasswordTimeout;
  box: string;
  at: number;
  status: "pending" | "granted" | "saved" | "denied" | "expired" | "withdrawn";
  decidedAt?: number;
  matched?: { provider: string; name: string; kind: PasswordKind };
  uses?: PasswordUseEntry[];
  save?: PasswordSaveMeta;
  sealed?: PasswordSealed[];
  saved?: PasswordSavedInfo;
  granted?: true;
  thread?: number;
  cardTs?: string;
};

/// Compact local history record returned to the owner's settings page.
export type PasswordHistoryEntry = {
  id: string;
  ws: string;
  session: string;
  chat: string;
  query: string;
  uri?: string;
  kind?: PasswordSaveKind;
  action?: "use" | "save";
  mode: PasswordMode;
  hosts: string[];
  status: PasswordRequest["status"];
  at: number;
  decidedAt?: number;
  provider?: string;
  matchedName?: string;
  uses: PasswordUseEntry[];
};

/// Plaintext secret sealed by the approving device to `request.box` under `passwordGrantContext`.
export type PasswordSecret = {
  kind: PasswordKind;
  name: string;
  provider: string;
  fields: Record<string, string>;
};

/// Signed grant returned by the approving device.
export type PasswordGrant = {
  v: 1;
  ws: string;
  request: string;
  mode: PasswordMode;
  hosts: string[];
  scope: PasswordScope;
  exp: number;
  timeout?: PasswordTimeout;
  provider: string;
  matchedName: string;
  secret: string;
  at: number;
  sig: Sig;
};

/// Signed denial returned by the approving device.
export type PasswordDeny = {
  v: 1;
  ws: string;
  request: string;
  reason?: string;
  at: number;
  sig: Sig;
};

/// Extract the primary secret value from a decrypted `PasswordSecret`, or null when absent/empty.
export function passwordValueOf(secret: PasswordSecret): string | null {
  const f = secret.fields ?? {};
  const v = secret.kind === "ssh_key" ? f.private_key : secret.kind === "login" ? f.password : f.value;
  return typeof v === "string" && v !== "" ? v : null;
}

/// Extract the non-secret username from a `login` `PasswordSecret`, or null for other kinds.
export function passwordAccountOf(secret: PasswordSecret): string | null {
  const u = secret.kind === "login" ? secret.fields?.username : undefined;
  return typeof u === "string" && u !== "" ? u : null;
}
