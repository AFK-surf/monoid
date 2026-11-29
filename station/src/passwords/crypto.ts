// Wire formats and cryptographic tags for third-party password-manager requests and grants.
// Kept separate from `station/src/vault/` with its own signature tags and seal domain separation.
import { type Sig, newBoxPair, openSeal, seal, sealWith, signedBytes, signedOk, signerOf } from "../secret-run/seal.ts";

export { type Sig, newBoxPair, openSeal, seal, sealWith, signedBytes, signedOk, signerOf };

export type PasswordKind = "token" | "login" | "ssh_key";
export type PasswordMode = "proxy" | "ssh" | "env" | "file";
export type PasswordScope = "once" | "hour" | "chat";
export type PasswordTimeout = { kind: "idle" | "fixed"; seconds: number };

export const PASSWORD_KINDS: readonly PasswordKind[] = ["token", "login", "ssh_key"];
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

/// What an agent asks for from the person's password manager. The station keeps no listing and no copy.
export type PasswordRequest = {
  id: string;
  ws: string;
  session: string;
  chat: string;
  owner: string;
  query: string;
  uri?: string;
  reason: string;
  command?: string;
  mode: PasswordMode;
  hosts: string[];
  env?: string;
  timeout?: PasswordTimeout;
  box: string;
  at: number;
  status: "pending" | "granted" | "denied" | "expired" | "withdrawn";
  matched?: { provider: string; name: string; kind: PasswordKind };
  thread?: number;
  cardTs?: string;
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
