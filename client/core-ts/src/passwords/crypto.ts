// Wire formats and cryptographic primitives for third-party password manager grants and denials.
// Mirrors `station/src/passwords/crypto.ts` and `pion/station-main/packages/station_passwords/src/crypto.pion`.
// Separate from the built-in vault (`stillfail-password-grant/1`, `stillfail-password-deny/1`, `stillfail-password-seal/1`).
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { type Signer, canonical } from "../lock.ts";
import { base64url, hex, utf8 } from "../util.ts";

export const PASSWORD_TAG = {
  grant: "stillfail-password-grant/1",
  deny: "stillfail-password-deny/1",
} as const;

export const PASSWORD_SEAL_INFO = "stillfail-password-seal/1";

export type PasswordMode = "proxy" | "env" | "ssh" | "file";
export type PasswordKind = "token" | "login" | "ssh_key";

export type PasswordSecret = {
  kind: PasswordKind;
  fields: Record<string, string>;
};

export type PasswordGrant = {
  v: 1;
  ws: string;
  request: string;
  provider: string;
  itemName: string;
  mode: PasswordMode;
  hosts: string[];
  scope: "once";
  exp: number;
  secret: string;
  at: number;
  by: string;
  sig: string;
};

export type PasswordDeny = {
  v: 1;
  ws: string;
  request: string;
  at: number;
  by: string;
  sig: string;
};

export type PasswordRequest = {
  id: string;
  ws: string;
  chat: string;
  session: string;
  owner: string;
  name?: string;
  uri?: string;
  kind?: PasswordKind;
  reason: string;
  command: string;
  mode: PasswordMode;
  hosts: string[];
  box: string;
  at: number;
  status: "pending" | "granted" | "denied" | "expired" | "withdrawn";
  provider?: string;
  itemName?: string;
};

export function passwordGrantContext(ws: string, request: string): string {
  return `${PASSWORD_TAG.grant}\0${ws}\0${request}`;
}

function fromHex(h: string): Uint8Array {
  if (h.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(h)) throw new Error("not hex");
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/// Seal `plain` to a station's one-time request box (`x25519:<hex>`) using `PASSWORD_SEAL_INFO`.
export function sealPasswordSecret(to: string, plain: Uint8Array, context: string, eph: Uint8Array): string {
  if (!to.startsWith("x25519:")) throw new Error("box key is not x25519");
  const pub = fromHex(to.slice(7));
  if (pub.length !== 32) throw new Error("box key is not 32 bytes");
  const ephPub = x25519.getPublicKey(eph);
  const shared = x25519.getSharedSecret(eph, pub);
  const salt = new Uint8Array(64);
  salt.set(ephPub, 0);
  salt.set(pub, 32);
  const key = hkdf(sha256, shared, salt, utf8(PASSWORD_SEAL_INFO), 32);
  const body = chacha20poly1305(key, new Uint8Array(12), utf8(context)).encrypt(plain);
  const out = new Uint8Array(32 + body.length);
  out.set(ephPub, 0);
  out.set(body, 32);
  return base64url(out);
}

/// Sign a password grant or denial body with the device's lock `Signer` under its domain tag.
export function signPasswordObject<T extends Record<string, unknown>>(
  body: T,
  tag: (typeof PASSWORD_TAG)[keyof typeof PASSWORD_TAG],
  signer: Signer,
): T & { by: string; sig: string } {
  const payload = { ...body, by: signer.id };
  const sig = signer.signBytes(utf8(`${tag}\0${canonical(payload)}`));
  return { ...payload, sig };
}
