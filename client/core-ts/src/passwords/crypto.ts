// Wire formats and cryptographic primitives for third-party password manager grants and denials.
// Canonical wire spec: see `station/src/passwords/crypto.ts`.
// Mirrors `station/src/passwords/crypto.ts` (and historical `git show 487d755fb9:pion/station-main/packages/station_passwords/src/crypto.pion`).
// Separate from the built-in vault (`stillfail-password-grant/1`, `stillfail-password-deny/1`, `stillfail-password-seal/1`).
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { type Sig, type Signer, canonical } from "../lock.ts";
import { base64url, fromBase64, fromUtf8, hex, isObject, utf8 } from "../util.ts";

export const PASSWORD_TAG = {
  grant: "stillfail-password-grant/1",
  deny: "stillfail-password-deny/1",
  box: "stillfail-password-box/1",
  save: "stillfail-password-save/1",
  saveComplete: "stillfail-password-save-complete/1",
} as const;

export const PASSWORD_SEAL_INFO = "stillfail-password-seal/1";

export type PasswordMode = "proxy" | "env" | "ssh" | "file";
export type PasswordKind = "token" | "login" | "ssh_key";
export type PasswordSaveKind = PasswordKind | "note";

export type PasswordSecret = {
  kind: PasswordKind;
  name: string;
  provider: string;
  fields: Record<string, string>;
};

export type PasswordBoxCert = {
  v: 1;
  ws: string;
  device: string;
  box: string;
  at: number;
  sig: Sig;
};

export type PasswordSealedSave = {
  device: string;
  signer: string;
  ct: string;
};

export type PasswordSaveCustomField = {
  name: string;
  value: string;
  hidden?: boolean;
};

export type PasswordSavePayload = {
  kind: PasswordSaveKind;
  fields: Record<string, string>;
  customFields?: PasswordSaveCustomField[];
};

export type PasswordSaveMeta = {
  name: string;
  kind: PasswordSaveKind;
  source: "value" | "command" | "path" | "typed";
  path?: string;
  command?: string;
  username?: string;
  uri?: string;
  publicKey?: string;
  notes?: string;
  folder?: string;
  customFields?: { name: string; hidden?: boolean }[];
  typed?: boolean;
  grant?: {
    mode: PasswordMode;
    hosts: string[];
    env?: string;
    command?: string;
    timeout?: { kind: "idle" | "fixed"; seconds: number };
  };
};

export type PasswordGrant = {
  v: 1;
  ws: string;
  request: string;
  provider: string;
  matchedName: string;
  mode: PasswordMode;
  hosts: string[];
  scope: "once";
  exp: number;
  secret: string;
  at: number;
  sig: Sig;
};

export type PasswordSaveComplete = {
  v: 1;
  ws: string;
  request: string;
  provider: "bitwarden" | "1password";
  name: string;
  kind: PasswordSaveKind;
  itemId?: string;
  folder?: string;
  grant?: PasswordGrant;
  at: number;
  sig: Sig;
};

export type PasswordDeny = {
  v: 1;
  ws: string;
  request: string;
  reason?: string;
  at: number;
  sig: Sig;
};

export type PasswordUseEntry = {
  at: number;
  command: string;
  host?: string;
};

export type PasswordRequest = {
  id: string;
  ws: string;
  chat: string;
  session: string;
  owner: string;
  query: string;
  uri?: string;
  kind?: PasswordKind;
  reason: string;
  command?: string;
  mode: PasswordMode;
  hosts: string[];
  box: string;
  at: number;
  status: "pending" | "granted" | "saved" | "denied" | "expired" | "withdrawn";
  decidedAt?: number;
  matched?: { provider: string; name: string; kind: PasswordKind };
  save?: PasswordSaveMeta;
  sealed?: PasswordSealedSave[];
  saved?: { provider: string; name: string; kind: PasswordSaveKind; itemId?: string; folder?: string };
  uses?: PasswordUseEntry[];
};

export type PasswordHistoryEntry = {
  id: string;
  ws: string;
  session: string;
  chat: string;
  query: string;
  uri?: string;
  kind?: PasswordKind;
  reason?: string;
  mode: PasswordMode;
  hosts: string[];
  status: PasswordRequest["status"];
  at: number;
  decidedAt?: number;
  provider?: string;
  matchedName?: string;
  save?: PasswordSaveMeta;
  saved?: { provider: string; name: string; kind: PasswordSaveKind; itemId?: string; folder?: string };
  uses: PasswordUseEntry[];
};

export function passwordGrantContext(ws: string, request: string): string {
  return `${PASSWORD_TAG.grant}\0${ws}\0${request}`;
}

export function passwordSaveContext(ws: string, request: string): string {
  return `${PASSWORD_TAG.save}\0${ws}\0${request}`;
}

export function passwordBoxPublicKey(priv: Uint8Array): string {
  if (priv.length !== 32) throw new Error("box private key must be 32 bytes");
  return `x25519:${hex(x25519.getPublicKey(priv))}`;
}

function fromHex(h: string): Uint8Array {
  if (h.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(h)) throw new Error("not hex");
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function fromBase64url(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(s)) return null;
  const bare = s.replace(/=+$/, "");
  const std = bare.replace(/-/g, "+").replace(/_/g, "/");
  const pad = (4 - (std.length % 4)) % 4;
  return fromBase64(std + "=".repeat(pad));
}

/// Seal `plain` to a one-time or device X25519 box (`x25519:<hex>`) using `PASSWORD_SEAL_INFO`.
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

/// Open a sealed payload encrypted to this device's X25519 private key with `PASSWORD_SEAL_INFO`.
export function openPasswordSeal(priv: Uint8Array, ct: string, context: string): Uint8Array {
  if (priv.length !== 32) throw new Error("box private key must be 32 bytes");
  const raw = fromBase64url(ct);
  if (!raw || raw.length < 32 + 16) throw new Error("sealed payload too short");
  const ephPub = raw.subarray(0, 32);
  const body = raw.subarray(32);
  const pub = x25519.getPublicKey(priv);
  const shared = x25519.getSharedSecret(priv, ephPub);
  const salt = new Uint8Array(64);
  salt.set(ephPub, 0);
  salt.set(pub, 32);
  const key = hkdf(sha256, shared, salt, utf8(PASSWORD_SEAL_INFO), 32);
  return chacha20poly1305(key, new Uint8Array(12), utf8(context)).decrypt(body);
}

/// Find and decrypt this device's entry from `request.sealed` for a pending `password_save`.
export function unsealPasswordSave(
  priv: Uint8Array,
  sealed: readonly PasswordSealedSave[] | undefined,
  deviceId: string,
  signerId: string,
  ws: string,
  request: string,
): PasswordSavePayload | null {
  if (!Array.isArray(sealed) || sealed.length === 0) return null;
  const ctx = passwordSaveContext(ws, request);
  for (const entry of sealed) {
    if (!entry || entry.device !== deviceId) continue;
    if (signerId !== "" && entry.signer !== "" && entry.signer !== signerId) continue;
    try {
      const plain = openPasswordSeal(priv, entry.ct, ctx);
      const parsed = JSON.parse(fromUtf8(plain)) as unknown;
      if (
        isObject(parsed) &&
        (parsed.kind === "token" || parsed.kind === "login" || parsed.kind === "ssh_key" || parsed.kind === "note") &&
        isObject(parsed.fields)
      ) {
        const fields: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed.fields)) {
          if (typeof v === "string") fields[k] = v;
        }
        const customFields: PasswordSaveCustomField[] = [];
        if (Array.isArray(parsed.customFields)) {
          for (const cf of parsed.customFields) {
            if (isObject(cf) && typeof cf.name === "string" && typeof cf.value === "string") {
              customFields.push({
                name: cf.name,
                value: cf.value,
                ...(cf.hidden === true ? { hidden: true } : {}),
              });
            }
          }
        }
        return {
          kind: parsed.kind,
          fields,
          ...(customFields.length > 0 ? { customFields } : {}),
        };
      }
    } catch {
      // try next matching entry if any
    }
  }
  return null;
}

/// Bytes signed for a password grant or denial (identical to vault `signedBytes`):
/// `utf8("<tag>\0") || sha256(utf8(canonical(withoutSig(obj))))`.
export function signedPasswordBytes(o: Record<string, unknown>, tag: (typeof PASSWORD_TAG)[keyof typeof PASSWORD_TAG]): Uint8Array {
  const { sig: _, ...rest } = o;
  const prefix = utf8(`${tag}\0`);
  const digest = sha256(utf8(canonical(rest)));
  const out = new Uint8Array(prefix.length + digest.length);
  out.set(prefix, 0);
  out.set(digest, prefix.length);
  return out;
}

/// Sign a password grant or denial body with the device's lock `Signer` using the vault `Sig` convention.
export function signPasswordObject<T extends Record<string, unknown>>(
  body: T,
  tag: (typeof PASSWORD_TAG)[keyof typeof PASSWORD_TAG],
  signer: Signer,
): T & { sig: Sig } {
  const sig: Sig = {
    key: signer.id,
    alg: "Ed25519",
    sig: signer.signBytes(signedPasswordBytes(body, tag)),
  };
  return { ...body, sig };
}
