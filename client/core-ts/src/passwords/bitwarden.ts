// Bitwarden REST API client over `host.fetch` (like `vault/oauth.ts`, zero Node-only deps, works in Hermes).
//
// Supports:
// - Official US (`vault.bitwarden.com`), EU (`vault.bitwarden.eu`), and self-hosted servers
// - Prelogin KDF discovery (`/identity/accounts/prelogin`)
// - Password sign-in (`/identity/connect/token` with `grant_type=password`), including 2FA and new-device code
// - Personal API key sign-in (`/identity/connect/token` with `grant_type=client_credentials`)
// - Token refresh (`/identity/connect/token` with `grant_type=refresh_token`)
// - Vault sync (`/api/sync`), strictly personal items only (skips `organizationId != null` and `deletedDate != null`)
// - Item matching by name and/or URI for kinds `token`, `login`, `ssh_key`.
import { Effect } from "effect";
import { sha256 } from "@noble/hashes/sha2.js";
import type { HostOf } from "../host-of.ts";
import { CoreError } from "../error.ts";
import { encodeComponent } from "../accounts.ts";
import { base64, fromBase64, fromUtf8, isObject, utf8 } from "../util.ts";
import { type Match, type UriRule, uriMatchOf } from "./site-match.ts";
import {
  type KdfConfig,
  type SymmetricKey,
  decryptCipherKey,
  decryptEncString,
  encryptEncString,
  normalizeEmail,
  splitSymmetricKey,
} from "./bitwarden-crypto.ts";

export type BitwardenUrls = {
  readonly base: string;
  readonly identity: string;
  readonly api: string;
};

export type BitwardenItemKind = "token" | "login" | "ssh_key";

export type BitwardenFolder = {
  readonly id: string;
  readonly name: string;
};

export type BitwardenItem = {
  readonly id: string;
  readonly name: string;
  readonly cipherType: number;
  readonly kind: BitwardenItemKind;
  readonly folderId?: string;
  readonly username?: string;
  readonly password?: string;
  /// A login's one-time code's secret as Bitwarden keeps it (base32 or `otpauth://`): what a sign-in card's code is
  /// made of (passwords/totp.ts).
  readonly totp?: string;
  readonly uris: string[];
  /// Each URI with its match detection (a login's: what a site's sign-in card fills by, passwords/site-match.ts).
  readonly uriRules?: readonly UriRule[];
  readonly sshPrivateKey?: string;
  readonly sshPublicKey?: string;
};

export type TokenOutcome =
  | {
      readonly kind: "ok";
      readonly accessToken: string;
      readonly refreshToken?: string;
      readonly expiresIn: number;
      readonly protectedKey?: string;
      readonly kdf?: KdfConfig;
    }
  | {
      readonly kind: "twoFactor";
      readonly providers: string[];
      readonly message: string;
    }
  | {
      readonly kind: "newDevice";
      readonly message: string;
    };

export type SyncResult = {
  readonly protectedKey: string;
  readonly email: string;
  readonly items: BitwardenItem[];
  readonly folders: BitwardenFolder[];
  /// Effective default URI match detection enforced by an enabled Bitwarden organization policy
  /// (`PolicyType.UriMatchDefaults = 16`), or `null` when no such policy is active.
  readonly policyDefaultMatch: Match | null;
};

function endpointNotFound(method: string, url: string): CoreError {
  return new CoreError(
    "password_endpoint",
    `Bitwarden endpoint not found: ${method} ${url} (HTTP 404). Check the server URL or whether your server supports this endpoint.`,
  );
}

const BITWARDEN_DEVICE_TYPE = "21"; // SDK / desktop-like generic client

/// Normalize a Bitwarden server URL into `{ base, identity, api }`.
/// Allows `https://` anywhere, and `http://` only to a loopback host (`localhost`, `127.0.0.1`, `[::1]`, with a port of
/// 0 to 65535 in any digits, as `URL` reads one, or none) for local testing: never with a user before an `@`
/// (`http://localhost@evil.example` goes to `evil.example`).
export function normalizeBitwardenUrls(rawUrl: string): BitwardenUrls {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  const effective = trimmed === "" ? "https://vault.bitwarden.com" : trimmed;
  const match = /^(https?):\/\/([^/?#]+)(\/[^?#]*)?$/i.exec(effective);
  if (!match) {
    throw CoreError.invalid("Bitwarden server URL must start with https://");
  }
  const scheme = match[1]!.toLowerCase();
  const hostPort = match[2]!.toLowerCase();
  const path = (match[3] ?? "").replace(/\/+$/, "");
  const local = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::(\d+))?$/.exec(hostPort);
  const isLocal = local !== null && (local[1] === undefined || Number(local[1]) <= 65535);
  if (scheme !== "https" && !isLocal) {
    throw CoreError.invalid("Bitwarden server URL must use https://");
  }
  if (hostPort === "vault.bitwarden.com" || hostPort === "bitwarden.com") {
    return {
      base: "https://vault.bitwarden.com",
      identity: "https://identity.bitwarden.com",
      api: "https://api.bitwarden.com",
    };
  }
  if (hostPort === "vault.bitwarden.eu" || hostPort === "bitwarden.eu") {
    return {
      base: "https://vault.bitwarden.eu",
      identity: "https://identity.bitwarden.eu",
      api: "https://api.bitwarden.eu",
    };
  }
  const base = `${scheme}://${hostPort}${path}`;
  return {
    base,
    identity: `${base}/identity`,
    api: `${base}/api`,
  };
}

function formBody(fields: Record<string, string>): Uint8Array {
  return utf8(
    Object.entries(fields)
      .map(([k, v]) => `${encodeComponent(k)}=${encodeComponent(v)}`)
      .join("&"),
  );
}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(fromUtf8(bytes));
  } catch {
    return null;
  }
}

function base64UrlUtf8(s: string): string {
  return base64(utf8(s)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function parseKdf(v: Record<string, unknown>): KdfConfig | null {
  const kdf = typeof v.kdf === "number" ? v.kdf : typeof v.Kdf === "number" ? v.Kdf : -1;
  const kdfIterations = typeof v.kdfIterations === "number" ? v.kdfIterations : typeof v.KdfIterations === "number" ? v.KdfIterations : 0;
  if (kdf === 0 && Number.isInteger(kdfIterations) && kdfIterations >= 5000 && kdfIterations <= 2_000_000) {
    return { kdf: 0, kdfIterations };
  }
  if (kdf === 1 && Number.isInteger(kdfIterations) && kdfIterations >= 2 && kdfIterations <= 64) {
    const kdfMemory = typeof v.kdfMemory === "number" ? v.kdfMemory : typeof v.KdfMemory === "number" ? v.KdfMemory : 64;
    const kdfParallelism = typeof v.kdfParallelism === "number" ? v.kdfParallelism : typeof v.KdfParallelism === "number" ? v.KdfParallelism : 4;
    if (Number.isInteger(kdfMemory) && kdfMemory >= 16 && kdfMemory <= 1024 && Number.isInteger(kdfParallelism) && kdfParallelism >= 1 && kdfParallelism <= 16) {
      return { kdf: 1, kdfIterations, kdfMemory, kdfParallelism };
    }
  }
  return null;
}

/// Query `/identity/accounts/prelogin` for the account's KDF parameters.
export function prelogin<M>(
  host: HostOf<M>,
  urls: BitwardenUrls,
  email: string,
): Effect.Effect<KdfConfig, CoreError> {
  return Effect.gen(function* () {
    const endpoint = `${urls.identity}/accounts/prelogin`;
    const res = yield* Effect.mapError(
      host.fetch({
        method: "POST",
        url: endpoint,
        headers: [
          ["content-type", "application/json"],
          ["accept", "application/json"],
        ],
        body: utf8(JSON.stringify({ email: normalizeEmail(email) })),
      }),
      (e) => new CoreError("password_network", `Could not reach Bitwarden server (${urls.base}): ${e.message}. Check the server URL and network connection.`),
    );
    if (res.status === 404) {
      return yield* Effect.fail(endpointNotFound("POST", endpoint));
    }
    const body = parseJson(res.body);
    if (res.status < 200 || res.status >= 300 || !isObject(body)) {
      return yield* Effect.fail(new CoreError("password_prelogin", `Bitwarden prelogin failed (POST ${endpoint}, HTTP ${res.status}). Check the server URL and email address.`));
    }
    const kdf = parseKdf(body);
    if (!kdf) {
      return yield* Effect.fail(new CoreError("password_prelogin", "Bitwarden server returned unsupported KDF parameters."));
    }
    return kdf;
  });
}

function parseTokenResponse(status: number, body: unknown, endpoint: string): Effect.Effect<TokenOutcome, CoreError> {
  if (status === 404) {
    return Effect.fail(endpointNotFound("POST", endpoint));
  }
  if (isObject(body)) {
    if (typeof body.access_token === "string" && body.access_token !== "") {
      const kdf = parseKdf(body) ?? undefined;
      return Effect.succeed({
        kind: "ok",
        accessToken: body.access_token,
        ...(typeof body.refresh_token === "string" && body.refresh_token !== "" ? { refreshToken: body.refresh_token } : {}),
        expiresIn: typeof body.expires_in === "number" ? body.expires_in : 3600,
        ...(typeof body.Key === "string" && body.Key !== "" ? { protectedKey: body.Key } : {}),
        ...(kdf ? { kdf } : {}),
      });
    }
    if (Array.isArray(body.TwoFactorProviders) || isObject(body.TwoFactorProviders2)) {
      const providers = Array.isArray(body.TwoFactorProviders)
        ? body.TwoFactorProviders.map((x) => String(x))
        : Object.keys(body.TwoFactorProviders2 as Record<string, unknown>);
      return Effect.succeed({
        kind: "twoFactor",
        providers,
        message: "Two-step login is required. Enter the verification code from your authenticator app or email.",
      });
    }
    const desc = typeof body.error_description === "string" ? body.error_description : "";
    const modelMsg = isObject(body.ErrorModel) && typeof body.ErrorModel.Message === "string" ? body.ErrorModel.Message : "";
    // (some servers say only `error`: `{"error":"Invalid credentials"}`)
    const bare = typeof body.error === "string" ? body.error : "";
    const msg = modelMsg || desc || bare;
    if (/new device verification/i.test(msg)) {
      return Effect.succeed({
        kind: "newDevice",
        message: "Bitwarden sent a new-device verification code to your email. Enter that code to continue.",
      });
    }
    if (msg !== "") {
      return Effect.fail(new CoreError("password_auth", `Bitwarden sign-in failed: ${msg}`));
    }
  }
  return Effect.fail(new CoreError("password_auth", `Bitwarden sign-in failed (POST ${endpoint}, HTTP ${status}). Check your credentials and try again.`));
}

/// Sign in with email + masterPasswordHash (plus optional 2FA or new-device code).
export function loginPassword<M>(
  host: HostOf<M>,
  urls: BitwardenUrls,
  opts: {
    email: string;
    masterPasswordHash: string;
    deviceId: string;
    deviceName: string;
    twoFactorProvider?: string;
    twoFactorToken?: string;
    newDeviceOtp?: string;
  },
): Effect.Effect<TokenOutcome, CoreError> {
  return Effect.gen(function* () {
    const fields: Record<string, string> = {
      grant_type: "password",
      username: normalizeEmail(opts.email),
      password: opts.masterPasswordHash,
      scope: "api offline_access",
      client_id: "connector",
      deviceType: BITWARDEN_DEVICE_TYPE,
      deviceIdentifier: opts.deviceId,
      deviceName: opts.deviceName,
    };
    if (opts.twoFactorToken) {
      fields.twoFactorToken = opts.twoFactorToken.trim();
      fields.twoFactorProvider = opts.twoFactorProvider ?? "0";
      fields.twoFactorRemember = "0";
    }
    if (opts.newDeviceOtp) {
      fields.newDeviceOtp = opts.newDeviceOtp.trim();
    }
    const endpoint = `${urls.identity}/connect/token`;
    const res = yield* Effect.mapError(
      host.fetch({
        method: "POST",
        url: endpoint,
        headers: [
          ["content-type", "application/x-www-form-urlencoded"],
          ["accept", "application/json"],
          ["auth-email", base64UrlUtf8(normalizeEmail(opts.email))],
        ],
        body: formBody(fields),
      }),
      (e) => new CoreError("password_network", `Could not reach Bitwarden server: ${e.message}.`),
    );
    return yield* parseTokenResponse(res.status, parseJson(res.body), endpoint);
  });
}

/// Sign in with a personal Bitwarden API key (`client_id` + `client_secret`).
export function loginApiKey<M>(
  host: HostOf<M>,
  urls: BitwardenUrls,
  opts: {
    clientId: string;
    clientSecret: string;
    deviceId: string;
    deviceName: string;
  },
): Effect.Effect<TokenOutcome, CoreError> {
  return Effect.gen(function* () {
    const endpoint = `${urls.identity}/connect/token`;
    const res = yield* Effect.mapError(
      host.fetch({
        method: "POST",
        url: endpoint,
        headers: [
          ["content-type", "application/x-www-form-urlencoded"],
          ["accept", "application/json"],
        ],
        body: formBody({
          grant_type: "client_credentials",
          scope: "api",
          client_id: opts.clientId.trim(),
          client_secret: opts.clientSecret.trim(),
          deviceType: BITWARDEN_DEVICE_TYPE,
          deviceIdentifier: opts.deviceId,
          deviceName: opts.deviceName,
        }),
      }),
      (e) => new CoreError("password_network", `Could not reach Bitwarden server: ${e.message}.`),
    );
    return yield* parseTokenResponse(res.status, parseJson(res.body), endpoint);
  });
}

/// Refresh an access token using a stored Bitwarden refresh token.
export function refreshAccessToken<M>(
  host: HostOf<M>,
  urls: BitwardenUrls,
  refreshToken: string,
): Effect.Effect<{ accessToken: string; refreshToken?: string; expiresIn: number }, CoreError> {
  return Effect.gen(function* () {
    const endpoint = `${urls.identity}/connect/token`;
    const res = yield* Effect.mapError(
      host.fetch({
        method: "POST",
        url: endpoint,
        headers: [
          ["content-type", "application/x-www-form-urlencoded"],
          ["accept", "application/json"],
        ],
        body: formBody({
          grant_type: "refresh_token",
          client_id: "connector",
          refresh_token: refreshToken,
        }),
      }),
      (e) => new CoreError("password_network", `Could not refresh Bitwarden session: ${e.message}.`),
    );
    if (res.status === 404) {
      return yield* Effect.fail(endpointNotFound("POST", endpoint));
    }
    if (res.status >= 500) {
      return yield* Effect.fail(new CoreError("password_network", `Bitwarden server error while refreshing session (POST ${endpoint}, HTTP ${res.status}).`));
    }
    const body = parseJson(res.body);
    if (res.status < 200 || res.status >= 300 || !isObject(body) || typeof body.access_token !== "string") {
      return yield* Effect.fail(new CoreError("password_auth_expired", `Bitwarden session expired (POST ${endpoint}, HTTP ${res.status}). Sign in again in Settings > Plugins > Bitwarden.`));
    }
    return {
      accessToken: body.access_token,
      ...(typeof body.refresh_token === "string" && body.refresh_token !== "" ? { refreshToken: body.refresh_token } : {}),
      expiresIn: typeof body.expires_in === "number" ? body.expires_in : 3600,
    };
  });
}

function safeDecryptField(enc: unknown, key: SymmetricKey): string | undefined {
  if (typeof enc !== "string" || enc === "") return undefined;
  try {
    return decryptEncString(enc, key);
  } catch {
    return undefined;
  }
}

/// Decrypt raw Bitwarden `/api/sync` folders into `BitwardenFolder`s.
export function decryptSyncFolders(rawFolders: unknown[], userKey: SymmetricKey): BitwardenFolder[] {
  const out: BitwardenFolder[] = [];
  for (const raw of rawFolders) {
    if (!isObject(raw)) continue;
    const id = typeof raw.id === "string" ? raw.id : "";
    if (id === "") continue;
    const name = safeDecryptField(raw.name, userKey);
    if (name === undefined || name === "") continue;
    out.push({ id, name });
  }
  return out;
}

/// Restrict personal items to one Bitwarden folder by name (case-insensitive, trimmed).
/// Empty `folderName` returns all items. When set and no folder matches, returns `[]`
/// (never silently falls back to matching the whole vault).
export function filterItemsByFolder(
  items: readonly BitwardenItem[],
  folders: readonly BitwardenFolder[],
  folderName?: string,
): BitwardenItem[] {
  const target = (folderName ?? "").trim().toLowerCase();
  if (target === "") return [...items];
  const ids = new Set<string>();
  for (const f of folders) {
    if (f.name.trim().toLowerCase() === target) ids.add(f.id);
  }
  if (ids.size === 0) return [];
  return items.filter((it) => it.folderId !== undefined && ids.has(it.folderId));
}

/// Decrypt raw Bitwarden `/api/sync` ciphers into personal `BitwardenItem`s.
/// Strictly skips organization ciphers (`organizationId != null`) and deleted ciphers (`deletedDate != null`).
export function decryptSyncCiphers(rawCiphers: unknown[], userKey: SymmetricKey): BitwardenItem[] {
  const out: BitwardenItem[] = [];
  for (const raw of rawCiphers) {
    if (!isObject(raw)) continue;
    // Personal items only (v1 scope: no organization items).
    if (raw.organizationId !== null && raw.organizationId !== undefined && raw.organizationId !== "") continue;
    if (raw.deletedDate !== null && raw.deletedDate !== undefined && raw.deletedDate !== "") continue;
    const id = typeof raw.id === "string" ? raw.id : "";
    const cipherType = typeof raw.type === "number" ? raw.type : 0;
    if (id === "") continue;
    const folderId = typeof raw.folderId === "string" && raw.folderId !== "" ? raw.folderId : undefined;

    // Item-level cipher key (SDK 2023+): decrypt under userKey if present, else use userKey directly.
    let itemKey = userKey;
    if (typeof raw.key === "string" && raw.key !== "") {
      try {
        itemKey = decryptCipherKey(raw.key, userKey);
      } catch {
        continue;
      }
    }

    const name = safeDecryptField(raw.name, itemKey);
    if (name === undefined || name === "") continue;

    // Type 1: Login (can satisfy `login` or `token`)
    if (cipherType === 1 && isObject(raw.login)) {
      const username = safeDecryptField(raw.login.username, itemKey);
      const password = safeDecryptField(raw.login.password, itemKey);
      const totp = safeDecryptField(raw.login.totp, itemKey);
      const uris: string[] = [];
      const uriRules: UriRule[] = [];
      if (Array.isArray(raw.login.uris)) {
        for (const u of raw.login.uris) {
          if (isObject(u)) {
            const dec = safeDecryptField(u.uri, itemKey);
            if (dec) {
              uris.push(dec);
              uriRules.push({ uri: dec, match: uriMatchOf(u.match) });
            }
          }
        }
      }
      if (!password) continue;
      out.push({
        id,
        name,
        cipherType,
        kind: username ? "login" : "token",
        ...(folderId ? { folderId } : {}),
        ...(username ? { username } : {}),
        password,
        ...(totp ? { totp } : {}),
        uris,
        uriRules,
      });
      continue;
    }

    // Type 5: SSH Key (`ssh_key`)
    if (cipherType === 5 && isObject(raw.sshKey)) {
      const sshPrivateKey = safeDecryptField(raw.sshKey.privateKey, itemKey);
      const sshPublicKey = safeDecryptField(raw.sshKey.publicKey, itemKey);
      if (!sshPrivateKey) continue;
      out.push({
        id,
        name,
        cipherType,
        kind: "ssh_key",
        ...(folderId ? { folderId } : {}),
        uris: [],
        sshPrivateKey,
        ...(sshPublicKey ? { sshPublicKey } : {}),
      });
    }
  }
  return out;
}

/// Bitwarden `PolicyType.UriMatchDefaults = 16`: organization-enforced default URI match detection.
const POLICY_TYPE_URI_MATCH_DEFAULTS = 16;

function policyDefaultMatchOf(policies: unknown): Match | null {
  if (!Array.isArray(policies)) return null;
  for (const p of policies) {
    if (!isObject(p) || p.type !== POLICY_TYPE_URI_MATCH_DEFAULTS || p.enabled !== true) continue;
    if (!isObject(p.data)) continue;
    const m = uriMatchOf(p.data.uriMatchDetection);
    if (m !== null) return m;
  }
  return null;
}

/// Sync personal vault items from `/api/sync` and decrypt them with `userKey`.
export function syncVault<M>(
  host: HostOf<M>,
  urls: BitwardenUrls,
  accessToken: string,
  userKey: SymmetricKey,
): Effect.Effect<SyncResult, CoreError> {
  return Effect.gen(function* () {
    const endpoint = `${urls.api}/sync`;
    const res = yield* Effect.mapError(
      host.fetch({
        method: "GET",
        url: `${endpoint}?excludeDomains=true`,
        headers: [
          ["authorization", `Bearer ${accessToken}`],
          ["accept", "application/json"],
        ],
        body: null,
      }),
      (e) => new CoreError("password_network", `Could not sync Bitwarden vault: ${e.message}.`),
    );
    if (res.status === 401) {
      return yield* Effect.fail(new CoreError("password_auth_expired", "Bitwarden session expired."));
    }
    if (res.status === 404) {
      return yield* Effect.fail(endpointNotFound("GET", endpoint));
    }
    const body = parseJson(res.body);
    if (res.status < 200 || res.status >= 300 || !isObject(body)) {
      return yield* Effect.fail(new CoreError("password_sync", `Bitwarden sync failed (GET ${endpoint}, HTTP ${res.status}).`));
    }
    const profile = isObject(body.profile) ? body.profile : {};
    const protectedKey = typeof profile.key === "string" ? profile.key : "";
    const email = typeof profile.email === "string" ? profile.email : "";
    const rawCiphers = Array.isArray(body.ciphers) ? body.ciphers : [];
    const rawFolders = Array.isArray(body.folders) ? body.folders : [];
    const items = decryptSyncCiphers(rawCiphers, userKey);
    const folders = decryptSyncFolders(rawFolders, userKey);
    const policyDefaultMatch = policyDefaultMatchOf(body.policies);
    return { protectedKey, email, items, folders, policyDefaultMatch };
  });
}

function normalizeHost(raw: string): string {
  const s = raw.trim().toLowerCase();
  const stripped = s.replace(/^https?:\/\//, "").split(/[/?#]/)[0] ?? "";
  return stripped.replace(/:\d+$/, "");
}

/// Match decrypted personal Bitwarden items against an agent's `password_use` query (`name`, `uri`, optional `kind`).
/// Returns matches sorted by relevance (exact name > host match > substring name).
export function matchBitwardenItems(
  items: readonly BitwardenItem[],
  query: { name?: string; uri?: string; kind?: BitwardenItemKind },
): BitwardenItem[] {
  const qName = (query.name ?? "").trim().toLowerCase();
  const qHost = query.uri ? normalizeHost(query.uri) : "";
  if (qName === "" && qHost === "") return [];

  const scored: { item: BitwardenItem; score: number }[] = [];
  for (const item of items) {
    // Kind filter: a login item with a password can also satisfy `token` (e.g. API token stored in Login password field).
    if (query.kind === "ssh_key" && item.kind !== "ssh_key") continue;
    if (query.kind === "login" && item.kind !== "login") continue;
    if (query.kind === "token" && item.kind !== "token" && item.kind !== "login") continue;

    let score = 0;
    const itemName = item.name.toLowerCase();
    if (qName !== "") {
      if (itemName === qName) score += 100;
      else if (itemName.includes(qName)) score += 50;
    }
    if (qHost !== "") {
      for (const u of item.uris) {
        const h = normalizeHost(u);
        if (h === "") continue;
        if (h === qHost) {
          score = Math.max(score, score + 80);
          break;
        }
        if (h.endsWith(`.${qHost}`) || qHost.endsWith(`.${h}`)) {
          score = Math.max(score, score + 40);
        }
      }
    }
    if (score > 0) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score || (a.item.name < b.item.name ? -1 : a.item.name > b.item.name ? 1 : 0));
  return scored.map((s) => s.item);
}

export type BitwardenCreateCipherInput = {
  readonly name: string;
  readonly kind: "token" | "login" | "ssh_key" | "note";
  readonly folderId?: string | null;
  readonly username?: string;
  readonly password?: string;
  readonly uri?: string;
  readonly sshPrivateKey?: string;
  readonly sshPublicKey?: string;
  readonly notes?: string;
  readonly customFields?: readonly { readonly name: string; readonly value: string; readonly hidden?: boolean }[];
};

/// Compute the OpenSSH SHA-256 fingerprint (`SHA256:<unpadded-b64>`) of an OpenSSH public key line,
/// or `null` if the string does not contain a valid base64 key blob.
export function sshKeyFingerprint(publicKey: string): string | null {
  const parts = publicKey.trim().split(/\s+/);
  if (parts.length < 2) return null;
  const b64 = parts[1]!;
  if (b64 === "") return null;
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const raw = fromBase64(padded);
  if (!raw || raw.length === 0) return null;
  return `SHA256:${base64(sha256(raw)).replace(/=+$/, "")}`;
}

/// Build an encrypted personal Bitwarden cipher creation request body (`POST /api/ciphers`).
/// Uses a fresh 64-byte per-item `cipherKey` wrapped under `userKey` (Bitwarden SDK 2023+ format).
export function buildCreateCipherBody(
  input: BitwardenCreateCipherInput,
  userKey: SymmetricKey,
  randomBytes: (buf: Uint8Array) => void,
): Record<string, unknown> {
  const nextIv = (): Uint8Array => {
    const iv = new Uint8Array(16);
    randomBytes(iv);
    return iv;
  };
  const rawCipherKey = new Uint8Array(64);
  randomBytes(rawCipherKey);
  const itemKey = splitSymmetricKey(rawCipherKey);
  const encKey = encryptEncString(rawCipherKey, userKey, nextIv());
  const enc = (s: string): string => encryptEncString(utf8(s), itemKey, nextIv());

  const cipherType = input.kind === "note" ? 2 : input.kind === "ssh_key" ? 5 : 1;
  const fields = (input.customFields ?? [])
    .filter((cf) => cf.name.trim() !== "")
    .map((cf) => ({
      name: enc(cf.name.trim()),
      value: enc(cf.value),
      type: cf.hidden ? 1 : 0,
      linkedId: null,
    }));

  const body: Record<string, unknown> = {
    type: cipherType,
    organizationId: null,
    folderId: input.folderId && input.folderId.trim() !== "" ? input.folderId.trim() : null,
    name: enc(input.name),
    notes: input.notes !== undefined && input.notes !== "" ? enc(input.notes) : null,
    favorite: false,
    reprompt: 0,
    key: encKey,
    ...(fields.length > 0 ? { fields } : {}),
  };

  if (cipherType === 1) {
    const uris = input.uri && input.uri.trim() !== ""
      ? [{ uri: enc(input.uri.trim()), match: null }]
      : [];
    body.login = {
      username: input.username && input.username !== "" ? enc(input.username) : null,
      password: input.password !== undefined && input.password !== "" ? enc(input.password) : null,
      uris,
      totp: null,
    };
  } else if (cipherType === 2) {
    body.secureNote = { type: 0 };
  } else if (cipherType === 5) {
    const pub = input.sshPublicKey?.trim() ?? "";
    const fp = pub !== "" ? sshKeyFingerprint(pub) : null;
    body.sshKey = {
      privateKey: input.sshPrivateKey !== undefined && input.sshPrivateKey !== "" ? enc(input.sshPrivateKey) : null,
      publicKey: pub !== "" ? enc(pub) : null,
      keyFingerprint: fp !== null ? enc(fp) : null,
    };
  }
  return body;
}

/// Create a new personal folder in Bitwarden (`POST /api/folders`).
export function createFolder<M>(
  host: HostOf<M>,
  urls: BitwardenUrls,
  accessToken: string,
  userKey: SymmetricKey,
  name: string,
  randomBytes: (buf: Uint8Array) => void,
): Effect.Effect<BitwardenFolder, CoreError> {
  return Effect.gen(function* () {
    const endpoint = `${urls.api}/folders`;
    const iv = new Uint8Array(16);
    randomBytes(iv);
    const encName = encryptEncString(utf8(name), userKey, iv);
    const res = yield* Effect.mapError(
      host.fetch({
        method: "POST",
        url: endpoint,
        headers: [
          ["authorization", `Bearer ${accessToken}`],
          ["content-type", "application/json"],
          ["accept", "application/json"],
        ],
        body: utf8(JSON.stringify({ name: encName })),
      }),
      (e) => new CoreError("password_network", `Could not create Bitwarden folder: ${e.message}.`),
    );
    if (res.status === 401) {
      return yield* Effect.fail(new CoreError("password_auth_expired", "Bitwarden session expired."));
    }
    if (res.status === 404) {
      return yield* Effect.fail(endpointNotFound("POST", endpoint));
    }
    const body = parseJson(res.body);
    if (res.status < 200 || res.status >= 300 || !isObject(body) || typeof body.id !== "string" || body.id === "") {
      return yield* Effect.fail(new CoreError("password_save_failed", `Bitwarden folder creation failed (POST ${endpoint}, HTTP ${res.status}).`));
    }
    return { id: body.id, name };
  });
}

/// Create a new personal encrypted cipher in Bitwarden (`POST /api/ciphers`).
export function createCipher<M>(
  host: HostOf<M>,
  urls: BitwardenUrls,
  accessToken: string,
  userKey: SymmetricKey,
  input: BitwardenCreateCipherInput,
  randomBytes: (buf: Uint8Array) => void,
): Effect.Effect<{ readonly id: string }, CoreError> {
  return Effect.gen(function* () {
    const endpoint = `${urls.api}/ciphers`;
    const payload = buildCreateCipherBody(input, userKey, randomBytes);
    const res = yield* Effect.mapError(
      host.fetch({
        method: "POST",
        url: endpoint,
        headers: [
          ["authorization", `Bearer ${accessToken}`],
          ["content-type", "application/json"],
          ["accept", "application/json"],
        ],
        body: utf8(JSON.stringify(payload)),
      }),
      (e) => new CoreError("password_network", `Could not save Bitwarden item: ${e.message}.`),
    );
    if (res.status === 401) {
      return yield* Effect.fail(new CoreError("password_auth_expired", "Bitwarden session expired."));
    }
    if (res.status === 404) {
      return yield* Effect.fail(endpointNotFound("POST", endpoint));
    }
    const body = parseJson(res.body);
    if (res.status < 200 || res.status >= 300 || !isObject(body) || typeof body.id !== "string" || body.id === "") {
      const msg = isObject(body) && isObject(body.ErrorModel) && typeof body.ErrorModel.Message === "string"
        ? body.ErrorModel.Message
        : "";
      return yield* Effect.fail(
        new CoreError(
          "password_save_failed",
          msg !== ""
            ? `Bitwarden save failed: ${msg}`
            : `Bitwarden save failed (POST ${endpoint}, HTTP ${res.status}).`,
        ),
      );
    }
    return { id: body.id };
  });
}
