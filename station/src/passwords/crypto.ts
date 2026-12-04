// Wire formats and cryptographic tags for third-party password-manager requests and grants.
// Kept separate from `station/src/vault/` with its own signature tags and seal domain separation.
//
// Canonical wire spec (referenced by `client/core-ts/src/passwords/crypto.ts`
// and historical `git show 487d755fb9:pion/station-main/packages/station_passwords/src/crypto.pion`):
// - Signature (`Sig`): `{ key: "ed25519:<64hex>" | "p256:<b64url>", alg: "Ed25519" | "ES256", sig: "<hex|b64url>" }`.
//   Signed bytes: `utf8("<tag>\0") || sha256(utf8(canonical(withoutSig(obj))))` (same as `secret-run/seal.ts`).
//   Tags: `stillfail-password-grant/1` (grant), `stillfail-password-deny/1` (denial).
// - Seal (`secret` field on `PasswordGrant`): one-time X25519 ephemeral box:
//   `shared = X25519(ephPriv, boxPub)`, `salt = ephPub (32B) || boxPub (32B)`,
//   `key = HKDF-SHA256(ikm=shared, salt=salt, info=utf8("stillfail-password-seal/1"), len=32)`,
//   `ct = ChaCha20-Poly1305(key, nonce=12x0x00, aad=utf8("stillfail-password-grant/1\0<ws>\0<request>"), plain)`,
//   encoded as unpadded `base64url(ephPub || ct)`.
// - Sealed plaintext (`PasswordSecret`): `{ kind: "token"|"login"|"ssh_key", name: string, provider: string, fields: Record<string,string> }`.
//   Primary field by kind: `token` -> `fields.value`, `login` -> `fields.password` (+ optional `fields.username`),
//   `ssh_key` -> `fields.private_key`.
// - Matched item field name: `matchedName` on `PasswordGrant` and `PasswordHistoryEntry`; `matched: { provider, name, kind }` on `PasswordRequest` and card outcomes.
// - Request shape: `{ id, ws, session, chat, owner, query, uri?, kind?, reason, command?, mode, hosts, env?, timeout?, box, at, status, decidedAt?, matched?, uses? }`.
import { type Sig, newBoxPair, openSeal, seal, sealWith, signedBytes, signedOk, signerOf, signersOf } from "../secret-run/seal.ts";

export { type Sig, newBoxPair, openSeal, seal, sealWith, signedBytes, signedOk, signerOf, signersOf };

export type PasswordKind = "token" | "login" | "ssh_key";
export type PasswordMode = "proxy" | "ssh" | "env" | "file";
export type PasswordScope = "once" | "hour" | "chat";
export type PasswordTimeout = { kind: "idle" | "fixed"; seconds: number };

export const PASSWORD_KINDS: readonly PasswordKind[] = ["token", "login", "ssh_key"];
export type PasswordProviderId = "typed" | "bitwarden" | "1password";
export const PASSWORD_PROVIDERS: readonly PasswordProviderId[] = ["typed", "bitwarden", "1password"];
export const isPasswordProvider = (v: unknown): v is PasswordProviderId =>
  typeof v === "string" && (PASSWORD_PROVIDERS as readonly string[]).includes(v);
export const PASSWORD_MODES: readonly PasswordMode[] = ["proxy", "ssh", "env", "file"];
export const PASSWORD_SCOPES: readonly PasswordScope[] = ["once", "hour", "chat"];

/// Signature tags for third-party password-manager decisions (distinct from `stillfail-vault-*`).
export const PASSWORD_TAG = {
  grant: "stillfail-password-grant/1",
  deny: "stillfail-password-deny/1",
} as const;

/// HKDF info string for one-time X25519 boxes carrying third-party password-manager secrets.
export const PASSWORD_SEAL_INFO = "stillfail-password-seal/1";

/// AEAD additional data binding a sealed secret to one workspace and one request id.
export const passwordGrantContext = (ws: string, request: string): string => `stillfail-password-grant/1\0${ws}\0${request}`;

/// One recorded use of a granted password-manager credential on this station.
export type PasswordUseEntry = {
  at: number;
  command: string;
  host?: string;
};

/// What an agent asks for from the person's password manager. The station keeps no listing and no copy.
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
  status: "pending" | "granted" | "denied" | "expired" | "withdrawn";
  decidedAt?: number;
  matched?: { provider: string; name: string; kind: PasswordKind };
  uses?: PasswordUseEntry[];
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
  kind?: PasswordKind;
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
