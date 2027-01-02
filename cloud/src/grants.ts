// A member's credential: what lets a device into its workspace's stations. An Ed25519-signed JWT naming the account,
// the workspace, its role there, the device's key and the sign-in session it was asked for with. Stations verify it
// offline with the public key they pinned when they enrolled (and check the device against the iroh connection's
// peer), so once a device has one it reaches its stations without still.fail cloud — on a LAN, or with the cloud down —
// until it runs out. It lasts MEMBER_TTL_SEC and a device asks for a new one each day it can; what is revoked
// meanwhile (a member removed, a role changed, a session signed out) stations learn from still.fail cloud (directory.ts).
// Stations accept both generations of issuer/type. Newly issued credentials use stillfail; already issued
// credentials remain valid until expiry or revocation.
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { importJWK, SignJWT, type JWK } from "jose";
import {
  GRANT_MLDSA87_ALG,
  GRANT_MLDSA87_KID,
  GRANT_MLDSA87_KTY,
  MLDSA87_SEED_BYTES,
  decodeBase64UrlStrict,
  encodeBase64Url,
} from "../../shared/pq-sig.ts";
import { nowSeconds, randomSecret, validSecret } from "./auth";
import { fail } from "./directory/types";
import type { EnvBase } from "./env";

export const MEMBER_TTL_SEC = 30 * 24 * 60 * 60;
export const CREDENTIAL_ISSUER = "stillfail-cloud";
export const IDENTITY_TOKEN_TYPE = "monoid-identity+jwt";
export const IDENTITY_TOKEN_TTL_SEC = 120;

export interface IdentityClient {
  id: string;
  audience: string;
  displayName: string;
  redirects: readonly string[];
}

export const IDENTITY_CLIENTS: Readonly<Record<string, IdentityClient>> = {
  "monoid-link": {
    id: "monoid-link",
    audience: "monoid.link",
    displayName: "monoid.link",
    redirects: ["monoidlink://auth/callback"],
  },
};

export function lookupIdentityClient(clientId: unknown): IdentityClient | null {
  if (typeof clientId !== "string" || !Object.hasOwn(IDENTITY_CLIENTS, clientId)) return null;
  return IDENTITY_CLIENTS[clientId]!;
}

export function lookupIdentityAudience(audience: unknown): string | null {
  if (typeof audience !== "string") return null;
  for (const client of Object.values(IDENTITY_CLIENTS)) {
    if (client.audience === audience) return client.audience;
  }
  return null;
}

export function validIdentityRedirect(client: IdentityClient, value: string): boolean {
  if (client.redirects.includes(value)) return true;
  try {
    const url = new URL(value);
    return url.protocol === "http:" && url.hostname === "127.0.0.1" && Number(url.port) > 0 && url.pathname === "/oauth/callback" && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

export interface IdentityTokenClaims {
  audience: string;
  sub: string;
  name: string;
  nonce: string;
}

/**
 * Signs a short-lived, audience-scoped, nonce-bound Ed25519 identity assertion (`monoid-identity+jwt`)
 * reusing the existing grant signing key. Never includes `email`, a picture or any Monoid session identifier.
 */
export async function signIdentityToken(
  env: EnvBase,
  claims: IdentityTokenClaims,
): Promise<{ identity_token: string; token_type: typeof IDENTITY_TOKEN_TYPE; audience: string; expires_at: number }> {
  const audience = lookupIdentityAudience(claims.audience);
  if (!audience) throw new Error("invalid identity audience");
  if (!validSecret(claims.nonce)) throw new Error("invalid identity nonce");
  if (!claims.sub || typeof claims.sub !== "string") throw new Error("invalid identity subject");
  const now = nowSeconds();
  const expires = now + IDENTITY_TOKEN_TTL_SEC;
  const jwk = privateJwk(env);
  const key = await importJWK(jwk, "EdDSA");
  const identity_token = await new SignJWT({
    name: claims.name,
    nonce: claims.nonce,
  })
    .setProtectedHeader({ alg: "EdDSA", typ: IDENTITY_TOKEN_TYPE, kid: jwk.kid })
    .setIssuer(CREDENTIAL_ISSUER)
    .setAudience(audience)
    .setSubject(claims.sub)
    .setIssuedAt(now)
    .setExpirationTime(expires)
    .setJti(randomSecret())
    .sign(key);
  return { identity_token, token_type: IDENTITY_TOKEN_TYPE, audience, expires_at: expires };
}

export interface MemberClaims {
  sub: string;
  email: string;
  name: string;
  ws: string;
  role: string;
  /** The client's iroh public key (hex). */
  device: string;
  /** The sign-in session it was asked for with: signing that session out revokes it. */
  sid: string;
  /** When true (enterprise policy), stations deny file downloads for this credential. */
  no_dl?: true;
}

function privateJwk(env: EnvBase): JWK & { kid: string } {
  const jwk = JSON.parse(env.GRANT_SIGNING_JWK) as JWK & { kid?: string };
  if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || !jwk.d || !jwk.x) throw new Error("grant key misconfigured");
  return { ...jwk, kid: jwk.kid ?? "grant-1" };
}

export type GrantAlg = "EdDSA" | typeof GRANT_MLDSA87_ALG;

export interface GrantMldsa87Jwk {
  kty: typeof GRANT_MLDSA87_KTY;
  alg: typeof GRANT_MLDSA87_ALG;
  kid: string;
  use: "sig";
  pub: string;
}

let cachedPqSeed: string | null = null;
let cachedPqPub: string | null = null;

function mldsa87GrantKeyPair(env: EnvBase): { publicKey: Uint8Array; secretKey: Uint8Array; kid: string } | null {
  const rawSeed = env.GRANT_MLDSA87_SEED?.trim();
  if (!rawSeed) return null;
  const seed = decodeBase64UrlStrict(rawSeed);
  if (!seed || seed.length !== MLDSA87_SEED_BYTES) throw new Error("grant ml-dsa-87 seed misconfigured");
  try {
    const kp = ml_dsa87.keygen(seed);
    cachedPqSeed = rawSeed;
    cachedPqPub = encodeBase64Url(kp.publicKey);
    return { ...kp, kid: GRANT_MLDSA87_KID };
  } finally {
    seed.fill(0);
  }
}

function mldsa87GrantPublicB64(env: EnvBase): string | null {
  const rawSeed = env.GRANT_MLDSA87_SEED?.trim();
  if (!rawSeed) return null;
  if (cachedPqSeed === rawSeed && cachedPqPub !== null) return cachedPqPub;
  const kp = mldsa87GrantKeyPair(env);
  if (!kp) return null;
  try {
    return cachedPqPub!;
  } finally {
    kp.secretKey.fill(0);
  }
}

function signMldsa87Jwt(
  env: EnvBase,
  typ: string,
  payload: Record<string, unknown>,
): string {
  const kp = mldsa87GrantKeyPair(env);
  if (!kp) throw new Error("grant ml-dsa-87 key not configured");
  try {
    const enc = new TextEncoder();
    const head = encodeBase64Url(enc.encode(JSON.stringify({ alg: GRANT_MLDSA87_ALG, typ, kid: kp.kid })));
    const body = encodeBase64Url(enc.encode(JSON.stringify(payload)));
    const sig = ml_dsa87.sign(enc.encode(`${head}.${body}`), kp.secretKey);
    return `${head}.${body}.${encodeBase64Url(sig)}`;
  } finally {
    kp.secretKey.fill(0);
  }
}

/** The public half, as stations fetch it (Ed25519 OKP JWK, plus ML-DSA-87 AKP JWK when configured). */
export function grantKeys(env: EnvBase): { keys: (JWK | GrantMldsa87Jwk)[] } {
  const { d: _secret, ...rest } = privateJwk(env);
  const keys: (JWK | GrantMldsa87Jwk)[] = [{ ...rest, alg: "EdDSA", use: "sig" }];
  const pqPub = mldsa87GrantPublicB64(env);
  if (pqPub !== null) {
    keys.push({
      kty: GRANT_MLDSA87_KTY,
      alg: GRANT_MLDSA87_ALG,
      kid: GRANT_MLDSA87_KID,
      use: "sig",
      pub: pqPub,
    });
  }
  return { keys };
}

/**
 * A member's credential, for MEMBER_TTL_SEC; or until `maxExpiresAt` (seconds) where that is sooner: a member let into an
 * org's workspace only by rules that end holds none past the last of them (directory/orgs.ts `credentialLimit`).
 * `issuedAt` (seconds) is when the Directory decided it (directory.ts `credentialDevice`): a revocation made since covers
 * it, however late or by whatever clock it is signed.
 */
export async function signCredential(
  env: EnvBase,
  claims: MemberClaims,
  alg: GrantAlg = "EdDSA",
  maxExpiresAt?: number,
  issuedAt = nowSeconds(),
): Promise<{ credential: string; issued_at: number; expires_at: number }> {
  const expires = maxExpiresAt !== undefined ? Math.min(issuedAt + MEMBER_TTL_SEC, maxExpiresAt) : issuedAt + MEMBER_TTL_SEC;
  if (expires <= issuedAt) fail(403, "forbidden");
  const { sub, no_dl, ...rest } = claims;
  const payload = no_dl === true ? { ...rest, no_dl: true as const } : rest;
  if (alg === GRANT_MLDSA87_ALG) {
    const credential = signMldsa87Jwt(env, "stillfail-member+jwt", {
      ...payload,
      iss: CREDENTIAL_ISSUER,
      sub,
      iat: issuedAt,
      exp: expires,
    });
    return { credential, issued_at: issuedAt, expires_at: expires };
  }
  const jwk = privateJwk(env);
  const key = await importJWK(jwk, "EdDSA");
  const credential = await new SignJWT(payload)
    .setProtectedHeader({ alg: "EdDSA", typ: "stillfail-member+jwt", kid: jwk.kid })
    .setIssuer(CREDENTIAL_ISSUER)
    .setSubject(sub)
    .setIssuedAt(issuedAt)
    .setExpirationTime(expires)
    .sign(key);
  return { credential, issued_at: issuedAt, expires_at: expires };
}

/**
 * A relay token: what still.fail's own relays (the Cloudflare container's iroh-relay and those on machines of their own)
 * ask a client for before carrying its packets, when their `access.signed_token` is on (relay-entrypoint.sh,
 * docs/operations.md). Signed with the credentials' key under a type of its own (a relay token is never a member's
 * credential, nor the other way round), naming the endpoint it is for, which the relay checks against the key its
 * handshake proved: a token copied off one endpoint is of no use to another. Given to signed-in devices with their
 * credential and to enrolled stations on their presence socket; `acc` / `st` say whose it is, for a relay's quotas
 * or a revocation later (none yet).
 */
export const RELAY_TOKEN_TYPE = "stillfail-relay+jwt";
export const RELAY_TOKEN_TTL_SEC = 30 * 24 * 60 * 60;

export async function signRelayToken(
  env: EnvBase,
  endpoint: string,
  whose: { acc: string } | { st: string },
): Promise<{ token: string; expires_at: number }> {
  const now = nowSeconds();
  const expires = now + RELAY_TOKEN_TTL_SEC;
  const jwk = privateJwk(env);
  const key = await importJWK(jwk, "EdDSA");
  const token = await new SignJWT({ ...whose })
    .setProtectedHeader({ alg: "EdDSA", typ: RELAY_TOKEN_TYPE, kid: jwk.kid })
    .setIssuer(CREDENTIAL_ISSUER)
    .setSubject(endpoint)
    .setIssuedAt(now)
    .setExpirationTime(expires)
    .sign(key);
  return { token, expires_at: expires };
}

/** A station's relay token as a frame of its presence socket: `{ type: "relay_token", token, expires_at }`, which a
 * station from before it ignores (station.ts, and directory/sockets.ts where the sockets are the Directory's). */
export async function relayTokenFrame(env: EnvBase, station: string): Promise<string> {
  const { token, expires_at } = await signRelayToken(env, station, { st: station });
  return JSON.stringify({ type: "relay_token", token, expires_at });
}

const hexBytes = (hex: string) => Uint8Array.from(hex.match(/../g)!, (b) => parseInt(b, 16));
export const validKeyHex = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

/** Whether the signature is over any of `messages` (the ways one may read: compat.ts signedMessages). */
export async function verifyAnySignature(publicHex: string, signatureHex: string, messages: string[]): Promise<boolean> {
  for (const message of messages) if (await verifyKeySignature(publicHex, signatureHex, message)) return true;
  return false;
}

/** Checks an Ed25519 signature made with an iroh key over `message`. */
export async function verifyKeySignature(publicHex: string, signatureHex: string, message: string): Promise<boolean> {
  if (!validKeyHex(publicHex) || !/^[0-9a-f]{128}$/.test(signatureHex)) return false;
  const key = await crypto.subtle.importKey("raw", hexBytes(publicHex), { name: "Ed25519" }, false, ["verify"]);
  return crypto.subtle.verify("Ed25519", key, hexBytes(signatureHex), new TextEncoder().encode(message));
}

/**
 * A station's membership token: which workspaces the cloud lists it in as a whole station its workspace's lock lets in
 * (never one only as a rig, never one whose lock moved to its people's logs), so a station of another workspace (an
 * account pool's, station/src/share/pool.ts) can check offline that the station at the other end of the mesh is of the
 * workspace it says, with the grant keys it pinned already. Signed with the credentials' key under a type of its own
 * (never taken for a member's credential or a relay token, nor the other way round), naming the station (`st`), its
 * workspaces sorted (`ws`) and the origin it is told on (`aud`: a beta's never passes for a production one's).
 *
 * It lasts MEMBERSHIP_TTL_SEC: given as the presence socket opens, again as its workspaces change and once half its
 * life has gone (membership.ts). A lease the console takes back ends at once (the pool refuses it); an honest station
 * taken out of a workspace is given a token without it at once; a station taken out that keeps an old token and is cut
 * off from the cloud can show it for at most MEMBERSHIP_TTL_SEC more.
 */
export const MEMBERSHIP_TOKEN_TYPE = "stillfail-membership+jwt";
export const MEMBERSHIP_TTL_SEC = 10 * 60;

export async function signMembershipToken(env: EnvBase, origin: string, station: string, workspaces: string[]): Promise<{ token: string; expires_at: number }> {
  const now = nowSeconds();
  const expires = now + MEMBERSHIP_TTL_SEC;
  const jwk = privateJwk(env);
  const key = await importJWK(jwk, "EdDSA");
  const token = await new SignJWT({ st: station, ws: [...new Set(workspaces)].sort() })
    .setProtectedHeader({ alg: "EdDSA", typ: MEMBERSHIP_TOKEN_TYPE, kid: jwk.kid })
    .setIssuer(CREDENTIAL_ISSUER)
    .setAudience(origin)
    .setIssuedAt(now)
    .setExpirationTime(expires)
    .sign(key);
  return { token, expires_at: expires };
}

/** The workspaces a station's state frame lists it in as a whole station its lock lets in (its home and each other,
 * never a rig's nor one `membership_excluded`), sorted. */
export function wholeWorkspacesOf(frame: string): string[] | null {
  let state: { type?: unknown; workspace?: unknown; rig?: unknown; membership_excluded?: unknown; workspaces?: unknown };
  try {
    state = JSON.parse(frame);
  } catch {
    return null;
  }
  if (state?.type !== "state") return null;
  const out = new Set<string>();
  const add = (w: { workspace?: unknown; rig?: unknown; membership_excluded?: unknown } | null | undefined) => {
    if (w && typeof w.workspace === "string" && w.workspace !== "" && w.rig === undefined && w.membership_excluded !== true) out.add(w.workspace);
  };
  add(state);
  if (Array.isArray(state.workspaces)) for (const w of state.workspaces) add(w);
  return [...out].sort();
}

/** A station's membership token as a frame of its presence socket: `{ type: "membership", token, expires_at }`, which
 * a station from before it ignores. */
export async function membershipFrame(env: EnvBase, origin: string, station: string, workspaces: string[]): Promise<string> {
  const { token, expires_at } = await signMembershipToken(env, origin, station, workspaces);
  return JSON.stringify({ type: "membership", token, expires_at });
}
