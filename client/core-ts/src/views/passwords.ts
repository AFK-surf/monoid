// Third-party password manager subsystem (Bitwarden first), separate from the built-in vault.
//
// Design (AFK-surf/monoid#9320):
// - Own topic `passwords { workspace }` (SENSITIVE: never kept or shown stale) and own calls `password.*`.
// - Native apps only (`host.appKeys && host.secureGet && host.secureSet && host.secureAsk`); web is refused.
// - Never stores the Bitwarden master password. Stores refresh token / API key in `secureSet(..., { user: false })`.
// - Unlock methods:
//   - `biometric`: user key in `secureSet("pw-bw-user-key", bytes, { user: true })`
//   - `pin`: user key encrypted with PIN in `secureSet("pw-bw-user-key-pin", json, { user: false })`, 5-attempt lockout
//   - `password`: user key not persisted; user re-enters master password to unlock
// - Unlock timeout (default 15 minutes, configurable) runs on Effect Clock (`TestClock` in tests).
// - Every approval asks for user presence (biometrics via `askPerson` / `secureAsk`) even while unlocked: the unlock
//   timeout only avoids retyping the master password or PIN.
// - Station keeps no listing and no copy; the approving device matches the item in Bitwarden, seals `PasswordSecret`
//   to `request.box` with `PASSWORD_SEAL_INFO`, signs `PasswordGrant` under `stillfail-password-grant/1` with the
//   device's lock `Signer`, and posts to `POST /passwords/grants`.
// - A site's sign-in card (station/src/vault/signin.ts 登录态) may be answered from Bitwarden too
//   (`password.signinFill`): the logins whose URIs may fill its site, picked on the card, their account, password,
//   one-time code (passwords/totp.ts) and URI rules sent to the station's `/browser/sign-ins/<id>/fill-for` from here,
//   after the person's presence, so none of it passes through the app's UI; the station decides by the rules which page
//   takes it.
import { Effect } from "effect";
import type { Inner } from "../core.ts";
import { handlers } from "../core/execute.ts";
import type { Call } from "../core/calls.ts";
import type { Owner } from "../core/routing.ts";
import { CoreError, asCoreError } from "../error.ts";
import { t } from "../i18n.ts";
import { Signer } from "../lock.ts";
import { askPerson, baseOf, safeMode, signerOf, signerShown, stateOf, view as workspaceView } from "./lock.ts";
import type { Topic } from "../protocol.ts";
import { Marks } from "../reactive.ts";
import { StationAddr } from "../station/addr.ts";
import { Priority } from "../sync/scheduler.ts";
import type { SpanContext } from "../trace.ts";
import { base64, fromBase64, fromUtf8, get, hex, isObject, utf8 } from "../util.ts";
import { ofAddress } from "../workspace.ts";
import {
  type KdfConfig,
  type SymmetricKey,
  decryptUserKey,
  deriveMasterKey,
  deriveMasterPasswordHash,
  joinSymmetricKey,
  splitSymmetricKey,
  unwrapUserKeyWithPin,
  wrapUserKeyWithPin,
} from "../passwords/bitwarden-crypto.ts";
import {
  type BitwardenCreateCipherInput,
  type BitwardenFolder,
  type BitwardenItem,
  type BitwardenUrls,
  createCipher,
  createFolder,
  filterItemsByFolder,
  loginApiKey,
  loginPassword,
  matchBitwardenItems,
  normalizeBitwardenUrls,
  prelogin,
  refreshAccessToken,
  syncVault,
} from "../passwords/bitwarden.ts";
import {
  PASSWORD_TAG,
  type PasswordBoxCert,
  type PasswordDeny,
  type PasswordGrant,
  type PasswordHistoryEntry,
  type PasswordKind,
  type PasswordRequest,
  type PasswordSaveComplete,
  type PasswordSaveKind,
  type PasswordSavePayload,
  type PasswordSecret,
  passwordBoxPublicKey,
  passwordGrantContext,
  sealPasswordSecret,
  signPasswordObject,
  unsealPasswordSave,
} from "../passwords/crypto.ts";
import { totpCode } from "../passwords/totp.ts";
import { DEFAULT_MATCH, type Match, type SentRule, matchSiteUri, parseCanonicalOrigin, uriMatchOf } from "../passwords/site-match.ts";
import { type CorePasswordProvider, type PasswordProviderId, type ProviderMatchQuery } from "../passwords/provider.ts";

// deno-lint-ignore no-explicit-any
type J = any;
type Of = Extract<Call, { kind: "password" }>;

export type UnlockMethod = "biometric" | "pin" | "password";

export type BitwardenConfig = {
  v: 1;
  provider: "bitwarden";
  serverUrl: string;
  email: string;
  authMode: "password" | "apiKey";
  deviceId: string;
  kdf: KdfConfig;
  protectedKey: string;
  unlockMethod: UnlockMethod;
  timeoutMinutes: number;
  folderName?: string;
  /// What a login's URI kept without its own match detection follows on a sign-in card (passwords/site-match.ts).
  defaultMatch?: Match;
};

type StoredPinBlob = {
  v: 1;
  salt: string;
  wrapped: string;
  failures: number;
};

type StoredCredentials = {
  refreshToken?: string;
  clientId?: string;
  clientSecret?: string;
};

const ENABLED_KEY = "plugin-bitwarden-enabled";
const CONFIG_KEY = "pw-bw-config";
const CREDS_KEY = "pw-bw-creds";
const BIO_USER_KEY = "pw-bw-user-key";
const PIN_USER_KEY = "pw-bw-user-key-pin";
const BOX_PRIV_KEY = "pw-box-priv";
const DEFAULT_TIMEOUT_MINUTES = 15;
const MAX_PIN_FAILURES = 5;
const GRANT_TTL_SECS = 600; // 10 minutes max for single-use password grant

type MemState = {
  enabled: boolean;
  config: BitwardenConfig | null;
  loaded: boolean;
  unlocked: boolean;
  pinLockedOut: boolean;
  userKey: SymmetricKey | null;
  accessToken: string | null;
  tokenExpiresAt: number;
  items: BitwardenItem[];
  folders: BitwardenFolder[];
  policyDefaultMatch: Match | null;
  lastSyncAt: number;
  unlockUntil: number;
  lockGen: number;
  unlockEpoch: number;
  /// Device-local X25519 private key for receiving pre-sealed `password_save` ciphertexts (independent of built-in vault).
  boxPriv: Uint8Array | null;
  /// Addresses (`ws/station`) where our current `PasswordBoxCert` (`device:signer:box`) has been published.
  publishedBoxes: Map<string, string>;
  /// Station addresses (`ws/station`) seen per workspace (via `readStation` / `heardEvent`), used alongside `workspaceView`.
  knownStations: Map<string, Set<string>>;
  /// Pending requests per workspace: `ws -> { id -> { request, station } }`.
  requests: Map<string, Map<string, { request: PasswordRequest; station: string }>>;
  /// Recent use history per workspace: `ws -> { id -> PasswordHistoryEntry }`.
  history: Map<string, Map<string, PasswordHistoryEntry>>;
  /// Settled request ids in this run (prevents stale station reads from resurrecting them).
  settled: Map<string, { status: string; provider?: string; matchedName?: string }>;
  /// What each sign-in card was shown, by `(signinId, station)`: each item's full username, so a confirmation binds the
  /// item and account shown (not a 256-byte prefix) and only those. Kept by card, not by item, so a manual pick's whole
  /// list never pushes another card's out.
  signinShownUsernames: Map<string, Map<string, string>>;
  /// Subscribers' reactive invalidation marks.
  seen: Marks;
};

const mems = new WeakMap<Inner, MemState>();

function mem(inner: Inner): MemState {
  let m = mems.get(inner);
  if (!m) {
    m = {
      enabled: false,
      config: null,
      loaded: false,
      unlocked: false,
      pinLockedOut: false,
      userKey: null,
      accessToken: null,
      tokenExpiresAt: 0,
      items: [],
      folders: [],
      policyDefaultMatch: null,
      lastSyncAt: 0,
      unlockUntil: 0,
      lockGen: 0,
      unlockEpoch: 0,
      boxPriv: null,
      publishedBoxes: new Map(),
      knownStations: new Map(),
      requests: new Map(),
      history: new Map(),
      settled: new Map(),
      signinShownUsernames: new Map(),
      seen: new Marks(),
    };
    mems.set(inner, m);
  }
  return m;
}

function visibleItems(m: MemState): BitwardenItem[] {
  return filterItemsByFolder(m.items, m.folders, m.config?.folderName);
}

function isConfiguredFolderMissing(m: MemState): boolean {
  const wanted = m.config?.folderName?.trim().toLowerCase() ?? "";
  if (wanted === "") return false;
  return !m.folders.some((f) => f.name.trim().toLowerCase() === wanted);
}

function folderNames(m: MemState): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const f of m.folders) {
    const name = f.name.trim();
    if (name === "" || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return out;
}

function bitwardenProvider(m: MemState): CorePasswordProvider {
  return {
    id: "bitwarden",
    isConnected: () => m.config !== null,
    isUnlocked: () => m.config !== null && m.unlocked && m.userKey !== null,
    match: (query: ProviderMatchQuery) =>
      matchBitwardenItems(visibleItems(m), query).map((it) => ({ id: it.id, name: it.name, kind: it.kind })),
    read: (itemId: string | null, query: ProviderMatchQuery) => {
      const pool = visibleItems(m);
      let item = itemId ? pool.find((it) => it.id === itemId) : undefined;
      if (!item) {
        item = matchBitwardenItems(pool, query)[0];
      }
      if (!item) return { error: "no_match" };
      const secret = extractSecret(item, "bitwarden", query.kind);
      if (!secret) return { error: "kind_mismatch", name: item.name, kind: query.kind ?? item.kind };
      return { item: { id: item.id, name: item.name, kind: item.kind }, secret };
    },
  };
}

function buildSuppliedSecret(
  p: Record<string, unknown>,
  r: PasswordRequest,
  provider: "typed" | "1password",
): { matchedName: string; secret: PasswordSecret } | null {
  const matchedName =
    (typeof p.matchedName === "string" && p.matchedName.trim() !== "" ? p.matchedName.trim() : "") ||
    r.query ||
    r.uri ||
    "Credential";
  const value = typeof p.value === "string" ? p.value : "";
  const username = typeof p.username === "string" ? p.username : "";
  const password = typeof p.password === "string" ? p.password : "";
  const privateKey = typeof p.privateKey === "string" ? p.privateKey : "";
  const kind: PasswordKind =
    r.kind ?? (r.mode === "ssh" || privateKey !== "" ? "ssh_key" : username !== "" || password !== "" ? "login" : "token");

  if (kind === "ssh_key") {
    const pk = privateKey || value;
    if (pk.trim() === "") return null;
    return {
      matchedName,
      secret: { kind: "ssh_key", name: matchedName, provider, fields: { private_key: pk } },
    };
  }
  if (kind === "login") {
    const pw = password || value;
    if (pw === "") return null;
    return {
      matchedName,
      secret: {
        kind: "login",
        name: matchedName,
        provider,
        fields: { ...(username !== "" ? { username } : {}), password: pw },
      },
    };
  }
  const tok = value || password;
  if (tok === "") return null;
  return {
    matchedName,
    secret: { kind: "token", name: matchedName, provider, fields: { value: tok } },
  };
}

function nativeAvailable(inner: Inner): boolean {
  return inner.host.appKeys === true
    && typeof inner.host.secureGet === "function"
    && typeof inner.host.secureSet === "function"
    && typeof inner.host.secureDelete === "function";
}

function fail(code: string, message: string): Effect.Effect<never, CoreError> {
  return Effect.fail(new CoreError(code, message));
}

function nowS(inner: Inner): number {
  return Math.floor(inner.host.nowMs() / 1000);
}

function notifyChanged(inner: Inner, ws: string | null = null): void {
  const m = mem(inner);
  if (ws === null) m.seen.touch();
  else m.seen.touch(ws);
  inner.views?.passwordsChanged?.(ws);
  inner.store.turn();
}

function armLockTimer(inner: Inner): void {
  const m = mem(inner);
  if (!m.unlocked || !m.config) return;
  const minutes = Math.max(1, Math.min(1440, m.config.timeoutMinutes || DEFAULT_TIMEOUT_MINUTES));
  const ms = minutes * 60_000;
  const until = inner.host.nowMs() + ms;
  const gen = ++m.lockGen;
  m.unlockUntil = until;
  inner.runner.fork(
    Effect.andThen(
      Effect.sleep(ms), // timer: lock password manager after configured idle timeout
      Effect.sync(() => {
        if (m.lockGen === gen && m.unlocked && m.unlockUntil <= inner.host.nowMs()) {
          clearUnlockedMemory(inner);
          notifyChanged(inner, null);
        }
      }),
    ),
  );
}

function clearUnlockedMemory(inner: Inner): void {
  const m = mem(inner);
  m.lockGen += 1;
  m.unlockEpoch += 1;
  m.unlocked = false;
  m.unlockUntil = 0;
  m.userKey = null;
  m.accessToken = null;
  m.tokenExpiresAt = 0;
  m.items = [];
  m.folders = [];
  m.signinShownUsernames.clear();
  m.policyDefaultMatch = null;
  m.lastSyncAt = 0;
}

function loadConfig(inner: Inner): Effect.Effect<BitwardenConfig | null> {
  return Effect.gen(function* () {
    const m = mem(inner);
    if (m.loaded) return m.config;
    const rawEnabled = yield* Effect.orElseSucceed(inner.host.storageGet(ENABLED_KEY), () => null);
    const raw = yield* Effect.orElseSucceed(inner.host.storageGet(CONFIG_KEY), () => null);
    m.loaded = true;
    m.enabled = rawEnabled !== null && fromUtf8(rawEnabled).trim() === "1";
    if (!raw) {
      m.config = null;
      return null;
    }
    try {
      const parsed = JSON.parse(fromUtf8(raw)) as unknown;
      if (isObject(parsed) && parsed.v === 1 && parsed.provider === "bitwarden" && typeof parsed.serverUrl === "string" && typeof parsed.email === "string") {
        m.config = parsed as BitwardenConfig;
        if (rawEnabled === null) m.enabled = true;
        return m.config;
      }
    } catch {
      // ignore corrupt config
    }
    m.config = null;
    return null;
  });
}

function saveConfig(inner: Inner, config: BitwardenConfig): Effect.Effect<void, CoreError> {
  return Effect.gen(function* () {
    yield* Effect.mapError(inner.host.storageSet(CONFIG_KEY, utf8(JSON.stringify(config))), asCoreError);
    const m = mem(inner);
    m.config = config;
    m.loaded = true;
  });
}

function saveCredentials(inner: Inner, creds: StoredCredentials): Effect.Effect<void, CoreError> {
  if (!inner.host.secureSet) return fail("password_unavailable", t("core-views.passwords.unavailable"));
  return Effect.mapError(
    inner.host.secureSet(CREDS_KEY, utf8(JSON.stringify(creds)), { user: false }),
    asCoreError,
  );
}

function loadCredentials(inner: Inner): Effect.Effect<StoredCredentials | null, CoreError> {
  if (!inner.host.secureGet) return fail("password_unavailable", t("core-views.passwords.unavailable"));
  return Effect.gen(function* () {
    const raw = yield* Effect.mapError(inner.host.secureGet!(CREDS_KEY, { user: false }), asCoreError);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(fromUtf8(raw)) as unknown;
      return isObject(parsed) ? (parsed as StoredCredentials) : null;
    } catch {
      return null;
    }
  });
}

function savePinBlob(inner: Inner, blob: StoredPinBlob): Effect.Effect<void, CoreError> {
  if (!inner.host.secureSet) return fail("password_unavailable", t("core-views.passwords.unavailable"));
  return Effect.mapError(
    inner.host.secureSet(PIN_USER_KEY, utf8(JSON.stringify(blob)), { user: false }),
    asCoreError,
  );
}

function loadPinBlob(inner: Inner): Effect.Effect<StoredPinBlob | null, CoreError> {
  if (!inner.host.secureGet) return fail("password_unavailable", t("core-views.passwords.unavailable"));
  return Effect.gen(function* () {
    const raw = yield* Effect.mapError(inner.host.secureGet!(PIN_USER_KEY, { user: false }), asCoreError);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(fromUtf8(raw)) as unknown;
      if (isObject(parsed) && parsed.v === 1 && typeof parsed.salt === "string" && typeof parsed.wrapped === "string") {
        return {
          v: 1,
          salt: parsed.salt,
          wrapped: parsed.wrapped,
          failures: typeof parsed.failures === "number" ? parsed.failures : 0,
        };
      }
      return null;
    } catch {
      return null;
    }
  });
}

function randomHex(inner: Inner, bytes: number): string {
  const b = new Uint8Array(bytes);
  inner.host.randomBytes(b);
  return hex(b);
}

function ensureAccessToken(inner: Inner, config: BitwardenConfig, urls: BitwardenUrls): Effect.Effect<string, CoreError> {
  return Effect.gen(function* () {
    const m = mem(inner);
    if (m.accessToken && inner.host.nowMs() < m.tokenExpiresAt - 30_000) {
      return m.accessToken;
    }
    const creds = yield* loadCredentials(inner);
    if (!creds) {
      return yield* fail("password_auth_expired", t("core-views.passwords.authMissing"));
    }
    if (creds.refreshToken) {
      const refreshed = yield* refreshAccessToken(inner.host, urls, creds.refreshToken);
      m.accessToken = refreshed.accessToken;
      m.tokenExpiresAt = inner.host.nowMs() + refreshed.expiresIn * 1000;
      if (refreshed.refreshToken && refreshed.refreshToken !== creds.refreshToken) {
        yield* saveCredentials(inner, { ...creds, refreshToken: refreshed.refreshToken });
      }
      return refreshed.accessToken;
    }
    if (creds.clientId && creds.clientSecret) {
      const tokenOut = yield* loginApiKey(inner.host, urls, {
        clientId: creds.clientId,
        clientSecret: creds.clientSecret,
        deviceId: config.deviceId,
        deviceName: "still.fail",
      });
      if (tokenOut.kind !== "ok") {
        return yield* fail("password_auth_expired", t("core-views.passwords.apiKeyFailed"));
      }
      m.accessToken = tokenOut.accessToken;
      m.tokenExpiresAt = inner.host.nowMs() + tokenOut.expiresIn * 1000;
      return tokenOut.accessToken;
    }
    return yield* fail("password_auth_expired", t("core-views.passwords.sessionExpired"));
  });
}

function syncUnlockedItems(
  inner: Inner,
  config: BitwardenConfig,
  userKey: SymmetricKey,
  expectedEpoch: number,
): Effect.Effect<BitwardenItem[], CoreError> {
  return Effect.gen(function* () {
    const urls = normalizeBitwardenUrls(config.serverUrl);
    const token = yield* ensureAccessToken(inner, config, urls);
    const synced = yield* syncVault(inner.host, urls, token, userKey);
    const m = mem(inner);
    if (m.unlockEpoch !== expectedEpoch || !m.enabled || m.config === null) {
      return yield* fail("password_locked", t("core-views.passwords.unlockBeforeApprove"));
    }
    m.items = synced.items;
    m.folders = synced.folders;
    m.policyDefaultMatch = synced.policyDefaultMatch;
    m.lastSyncAt = inner.host.nowMs();
    if (synced.protectedKey && synced.protectedKey !== config.protectedKey) {
      yield* saveConfig(inner, { ...m.config, protectedKey: synced.protectedKey });
    }
    return visibleItems(m);
  });
}

function storeUserKeyForMethod(
  inner: Inner,
  userKey: SymmetricKey,
  method: UnlockMethod,
  pin?: string,
): Effect.Effect<void, CoreError> {
  return Effect.gen(function* () {
    if (!inner.host.secureSet || !inner.host.secureDelete) {
      return yield* fail("password_unavailable", t("core-views.passwords.unavailable"));
    }
    if (method === "biometric") {
      yield* Effect.mapError(inner.host.secureSet(BIO_USER_KEY, joinSymmetricKey(userKey), { user: true }), asCoreError);
      yield* Effect.ignore(inner.host.secureDelete(PIN_USER_KEY));
    } else if (method === "pin") {
      if (!pin || pin.length < 4) {
        return yield* fail("password_pin_invalid", t("core-views.passwords.pinTooShort"));
      }
      const salt = new Uint8Array(16);
      const iv = new Uint8Array(16);
      inner.host.randomBytes(salt);
      inner.host.randomBytes(iv);
      const wrapped = wrapUserKeyWithPin(userKey, pin, salt, iv, inner.host.pbkdf2Sha256?.bind(inner.host));
      yield* savePinBlob(inner, { v: 1, salt: base64(salt), wrapped, failures: 0 });
      yield* Effect.ignore(inner.host.secureDelete(BIO_USER_KEY));
    } else {
      yield* Effect.ignore(inner.host.secureDelete(BIO_USER_KEY));
      yield* Effect.ignore(inner.host.secureDelete(PIN_USER_KEY));
    }
  });
}

function ensurePasswordBoxPriv(inner: Inner): Effect.Effect<Uint8Array, CoreError> {
  return Effect.gen(function* () {
    const m = mem(inner);
    if (m.boxPriv && m.boxPriv.length === 32) return m.boxPriv;
    if (!inner.host.secureGet || !inner.host.secureSet) {
      return yield* fail("password_unavailable", t("core-views.passwords.unavailable"));
    }
    const existing = yield* Effect.mapError(inner.host.secureGet(BOX_PRIV_KEY, { user: false }), asCoreError);
    if (existing && existing.length === 32) {
      m.boxPriv = existing;
      return existing;
    }
    const created = new Uint8Array(32);
    inner.host.randomBytes(created);
    yield* Effect.mapError(inner.host.secureSet(BOX_PRIV_KEY, created, { user: false }), asCoreError);
    m.boxPriv = created;
    return created;
  });
}

function deviceIdFor(inner: Inner, ws: string, signerKey: string | null): string | null {
  if (signerKey) {
    if (safeMode(inner, ws)) {
      const f = stateOf(inner, ws);
      for (const d of f.devices.values()) {
        if (d.kind === "app" && d.sign_key === signerKey && typeof d.id === "string" && d.id !== "") {
          return d.id;
        }
      }
    } else {
      const sub = inner.workspaces.owner(ws);
      const personal = sub !== null ? inner.adb.personal() : null;
      const chain = sub !== null && personal && typeof personal.chain === "function" ? personal.chain(sub) : null;
      if (chain) {
        for (const d of chain.devices.values()) {
          if (d.key === signerKey && typeof d.id === "string" && d.id !== "") {
            return d.id;
          }
        }
      }
    }
  }
  const base = inner.meshNow()?.deviceId() ?? baseOf(inner);
  return typeof base === "string" && base !== "" ? base : null;
}

function hasSealFor(req: PasswordRequest, device: string | null, signerKey: string | null): boolean {
  if (!Array.isArray(req.sealed) || req.sealed.length === 0) return false;
  if (!device || !signerKey) return false;
  return req.sealed.some((s) => s.device === device && s.signer === signerKey && typeof s.ct === "string" && s.ct !== "");
}

function publishPasswordBox(inner: Inner, address: string, force = false): Effect.Effect<number> {
  if (!nativeAvailable(inner)) return Effect.succeed(0);
  const ws = ofAddress(address);
  return Effect.gen(function* () {
    const signer = yield* Effect.orElseSucceed(Signer.load(inner.host), () => null);
    if (!signer) return 0;
    let device = deviceIdFor(inner, ws, signer.id);
    if (!device) {
      const mesh = yield* Effect.orElseSucceed(inner.mesh(), () => null);
      const id = mesh?.deviceId();
      if (typeof id === "string" && id !== "") device = id;
    }
    if (!device) return 0;
    const priv = yield* Effect.orElseSucceed(ensurePasswordBoxPriv(inner), () => null);
    if (!priv) return 0;
    const box = passwordBoxPublicKey(priv);
    const dedupeKey = `${device}:${signer.id}:${box}`;
    const m = mem(inner);
    if (!force && m.publishedBoxes.get(address) === dedupeKey) return 0;
    const cert: PasswordBoxCert = signPasswordObject(
      {
        v: 1 as const,
        ws,
        device,
        box,
        at: nowS(inner),
      },
      PASSWORD_TAG.box,
      signer,
    );
    const res = yield* Effect.orElseSucceed(
      askStation(inner, address, "PUT", "/passwords/boxes", cert),
      () => null,
    );
    if (isObject(res) && res.ok === true) {
      m.publishedBoxes.set(address, dedupeKey);
      return typeof res.reboxed === "number" ? res.reboxed : 0;
    }
    return 0;
  });
}

function noteStation(inner: Inner, ws: string, address: string): void {
  const m = mem(inner);
  let set = m.knownStations.get(ws);
  if (!set) {
    set = new Set();
    m.knownStations.set(ws, set);
  }
  set.add(address);
}

function publishPasswordBoxWorkspace(inner: Inner, ws: string): void {
  if (!nativeAvailable(inner) || ws === "") return;
  const addresses = new Set<string>(mem(inner).knownStations.get(ws) ?? []);
  const listed = (get(workspaceView(inner, ws), "stations") as unknown[] | undefined) ?? [];
  for (const s of listed) {
    if (!isObject(s) || typeof s.id !== "string" || s.id === "") continue;
    addresses.add(`${ws}/${s.id}`);
  }
  for (const address of addresses) {
    inner.runner.fork(
      Effect.gen(function* () {
        const reboxed = yield* publishPasswordBox(inner, address);
        if (reboxed > 0) {
          yield* readStation(inner, address, true);
        }
      }),
    );
  }
}

function askStation(inner: Inner, address: string, method: string, path: string, body: unknown = null, ctx: SpanContext | null = null) {
  return inner.stations.requests.call(StationAddr.parse(address), method, path, body, { quiet: true, ctx });
}

function readStation(inner: Inner, address: string, afterRebox = false): Effect.Effect<void> {
  const ws = ofAddress(address);
  const station = address.slice(ws.length + 1);
  noteStation(inner, ws, address);
  return Effect.gen(function* () {
    const res = yield* Effect.orElseSucceed(
      askStation(inner, address, "GET", "/passwords/requests"),
      () => null,
    );
    if (!isObject(res) || !Array.isArray(res.requests)) return;
    const m = mem(inner);
    let map = m.requests.get(ws);
    if (!map) {
      map = new Map();
      m.requests.set(ws, map);
    }
    // Remove previous requests from this station before repopulating.
    for (const [id, entry] of map.entries()) {
      if (entry.station === station) map.delete(id);
    }
    let hasPendingSave = false;
    for (const r of res.requests) {
      if (!isObject(r) || typeof r.id !== "string" || r.status !== "pending") continue;
      if (m.settled.has(r.id)) continue;
      const req = r as PasswordRequest;
      map.set(r.id, { request: req, station });
      if (req.save && !req.save.typed) hasPendingSave = true;
    }
    if (Array.isArray(res.history)) {
      let hmap = m.history.get(ws);
      if (!hmap) {
        hmap = new Map();
        m.history.set(ws, hmap);
      }
      for (const h of res.history) {
        if (!isObject(h) || typeof h.id !== "string") continue;
        hmap.set(h.id, h as PasswordHistoryEntry);
      }
    }
    notifyChanged(inner, ws);
    // Publish this device's PasswordBoxCert when Bitwarden is connected (proactive pre-sealing)
    // or when a pending non-typed save request exists on this station (auto-rebox for new devices).
    if (!afterRebox && ((m.enabled && m.config !== null) || hasPendingSave)) {
      const reboxed = yield* publishPasswordBox(inner, address);
      if (reboxed > 0) {
        yield* readStation(inner, address, true);
      }
    }
  });
}

function heardEvent(inner: Inner, address: string, name: string, data: unknown): void {
  if (name !== "password-request" || !isObject(data) || typeof data.id !== "string") return;
  const ws = ofAddress(address);
  const station = address.slice(ws.length + 1);
  noteStation(inner, ws, address);
  const m = mem(inner);
  let map = m.requests.get(ws);
  if (!map) {
    map = new Map();
    m.requests.set(ws, map);
  }
  const matched = isObject(data.matched) ? data.matched : null;
  const saved = isObject(data.saved) ? data.saved : null;
  const matchedProvider =
    typeof matched?.provider === "string"
      ? matched.provider
      : typeof saved?.provider === "string"
        ? saved.provider
        : typeof data.provider === "string"
          ? data.provider
          : undefined;
  const matchedName =
    typeof matched?.name === "string"
      ? matched.name
      : typeof saved?.name === "string"
        ? saved.name
        : typeof data.matchedName === "string"
          ? data.matchedName
          : undefined;
  let triggerPublish = false;
  if (data.status === "pending") {
    if (!m.settled.has(data.id)) {
      const req = data as PasswordRequest;
      map.set(data.id, { request: req, station });
      if (req.save && !req.save.typed) {
        const signerKey = signerOf(inner) ?? signerShown(inner);
        const devId = deviceIdFor(inner, ws, signerKey);
        if (!hasSealFor(req, devId, signerKey)) {
          triggerPublish = true;
        }
      }
    }
  } else {
    map.delete(data.id);
    m.settled.set(data.id, {
      status: String(data.status ?? "ended"),
      ...(matchedProvider ? { provider: matchedProvider } : {}),
      ...(matchedName ? { matchedName } : {}),
    });
  }
  let hmap = m.history.get(ws);
  if (!hmap) {
    hmap = new Map();
    m.history.set(ws, hmap);
  }
  hmap.set(data.id, {
    id: data.id,
    ws,
    session: typeof data.session === "string" ? data.session : "",
    chat: typeof data.chat === "string" ? data.chat : "",
    query: typeof data.query === "string" ? data.query : "",
    ...(typeof data.uri === "string" ? { uri: data.uri } : {}),
    ...(data.kind === "token" || data.kind === "login" || data.kind === "ssh_key" ? { kind: data.kind } : {}),
    mode: (data.mode === "proxy" || data.mode === "ssh" || data.mode === "file" ? data.mode : "env"),
    hosts: Array.isArray(data.hosts) ? data.hosts.filter((h): h is string => typeof h === "string") : [],
    status: (data.status as PasswordRequest["status"]) ?? "pending",
    at: typeof data.at === "number" ? data.at : 0,
    ...(typeof data.decidedAt === "number" ? { decidedAt: data.decidedAt } : {}),
    ...(matchedProvider ? { provider: matchedProvider } : {}),
    ...(matchedName ? { matchedName } : {}),
    ...(isObject(data.save) ? { save: data.save as PasswordRequest["save"] } : {}),
    ...(saved && typeof saved.provider === "string" && typeof saved.name === "string" && typeof saved.kind === "string"
      ? {
          saved: {
            provider: saved.provider,
            name: saved.name,
            kind: saved.kind as PasswordSaveKind,
            ...(typeof saved.itemId === "string" ? { itemId: saved.itemId } : {}),
            ...(typeof saved.folder === "string" ? { folder: saved.folder } : {}),
          },
        }
      : {}),
    uses: Array.isArray(data.uses)
      ? data.uses.flatMap((u) =>
          isObject(u) && typeof u.at === "number" && typeof u.command === "string"
            ? [{ at: u.at, command: u.command, ...(typeof u.host === "string" ? { host: u.host } : {}) }]
            : [],
        )
      : [],
  });
  notifyChanged(inner, ws);
  if (triggerPublish) {
    inner.runner.fork(
      Effect.gen(function* () {
        const reboxed = yield* publishPasswordBox(inner, address);
        if (reboxed > 0) {
          yield* readStation(inner, address, true);
        }
      }),
    );
  }
}

function extractSecret(item: BitwardenItem, provider: string, requestedKind?: PasswordKind): PasswordSecret | null {
  const kind: PasswordKind = requestedKind ?? item.kind;
  if (kind === "ssh_key") {
    if (!item.sshPrivateKey) return null;
    return {
      kind: "ssh_key",
      name: item.name,
      provider,
      fields: {
        private_key: item.sshPrivateKey,
        ...(item.sshPublicKey ? { public_key: item.sshPublicKey } : {}),
      },
    };
  }
  if (kind === "login") {
    if (!item.password) return null;
    return {
      kind: "login",
      name: item.name,
      provider,
      fields: {
        ...(item.username ? { username: item.username } : {}),
        password: item.password,
      },
    };
  }
  // token
  if (!item.password) return null;
  return {
    kind: "token",
    name: item.name,
    provider,
    fields: { value: item.password },
  };
}

/// Answer metadata for a `$.password` card shown in a chat message (`views/views.ts`).
export function passwordCardAnswer(
  inner: Inner,
  ws: string,
  ask: { request: string; query?: string; uri?: string; kind?: PasswordKind; save?: boolean; typed?: boolean },
): {
  answer: "approve" | "save" | "unsealed" | "disabled" | "disconnected" | "locked" | "folderMissing" | "outsideFolder" | "notFound" | "elsewhere" | "decided";
  provider?: string;
  matchedItem?: { id: string; name: string; kind: PasswordKind };
  matches?: { id: string; name: string; kind: PasswordKind }[];
  folders?: string[];
  status?: string;
  matchedName?: string;
} {
  const m = mem(inner);
  const settled = m.settled.get(ask.request);
  if (settled) {
    return {
      answer: "decided",
      status: settled.status,
      ...(settled.provider ? { provider: settled.provider } : {}),
      ...(settled.matchedName ? { matchedName: settled.matchedName } : {}),
    };
  }
  if (!nativeAvailable(inner)) {
    return { answer: "elsewhere" };
  }
  if (!m.enabled) {
    return { answer: "disabled" };
  }
  if (!m.config) {
    return { answer: "disconnected" };
  }
  if (!m.unlocked) {
    return { answer: "locked", provider: m.config.provider };
  }
  if (ask.save === true) {
    const folders = folderNames(m);
    if (ask.typed === true) {
      return { answer: "save", provider: m.config.provider, folders };
    }
    const reqEntry = m.requests.get(ws)?.get(ask.request);
    if (reqEntry) {
      const sealed = reqEntry.request.sealed;
      if (!Array.isArray(sealed) || sealed.length === 0) {
        return { answer: "unsealed", provider: m.config.provider, folders };
      }
      const signerKey = signerOf(inner) ?? signerShown(inner);
      const devId = deviceIdFor(inner, ws, signerKey);
      if (devId && signerKey && !hasSealFor(reqEntry.request, devId, signerKey)) {
        return { answer: "unsealed", provider: m.config.provider, folders };
      }
    }
    return { answer: "save", provider: m.config.provider, folders };
  }
  if (isConfiguredFolderMissing(m)) {
    return { answer: "folderMissing", provider: m.config.provider, matches: [] };
  }
  const matchQuery = {
    ...(ask.query ? { name: ask.query } : {}),
    ...(ask.uri ? { uri: ask.uri } : {}),
    ...(ask.kind ? { kind: ask.kind } : {}),
  };
  const matches = matchBitwardenItems(visibleItems(m), matchQuery);
  if (matches.length === 0) {
    if (m.config.folderName?.trim() && matchBitwardenItems(m.items, matchQuery).length > 0) {
      return { answer: "outsideFolder", provider: m.config.provider, matches: [] };
    }
    return { answer: "notFound", provider: m.config.provider, matches: [] };
  }
  const top = matches[0]!;
  return {
    answer: "approve",
    provider: m.config.provider,
    matchedItem: { id: top.id, name: top.name, kind: top.kind },
    matches: matches.slice(0, 5).map((it) => ({ id: it.id, name: it.name, kind: it.kind })),
  };
}

/// View payload for topic `passwords { workspace }`.
export function passwordsView(inner: Inner, ws: string): Record<string, unknown> {
  const m = mem(inner);
  const available = nativeAvailable(inner);
  const reqMap = m.requests.get(ws);
  const requests = reqMap
    ? [...reqMap.values()].map(({ request, station }) => {
        const ans = passwordCardAnswer(inner, ws, {
          request: request.id,
          ...(request.query ? { query: request.query } : {}),
          ...(request.uri ? { uri: request.uri } : {}),
          ...(request.kind ? { kind: request.kind } : {}),
          ...(request.save ? { save: true, typed: request.save.typed } : {}),
        });
        return {
          id: request.id,
          station,
          chat: request.chat,
          query: request.query,
          uri: request.uri ?? "",
          kind: request.kind ?? "",
          reason: request.reason,
          command: request.command ?? "",
          mode: request.mode,
          hosts: request.hosts,
          at: request.at,
          answer: ans.answer,
          ...(request.save ? { save: request.save } : {}),
          ...(ans.matchedItem ? { matchedItem: ans.matchedItem } : {}),
          ...(ans.matches ? { matches: ans.matches } : {}),
          ...(ans.folders ? { folders: ans.folders } : {}),
        };
      })
    : [];
  const hmap = m.history.get(ws);
  const history = hmap
    ? [...hmap.values()].sort((a, b) => b.at - a.at).slice(0, 50)
    : [];
  return {
    available,
    enabled: m.enabled,
    connected: m.config !== null,
    unlocked: m.unlocked,
    pinLockedOut: m.pinLockedOut,
    autoLockAt: m.unlocked && m.unlockUntil > 0 ? Math.floor(m.unlockUntil / 1000) : 0,
    provider: m.config?.provider ?? "",
    serverUrl: m.config?.serverUrl ?? "https://vault.bitwarden.com",
    email: m.config?.email ?? "",
    authMode: m.config?.authMode ?? "password",
    unlockMethod: m.config?.unlockMethod ?? "biometric",
    timeoutMinutes: m.config?.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES,
    folderName: m.config?.folderName ?? "",
    unlockEpoch: m.unlockEpoch,
    defaultMatch: m.config?.defaultMatch ?? DEFAULT_MATCH,
    folders: m.unlocked ? folderNames(m) : [],
    itemCount: m.unlocked ? visibleItems(m).length : 0,
    requests,
    history,
  };
}

/// The personal logins of `items` (with a password) a sign-in card for `site` lists: those whose URI rules may fill a
/// page of it (passwords/site-match.ts, a URI without its own match detection by `fallback`); the station decides on
/// the page itself.
function effectiveDefaultMatch(m: MemState): Match {
  return m.policyDefaultMatch ?? m.config?.defaultMatch ?? DEFAULT_MATCH;
}

const matchRuleOf = (item: BitwardenItem, site: string, fallback: Match): SentRule | null =>
  matchSiteUri(site, item.uriRules ?? item.uris.map((uri) => ({ uri, match: null })), fallback);

function siteLogins(items: readonly BitwardenItem[], site: string, fallback: Match): BitwardenItem[] {
  return items.filter((item) => item.cipherType === 1 && !!item.password && matchRuleOf(item, site, fallback) !== null);
}

/// The name of the station at `address` as its workspace names it (else its id's start): who a sign-in's login goes to.
function stationNameOf(inner: Inner, address: string): string {
  const ws = ofAddress(address);
  const id = address.slice(ws.length + 1);
  const listed = (get(workspaceView(inner, ws), "stations") as unknown[] | undefined) ?? [];
  const nameOf = (s: unknown) => (isObject(s) && typeof s.name === "string" ? s.name : "");
  const name = nameOf(listed.find((s) => isObject(s) && s.id === id));
  // (always with its id's start: two of one name told apart whatever the list this device holds)
  return name === "" ? id.slice(0, 8) : `${name} (${id.slice(0, 6)})`;
}

function runCall(inner: Inner, call: Of, ctx: SpanContext): Effect.Effect<unknown, CoreError> {
  return Effect.gen(function* () {
    yield* loadConfig(inner);
    const p = call.params;
    const ws = call.workspace;

    if (call.name === "state") {
      return passwordsView(inner, ws);
    }

    if (!nativeAvailable(inner)) {
      return yield* fail("password_unavailable", t("core-views.passwords.unavailable"));
    }

    switch (call.name) {
      case "setEnabled": {
        const enabled = p.enabled === true;
        yield* Effect.mapError(inner.host.storageSet(ENABLED_KEY, utf8(enabled ? "1" : "0")), asCoreError);
        const m = mem(inner);
        m.enabled = enabled;
        if (!enabled) {
          clearUnlockedMemory(inner);
        }
        notifyChanged(inner, null);
        return passwordsView(inner, ws);
      }

      case "connect": {
        const serverUrl = typeof p.serverUrl === "string" && p.serverUrl.trim() !== "" ? p.serverUrl.trim() : "https://vault.bitwarden.com";
        const urls = normalizeBitwardenUrls(serverUrl);
        const authMode = p.authMode === "apiKey" ? "apiKey" : "password";
        const email = typeof p.email === "string" ? p.email.trim() : "";
        const masterPassword = typeof p.masterPassword === "string" ? p.masterPassword : "";
        const unlockMethod: UnlockMethod = p.unlockMethod === "pin" || p.unlockMethod === "password" ? p.unlockMethod : "biometric";
        const pin = typeof p.pin === "string" ? p.pin : undefined;
        const timeoutMinutes = typeof p.timeoutMinutes === "number" && Number.isFinite(p.timeoutMinutes)
          ? Math.max(1, Math.min(1440, Math.round(p.timeoutMinutes)))
          : DEFAULT_TIMEOUT_MINUTES;
        const folderName = typeof p.folderName === "string" && p.folderName.trim() !== ""
          ? p.folderName.trim()
          : undefined;

        if (email === "") return yield* fail("password_invalid", t("core-views.passwords.emailRequired"));
        if (masterPassword === "") return yield* fail("password_invalid", t("core-views.passwords.masterRequired"));

        const deviceId = mem(inner).config?.deviceId ?? randomHex(inner, 16);
        const argon2 = inner.host.argon2id?.bind(inner.host);
        const pbkdf2Native = inner.host.pbkdf2Sha256?.bind(inner.host);

        let tokenOut;
        let kdf: KdfConfig;
        let creds: StoredCredentials;

        if (authMode === "apiKey") {
          const clientId = typeof p.clientId === "string" ? p.clientId.trim() : "";
          const clientSecret = typeof p.clientSecret === "string" ? p.clientSecret.trim() : "";
          if (clientId === "" || clientSecret === "") {
            return yield* fail("password_invalid", t("core-views.passwords.apiKeyRequired"));
          }
          kdf = yield* prelogin(inner.host, urls, email);
          tokenOut = yield* loginApiKey(inner.host, urls, { clientId, clientSecret, deviceId, deviceName: "still.fail" });
          if (tokenOut.kind !== "ok") {
            return yield* fail("password_auth", tokenOut.message);
          }
          if (tokenOut.kdf) kdf = tokenOut.kdf;
          creds = { clientId, clientSecret, ...(tokenOut.refreshToken ? { refreshToken: tokenOut.refreshToken } : {}) };
        } else {
          kdf = yield* prelogin(inner.host, urls, email);
          const masterKeyForHash = deriveMasterKey(masterPassword, email, kdf, argon2, pbkdf2Native);
          const masterPasswordHash = deriveMasterPasswordHash(masterKeyForHash, masterPassword);
          tokenOut = yield* loginPassword(inner.host, urls, {
            email,
            masterPasswordHash,
            deviceId,
            deviceName: "still.fail",
            ...(typeof p.twoFactorProvider === "string" ? { twoFactorProvider: p.twoFactorProvider } : {}),
            ...(typeof p.twoFactorToken === "string" && p.twoFactorToken.trim() !== "" ? { twoFactorToken: p.twoFactorToken.trim() } : {}),
            ...(typeof p.newDeviceOtp === "string" && p.newDeviceOtp.trim() !== "" ? { newDeviceOtp: p.newDeviceOtp.trim() } : {}),
          });
          if (tokenOut.kind === "twoFactor") {
            return { status: "twoFactor", providers: tokenOut.providers, message: tokenOut.message };
          }
          if (tokenOut.kind === "newDevice") {
            return { status: "newDevice", message: tokenOut.message };
          }
          if (tokenOut.kdf) kdf = tokenOut.kdf;
          creds = { ...(tokenOut.refreshToken ? { refreshToken: tokenOut.refreshToken } : {}) };
        }

        // Derive master key (with final KDF params) and decrypt user symmetric key.
        // Never store `masterPassword` anywhere!
        const masterKey = deriveMasterKey(masterPassword, email, kdf, argon2, pbkdf2Native);
        let protectedKey = tokenOut.protectedKey ?? "";
        if (protectedKey === "") {
          // API key flow may omit `Key` from token response; fetch `/api/sync` profile.key.
          const syncEndpoint = `${urls.api}/sync`;
          const preSyncRes = yield* Effect.mapError(
            inner.host.fetch({
              method: "GET",
              url: `${syncEndpoint}?excludeDomains=true`,
              headers: [
                ["authorization", `Bearer ${tokenOut.accessToken}`],
                ["accept", "application/json"],
              ],
              body: null,
            }),
            (e) => new CoreError("password_network", t("core-views.passwords.profileFetchFailed", { error: e.message })),
          );
          if (preSyncRes.status === 404) {
            return yield* fail(
              "password_endpoint",
              `Bitwarden endpoint not found: GET ${syncEndpoint} (HTTP 404). Check the server URL or whether your server supports this endpoint.`,
            );
          }
          if (preSyncRes.status < 200 || preSyncRes.status >= 300) {
            return yield* fail(
              "password_sync",
              `Bitwarden sync failed (GET ${syncEndpoint}, HTTP ${preSyncRes.status}).`,
            );
          }
          try {
            const parsed = JSON.parse(fromUtf8(preSyncRes.body)) as unknown;
            if (isObject(parsed) && isObject(parsed.profile) && typeof parsed.profile.key === "string") {
              protectedKey = parsed.profile.key;
            }
          } catch {
            // handled below
          }
        }
        if (protectedKey === "") {
          return yield* fail("password_decrypt", t("core-views.passwords.missingProtectedKey"));
        }

        const userKey = yield* Effect.try({
          try: () => decryptUserKey(protectedKey, masterKey),
          catch: () => new CoreError("password_decrypt", t("core-views.passwords.wrongMasterPassword")),
        });

        // Store credentials and protected user key according to chosen unlock method.
        yield* saveCredentials(inner, creds);
        yield* storeUserKeyForMethod(inner, userKey, unlockMethod, pin);

        const config: BitwardenConfig = {
          v: 1,
          provider: "bitwarden",
          serverUrl: urls.base,
          email,
          authMode,
          deviceId,
          kdf,
          protectedKey,
          unlockMethod,
          timeoutMinutes,
          ...(folderName ? { folderName } : {}),
        };
        yield* saveConfig(inner, config);
        yield* Effect.mapError(inner.host.storageSet(ENABLED_KEY, utf8("1")), asCoreError);

        const m = mem(inner);
        m.enabled = true;
        m.accessToken = tokenOut.accessToken;
        m.tokenExpiresAt = inner.host.nowMs() + tokenOut.expiresIn * 1000;
        const epoch = m.unlockEpoch;
        const syncRes = yield* Effect.result(syncUnlockedItems(inner, config, userKey, epoch));
        if (syncRes._tag === "Failure") {
          clearUnlockedMemory(inner);
          notifyChanged(inner, null);
          return yield* Effect.fail(syncRes.failure);
        }
        if (m.unlockEpoch !== epoch || !m.enabled || m.config === null) {
          return yield* fail("password_locked", t("core-views.passwords.unlockBeforeApprove"));
        }
        m.userKey = userKey;
        m.unlocked = true;
        m.pinLockedOut = false;
        armLockTimer(inner);
        publishPasswordBoxWorkspace(inner, ws);
        notifyChanged(inner, null);
        return { status: "connected", itemCount: visibleItems(m).length };
      }

      case "unlock": {
        const m0 = mem(inner);
        if (!m0.enabled) {
          return yield* fail("password_disabled", t("core-views.passwords.disabled"));
        }
        const config = m0.config;
        if (!config) {
          return yield* fail("password_disconnected", t("core-views.passwords.disconnected"));
        }
        const masterPassword = typeof p.masterPassword === "string" && p.masterPassword !== "" ? p.masterPassword : null;
        const pin = typeof p.pin === "string" && p.pin !== "" ? p.pin : null;
        let userKey: SymmetricKey | null = null;

        if (masterPassword !== null) {
          const argon2 = inner.host.argon2id?.bind(inner.host);
          const masterKey = deriveMasterKey(masterPassword, config.email, config.kdf, argon2, inner.host.pbkdf2Sha256?.bind(inner.host));
          userKey = yield* Effect.try({
            try: () => decryptUserKey(config.protectedKey, masterKey),
            catch: () => new CoreError("password_decrypt", t("core-views.passwords.wrongMasterPassword")),
          });
        } else if (config.unlockMethod === "biometric") {
          const raw = yield* Effect.mapError(
            inner.host.secureGet!(BIO_USER_KEY, { user: true, reason: t("core-views.passwords.biometricReason") }),
            asCoreError,
          );
          if (!raw) {
            return yield* fail("password_unlock_password", t("core-views.passwords.biometricUnavailable"));
          }
          userKey = yield* Effect.try({
            try: () => splitSymmetricKey(raw),
            catch: () => new CoreError("password_unlock_password", t("core-views.passwords.storedKeyInvalid")),
          });
        } else if (config.unlockMethod === "pin") {
          if (pin === null) {
            return yield* fail("password_pin_required", t("core-views.passwords.pinRequired"));
          }
          const blob = yield* loadPinBlob(inner);
          if (!blob) {
            mem(inner).pinLockedOut = true;
            notifyChanged(inner, null);
            return yield* fail("password_unlock_password", t("core-views.passwords.pinUnavailable"));
          }
          const salt = fromBase64(blob.salt);
          if (!salt) {
            yield* Effect.ignore(inner.host.secureDelete!(PIN_USER_KEY));
            mem(inner).pinLockedOut = true;
            notifyChanged(inner, null);
            return yield* fail("password_unlock_password", t("core-views.passwords.pinReset"));
          }
          const unwrapped = yield* Effect.result(Effect.try({
            try: () => unwrapUserKeyWithPin(blob.wrapped, pin, salt, inner.host.pbkdf2Sha256?.bind(inner.host)),
            catch: () => new CoreError("password_pin_wrong", t("core-views.passwords.pinWrong", { n: 0 })),
          }));
          if (unwrapped._tag === "Failure") {
            const failures = blob.failures + 1;
            if (failures >= MAX_PIN_FAILURES) {
              yield* Effect.ignore(inner.host.secureDelete!(PIN_USER_KEY));
              mem(inner).pinLockedOut = true;
              notifyChanged(inner, null);
              return yield* fail("password_pin_lockout", t("core-views.passwords.pinLockout"));
            }
            yield* savePinBlob(inner, { ...blob, failures });
            return yield* fail("password_pin_wrong", t("core-views.passwords.pinWrong", { n: MAX_PIN_FAILURES - failures }));
          }
          if (blob.failures > 0) {
            yield* savePinBlob(inner, { ...blob, failures: 0 });
          }
          userKey = unwrapped.success;
        } else {
          return yield* fail("password_unlock_password", t("core-views.passwords.enterMasterPassword"));
        }

        const m = mem(inner);
        const epoch = m.unlockEpoch;
        const syncRes = yield* Effect.result(syncUnlockedItems(inner, config, userKey, epoch));
        if (syncRes._tag === "Failure") {
          clearUnlockedMemory(inner);
          notifyChanged(inner, null);
          return yield* Effect.fail(syncRes.failure);
        }
        if (m.unlockEpoch !== epoch || !m.enabled || m.config === null) {
          return yield* fail("password_locked", t("core-views.passwords.unlockBeforeApprove"));
        }
        m.userKey = userKey;
        m.unlocked = true;
        m.pinLockedOut = false;
        armLockTimer(inner);
        publishPasswordBoxWorkspace(inner, ws);
        notifyChanged(inner, null);
        return { unlocked: true, itemCount: visibleItems(m).length };
      }

      case "lock": {
        clearUnlockedMemory(inner);
        notifyChanged(inner, null);
        return { unlocked: false };
      }

      case "sync": {
        const m = mem(inner);
        if (!m.enabled) {
          return yield* fail("password_disabled", t("core-views.passwords.disabled"));
        }
        const config = m.config;
        if (!config) {
          return yield* fail("password_disconnected", t("core-views.passwords.disconnected"));
        }
        if (!m.unlocked || !m.userKey) {
          return yield* fail("password_locked", t("core-views.passwords.unlockBeforeApprove"));
        }
        const epoch = m.unlockEpoch;
        yield* syncUnlockedItems(inner, config, m.userKey, epoch);
        if (m.unlockEpoch !== epoch || !m.enabled || m.config === null) {
          return yield* fail("password_locked", t("core-views.passwords.unlockBeforeApprove"));
        }
        armLockTimer(inner);
        publishPasswordBoxWorkspace(inner, ws);
        notifyChanged(inner, null);
        return { itemCount: visibleItems(m).length };
      }

      case "setSettings": {
        const m = mem(inner);
        if (!m.enabled) {
          return yield* fail("password_disabled", t("core-views.passwords.disabled"));
        }
        const config = m.config;
        if (!config) {
          return yield* fail("password_disconnected", t("core-views.passwords.disconnected"));
        }
        const nextTimeout = typeof p.timeoutMinutes === "number" && Number.isFinite(p.timeoutMinutes)
          ? Math.max(1, Math.min(1440, Math.round(p.timeoutMinutes)))
          : config.timeoutMinutes;
        const nextMethod: UnlockMethod = p.unlockMethod === "biometric" || p.unlockMethod === "pin" || p.unlockMethod === "password"
          ? p.unlockMethod
          : config.unlockMethod;
        const nextFolderName = typeof p.folderName === "string"
          ? p.folderName.trim()
          : (config.folderName ?? "");
        if (nextMethod !== config.unlockMethod) {
          const userKey = mem(inner).userKey;
          if (!userKey) {
            return yield* fail("password_locked", t("core-views.passwords.unlockBeforeChange"));
          }
          yield* storeUserKeyForMethod(inner, userKey, nextMethod, typeof p.pin === "string" ? p.pin : undefined);
          mem(inner).pinLockedOut = false;
        }
        const nextMatch = p.defaultMatch === undefined ? config.defaultMatch : uriMatchOf(p.defaultMatch);
        const nextConfig: BitwardenConfig = {
          ...config,
          timeoutMinutes: nextTimeout,
          unlockMethod: nextMethod,
        };
        if (nextMatch !== null && nextMatch !== undefined && nextMatch !== DEFAULT_MATCH) nextConfig.defaultMatch = nextMatch;
        else delete nextConfig.defaultMatch;
        if (nextFolderName !== "") nextConfig.folderName = nextFolderName;
        else delete nextConfig.folderName;
        yield* saveConfig(inner, nextConfig);
        if (mem(inner).unlocked) armLockTimer(inner);
        notifyChanged(inner, null);
        return passwordsView(inner, ws);
      }

      case "disconnect": {
        clearUnlockedMemory(inner);
        yield* Effect.ignore(inner.host.storageDelete(CONFIG_KEY));
        yield* Effect.ignore(inner.host.secureDelete!(CREDS_KEY));
        yield* Effect.ignore(inner.host.secureDelete!(BIO_USER_KEY));
        yield* Effect.ignore(inner.host.secureDelete!(PIN_USER_KEY));
        const m = mem(inner);
        m.config = null;
        m.pinLockedOut = false;
        m.loaded = true;
        notifyChanged(inner, null);
        return { connected: false };
      }

      case "approve": {
        const requestId = typeof p.request === "string" ? p.request.trim() : "";
        if (requestId === "") return yield* fail("password_invalid", t("core-views.passwords.missingRequest"));
        const m = mem(inner);
        const entry = m.requests.get(ws)?.get(requestId);
        if (!entry) {
          return yield* fail("password_not_found", t("core-views.passwords.requestNotFound"));
        }
        const { request: r, station } = entry;

        const reqProvider = p.provider === "typed" || p.provider === "1password" ? p.provider : "bitwarden";
        let providerId: PasswordProviderId = reqProvider;
        let matchedName: string;
        let secret: PasswordSecret;

        if (reqProvider === "typed" || reqProvider === "1password") {
          const supplied = buildSuppliedSecret(p, r, reqProvider);
          if (!supplied) {
            return yield* fail(
              "password_invalid",
              reqProvider === "typed" ? t("core-views.passwords.valueRequired") : t("core-views.passwords.noMatch"),
            );
          }
          matchedName = supplied.matchedName;
          secret = supplied.secret;
        } else {
          if (!m.enabled) {
            return yield* fail("password_disabled", t("core-views.passwords.disabled"));
          }
          const prov = bitwardenProvider(m);
          if (!prov.isConnected()) {
            return yield* fail("password_disconnected", t("core-views.passwords.connectBeforeApprove"));
          }
          if (!prov.isUnlocked()) {
            return yield* fail("password_locked", t("core-views.passwords.unlockBeforeApprove"));
          }
          const itemId = typeof p.itemId === "string" && p.itemId.trim() !== "" ? p.itemId.trim() : null;
          const effectiveKind: PasswordKind | undefined = r.kind ?? (r.mode === "ssh" ? "ssh_key" : undefined);
          const matchQuery = {
            ...(r.query ? { name: r.query } : {}),
            ...(r.uri ? { uri: r.uri } : {}),
            ...(effectiveKind ? { kind: effectiveKind } : {}),
          };
          const got = prov.read(itemId, matchQuery);
          if ("error" in got) {
            if (got.error === "kind_mismatch") {
              return yield* fail(
                "password_kind_mismatch",
                t("core-views.passwords.kindMismatch", { name: got.name ?? "", kind: got.kind ?? "" }),
              );
            }
            if (isConfiguredFolderMissing(m)) {
              return yield* fail(
                "password_folder_missing",
                t("core-views.passwords.folderMissing", { folder: m.config!.folderName!.trim() }),
              );
            }
            if (m.config?.folderName?.trim() && matchBitwardenItems(m.items, matchQuery).length > 0) {
              return yield* fail(
                "password_outside_folder",
                t("core-views.passwords.outsideFolder", { folder: m.config!.folderName!.trim() }),
              );
            }
            return yield* fail("password_no_match", t("core-views.passwords.noMatch"));
          }
          providerId = prov.id;
          matchedName = got.item.name;
          secret = got.secret;
        }

        // Read before the person is asked: a device off their lock cannot sign the grant, whatever the source.
        const signer = yield* signerOrOutside(inner, ws);
        // Every approval asks for user presence once (whatever the source, typed included).
        yield* askPerson(inner, t("core-views.passwords.approveReason", { name: matchedName }), "password_refused");

        const eph = new Uint8Array(32);
        inner.host.randomBytes(eph);
        const now = nowS(inner);
        const grant: PasswordGrant = signPasswordObject(
          {
            v: 1 as const,
            ws,
            request: r.id,
            provider: providerId,
            matchedName,
            mode: r.mode,
            hosts: r.hosts,
            scope: "once" as const,
            exp: now + GRANT_TTL_SECS,
            secret: sealPasswordSecret(r.box, utf8(JSON.stringify(secret)), passwordGrantContext(ws, r.id), eph),
            at: now,
          },
          PASSWORD_TAG.grant,
          signer,
        );

        yield* askStation(inner, `${ws}/${station}`, "POST", "/passwords/grants", grant, ctx);
        m.requests.get(ws)?.delete(r.id);
        m.settled.set(r.id, { status: "granted", provider: providerId, matchedName });
        if (m.unlocked) armLockTimer(inner);
        notifyChanged(inner, ws);
        return { request: r.id, provider: providerId, matchedName, exp: grant.exp };
      }

      case "saveApprove": {
        const requestId = typeof p.request === "string" ? p.request.trim() : "";
        if (requestId === "") return yield* fail("password_invalid", t("core-views.passwords.missingRequest"));
        const m = mem(inner);
        const entry = m.requests.get(ws)?.get(requestId);
        if (!entry) {
          return yield* fail("password_not_found", t("core-views.passwords.requestNotFound"));
        }
        const { request: r, station } = entry;
        if (!r.save) {
          return yield* fail("password_invalid", t("core-views.passwords.saveNotSaveRequest"));
        }

        const provider = p.provider === "1password" ? "1password" : "bitwarden";
        const signer = yield* signerOrOutside(inner, ws);
        let deviceId = deviceIdFor(inner, ws, signer.id);
        if (!deviceId) {
          const mesh = yield* Effect.orElseSucceed(inner.mesh(), () => null);
          const id = mesh?.deviceId();
          if (typeof id === "string" && id !== "") deviceId = id;
        }

        if (provider === "1password") {
          const finalName = (typeof p.name === "string" && p.name.trim() !== "" ? p.name.trim() : r.save.name).trim();
          if (finalName === "") return yield* fail("password_invalid", t("core-views.passwords.saveNameRequired"));
          const finalKind: PasswordSaveKind =
            p.kind === "token" || p.kind === "login" || p.kind === "ssh_key" || p.kind === "note"
              ? p.kind
              : r.save.kind;
          const itemId = typeof p.itemId === "string" && p.itemId.trim() !== "" ? p.itemId.trim() : undefined;
          const folder = typeof p.folder === "string" && p.folder.trim() !== "" ? p.folder.trim() : undefined;
          yield* askPerson(inner, t("core-views.passwords.saveApproveReason", { name: finalName }), "password_refused");

          const now = nowS(inner);
          let grant: PasswordGrant | undefined;
          if (r.save.grant && p.grantNow !== false && finalKind !== "note" && r.box !== "") {
            const supplied = buildSuppliedSecret(
              { ...p, matchedName: finalName },
              { ...r, kind: finalKind },
              "1password",
            );
            if (supplied) {
              const eph = new Uint8Array(32);
              inner.host.randomBytes(eph);
              grant = signPasswordObject(
                {
                  v: 1 as const,
                  ws,
                  request: r.id,
                  provider: "1password" as const,
                  matchedName: finalName,
                  mode: r.mode,
                  hosts: r.hosts,
                  scope: "once" as const,
                  exp: now + GRANT_TTL_SECS,
                  secret: sealPasswordSecret(r.box, utf8(JSON.stringify(supplied.secret)), passwordGrantContext(ws, r.id), eph),
                  at: now,
                },
                PASSWORD_TAG.grant,
                signer,
              );
            }
          }

          const complete: PasswordSaveComplete = signPasswordObject(
            {
              v: 1 as const,
              ws,
              request: r.id,
              provider: "1password" as const,
              name: finalName,
              kind: finalKind,
              ...(itemId ? { itemId } : {}),
              ...(folder ? { folder } : {}),
              ...(grant ? { grant } : {}),
              at: now,
            },
            PASSWORD_TAG.saveComplete,
            signer,
          );
          yield* askStation(inner, `${ws}/${station}`, "POST", "/passwords/saves/complete", complete, ctx);
          m.requests.get(ws)?.delete(r.id);
          m.settled.set(r.id, { status: "saved", provider: "1password", matchedName: finalName });
          notifyChanged(inner, ws);
          return {
            request: r.id,
            status: "saved",
            provider: "1password",
            name: finalName,
            kind: finalKind,
            ...(itemId ? { itemId } : {}),
            ...(folder ? { folder } : {}),
            ...(grant ? { grantId: r.id, exp: grant.exp } : {}),
          };
        }

        // Bitwarden path: decrypt pre-sealed payload (or read typed secret), encrypt into Bitwarden cipher,
        // POST /api/ciphers directly from this device, and submit signed PasswordSaveComplete to the station.
        if (!m.enabled) {
          return yield* fail("password_disabled", t("core-views.passwords.disabled"));
        }
        if (!m.config) {
          return yield* fail("password_disconnected", t("core-views.passwords.connectBeforeApprove"));
        }
        if (!m.unlocked || !m.userKey) {
          return yield* fail("password_locked", t("core-views.passwords.unlockBeforeApprove"));
        }
        const epoch = m.unlockEpoch;
        const config = m.config;
        const userKey = m.userKey;

        let unsealed: PasswordSavePayload | null = null;
        if (!r.save.typed) {
          if (!deviceId || !Array.isArray(r.sealed) || r.sealed.length === 0) {
            return yield* fail("password_unsealed", t("core-views.passwords.saveUnsealed"));
          }
          const priv = yield* ensurePasswordBoxPriv(inner);
          unsealed = unsealPasswordSave(priv, r.sealed, deviceId, signer.id, ws, r.id);
          if (!unsealed) {
            return yield* fail("password_unsealed", t("core-views.passwords.saveUnsealed"));
          }
        }

        const finalName = (typeof p.name === "string" && p.name.trim() !== "" ? p.name.trim() : r.save.name).trim();
        if (finalName === "") {
          return yield* fail("password_invalid", t("core-views.passwords.saveNameRequired"));
        }
        const finalKind: PasswordSaveKind =
          p.kind === "token" || p.kind === "login" || p.kind === "ssh_key" || p.kind === "note"
            ? p.kind
            : (unsealed?.kind ?? r.save.kind);
        const uFields = unsealed?.fields ?? {};
        const finalUsername = typeof p.username === "string" ? p.username : (uFields.username ?? r.save.username ?? "");
        const finalUri = typeof p.uri === "string" ? p.uri.trim() : (r.save.uri ?? "");
        const finalNotes = typeof p.notes === "string" ? p.notes : (uFields.notes ?? r.save.notes ?? "");
        const finalCustomFields = unsealed?.customFields ?? [];

        const rawValue = unsealed ? (uFields.value ?? "") : (typeof p.value === "string" ? p.value : "");
        const rawPassword = unsealed ? (uFields.password ?? "") : (typeof p.password === "string" ? p.password : "");
        const rawPrivateKey = unsealed ? (uFields.private_key ?? "") : (typeof p.privateKey === "string" ? p.privateKey : "");
        const rawPublicKey = unsealed ? (uFields.public_key ?? r.save.publicKey ?? "") : (typeof p.publicKey === "string" ? p.publicKey : (r.save.publicKey ?? ""));

        // Validate secret material for the selected kind before asking biometric confirmation.
        let cipherInput: BitwardenCreateCipherInput;
        let grantSecret: PasswordSecret | null = null;
        if (finalKind === "ssh_key") {
          const pk = rawPrivateKey || rawValue;
          if (pk.trim() === "") {
            return yield* fail("password_invalid", t("core-views.passwords.valueRequired"));
          }
          cipherInput = {
            kind: "ssh_key",
            name: finalName,
            sshPrivateKey: pk,
            ...(rawPublicKey !== "" ? { sshPublicKey: rawPublicKey } : {}),
            ...(finalNotes !== "" ? { notes: finalNotes } : {}),
            ...(finalCustomFields.length > 0 ? { customFields: finalCustomFields } : {}),
          };
          grantSecret = {
            kind: "ssh_key",
            name: finalName,
            provider: "bitwarden",
            fields: {
              private_key: pk,
              ...(rawPublicKey !== "" ? { public_key: rawPublicKey } : {}),
            },
          };
        } else if (finalKind === "login") {
          const pw = rawPassword || rawValue;
          if (pw === "") {
            return yield* fail("password_invalid", t("core-views.passwords.valueRequired"));
          }
          cipherInput = {
            kind: "login",
            name: finalName,
            password: pw,
            ...(finalUsername !== "" ? { username: finalUsername } : {}),
            ...(finalUri !== "" ? { uri: finalUri } : {}),
            ...(finalNotes !== "" ? { notes: finalNotes } : {}),
            ...(finalCustomFields.length > 0 ? { customFields: finalCustomFields } : {}),
          };
          grantSecret = {
            kind: "login",
            name: finalName,
            provider: "bitwarden",
            fields: {
              ...(finalUsername !== "" ? { username: finalUsername } : {}),
              password: pw,
            },
          };
        } else if (finalKind === "note") {
          const noteBody = finalNotes !== "" ? finalNotes : rawValue;
          if (noteBody === "" && finalCustomFields.length === 0) {
            return yield* fail("password_invalid", t("core-views.passwords.valueRequired"));
          }
          cipherInput = {
            kind: "note",
            name: finalName,
            ...(noteBody !== "" ? { notes: noteBody } : {}),
            ...(finalCustomFields.length > 0 ? { customFields: finalCustomFields } : {}),
          };
        } else {
          // token (stored as Bitwarden Login cipher with password = token)
          const tok = rawValue || rawPassword;
          if (tok === "") {
            return yield* fail("password_invalid", t("core-views.passwords.valueRequired"));
          }
          cipherInput = {
            kind: "token",
            name: finalName,
            password: tok,
            ...(finalUsername !== "" ? { username: finalUsername } : {}),
            ...(finalUri !== "" ? { uri: finalUri } : {}),
            ...(finalNotes !== "" ? { notes: finalNotes } : {}),
            ...(finalCustomFields.length > 0 ? { customFields: finalCustomFields } : {}),
          };
          grantSecret = {
            kind: "token",
            name: finalName,
            provider: "bitwarden",
            fields: { value: tok },
          };
        }

        // Ask for user presence before writing to Bitwarden.
        yield* askPerson(inner, t("core-views.passwords.saveApproveReason", { name: finalName }), "password_refused");

        // Re-check unlock epoch after user presence (a lock/unlock or disconnect meanwhile aborts).
        const m1 = mem(inner);
        if (!m1.enabled || !m1.config || !m1.unlocked || !m1.userKey || m1.unlockEpoch !== epoch) {
          return yield* fail("password_locked", t("core-views.passwords.unlockBeforeApprove"));
        }

        const urls = normalizeBitwardenUrls(config.serverUrl);
        const token = yield* ensureAccessToken(inner, config, urls);
        const rand = (buf: Uint8Array) => inner.host.randomBytes(buf);

        const targetFolder = typeof p.folder === "string"
          ? p.folder.trim()
          : (r.save.folder ?? config.folderName ?? "").trim();
        let folderId: string | null = null;
        let savedFolderName: string | undefined;
        if (targetFolder !== "") {
          const existing = m1.folders.find((f) => f.name.trim().toLowerCase() === targetFolder.toLowerCase());
          if (existing) {
            folderId = existing.id;
            savedFolderName = existing.name;
          } else {
            const createdFolder = yield* createFolder(inner.host, urls, token, userKey, targetFolder, rand);
            m1.folders = [...m1.folders, createdFolder];
            folderId = createdFolder.id;
            savedFolderName = createdFolder.name;
          }
        }

        const created = yield* createCipher(
          inner.host,
          urls,
          token,
          userKey,
          {
            ...cipherInput,
            folderId,
          },
          rand,
        );

        const now = nowS(inner);
        let grant: PasswordGrant | undefined;
        if (r.save.grant && p.grantNow !== false && grantSecret !== null && r.box !== "") {
          const eph = new Uint8Array(32);
          inner.host.randomBytes(eph);
          grant = signPasswordObject(
            {
              v: 1 as const,
              ws,
              request: r.id,
              provider: "bitwarden" as const,
              matchedName: finalName,
              mode: r.mode,
              hosts: r.hosts,
              scope: "once" as const,
              exp: now + GRANT_TTL_SECS,
              secret: sealPasswordSecret(r.box, utf8(JSON.stringify(grantSecret)), passwordGrantContext(ws, r.id), eph),
              at: now,
            },
            PASSWORD_TAG.grant,
            signer,
          );
        }

        const complete: PasswordSaveComplete = signPasswordObject(
          {
            v: 1 as const,
            ws,
            request: r.id,
            provider: "bitwarden" as const,
            name: finalName,
            kind: finalKind,
            ...(created.id ? { itemId: created.id } : {}),
            ...(savedFolderName ? { folder: savedFolderName } : {}),
            ...(grant ? { grant } : {}),
            at: now,
          },
          PASSWORD_TAG.saveComplete,
          signer,
        );

        yield* askStation(inner, `${ws}/${station}`, "POST", "/passwords/saves/complete", complete, ctx);
        m1.requests.get(ws)?.delete(r.id);
        m1.settled.set(r.id, { status: "saved", provider: "bitwarden", matchedName: finalName });
        // Add the newly created item to local memory so follow-up password_use works immediately.
        if (created.id && finalKind !== "note") {
          const newItem: BitwardenItem = {
            id: created.id,
            ...(folderId ? { folderId } : {}),
            name: finalName,
            kind: finalKind,
            cipherType: finalKind === "ssh_key" ? 5 : 1,
            uris: finalUri !== "" ? [finalUri] : [],
            ...(finalUri !== "" ? { uriRules: [{ uri: finalUri, match: null }] } : {}),
            ...(finalUsername !== "" ? { username: finalUsername } : {}),
            ...(finalKind === "login"
              ? { password: rawPassword || rawValue }
              : finalKind === "token"
                ? { password: rawValue || rawPassword }
                : {}),
            ...(finalKind === "ssh_key"
              ? {
                  sshPrivateKey: rawPrivateKey || rawValue,
                  ...(rawPublicKey !== "" ? { sshPublicKey: rawPublicKey } : {}),
                }
              : {}),
          };
          m1.items = [...m1.items, newItem];
        }
        armLockTimer(inner);
        notifyChanged(inner, ws);
        return {
          request: r.id,
          status: "saved",
          provider: "bitwarden",
          name: finalName,
          kind: finalKind,
          ...(created.id ? { itemId: created.id } : {}),
          ...(savedFolderName ? { folder: savedFolderName } : {}),
          ...(grant ? { grantId: r.id, exp: grant.exp } : {}),
        };
      }

      // A site's sign-in card answered from Bitwarden (`{station, session?, id, site, itemId?, account?, expect?,
      // confirmed?, keep?}`). Asked first (nothing picked and confirmed), it answers the site's logins to pick from and the
      // station they would go to (`{station, stationAddress, serverUrl, email, folderName, unlockEpoch, choices}`: names
      // and accounts, nothing secret, and the plugin they were read of as the topic says it, the card taking them only of
      // the plugin as it is then). Picked on the card, which names the station and account, the pick is held to both
      // (`expect`, the station's address the list gave; `account`, the account it showed): the chat moved since, or the
      // login's account changed, the list again.
      // Then the person's presence is asked, the plugin read again (held to both again), and the login's account,
      // password, one-time code and URI rules sent to that station's `fill-for` with the card's site: the station decides
      // by the rules, on the tab's own address just before typing, which page takes it. The chat's station is the one it
      // is on now (a chat moved: its card's, never the page's it was opened from).
      case "signinFill": {
        const given = typeof p.station === "string" ? p.station : "";
        const session = typeof p.session === "string" ? p.session : "";
        const id = typeof p.id === "string" ? p.id.trim() : "";
        const site = typeof p.site === "string" ? p.site : "";
        if (given === "" || id === "" || parseCanonicalOrigin(site) === null) return yield* fail("password_invalid", t("core-views.passwords.missingRequest"));
        const station = (session !== "" ? inner.data.chatNow(given, { session })?.station : undefined) ?? given;
        const stationName = stationNameOf(inner, station);
        const m0 = mem(inner);
        if (!m0.enabled) return yield* fail("password_disabled", t("core-views.passwords.disabled"));
        if (!m0.config) return yield* fail("password_disconnected", t("core-views.passwords.signinConnect"));
        // (locked: a biometric unlock is asked now, the person having pressed for it; a PIN or the master password is
        // typed where the plugin is)
        if (!bitwardenProvider(m0).isUnlocked()) {
          if (m0.config.unlockMethod !== "biometric") return yield* fail("password_locked", t("core-views.passwords.signinUnlock"));
          yield* runCall(inner, { ...call, name: "unlock", params: {} }, ctx);
        }
        const m = mem(inner);
        if (!m.config || !bitwardenProvider(m).isUnlocked()) return yield* fail("password_locked", t("core-views.passwords.signinUnlock"));
        // (the unlock this call is made under: one locked and unlocked again while the person is asked confirms nothing,
        // as the Pion core's fence says, `PwFence.unlock`)
        const epoch = m.unlockEpoch;
        const fallback = effectiveDefaultMatch(m);
        const manual = p.manual === true;
        // (what the card lists: the station each pick goes to, by its address, and each login's account, a pick held to
        // both and to what the card was shown: each login's full account kept by the card, a manual pick's whole list too)
        const cardKey = `${id}\0${station}`;
        const shownOf = (of: readonly BitwardenItem[]) => {
          const all = m.signinShownUsernames;
          if (!all.has(cardKey) && all.size >= SIGNIN_CARDS_SHOWN) all.clear();
          const shown = all.get(cardKey) ?? new Map<string, string>();
          for (const it of of) shown.set(it.id, it.username ?? "");
          all.set(cardKey, shown);
          return of.map((it) => ({
            id: it.id,
            name: capUtf8Bytes(it.name, MAX_CHOICE_FIELD_BYTES),
            username: capUtf8Bytes(it.username ?? "", MAX_CHOICE_FIELD_BYTES),
          }));
        };
        // (each list says the plugin it was read of, as the topic says it: its server, account, folder and unlock, so a
        // card takes it only of the plugin as it is then)
        const vault = () => ({
          serverUrl: m.config?.serverUrl ?? "https://vault.bitwarden.com",
          email: m.config?.email ?? "",
          folderName: m.config?.folderName ?? "",
          unlockEpoch: m.unlockEpoch,
        });
        const listed = (of: readonly BitwardenItem[]) => ({
          station: stationName,
          stationAddress: station,
          ...vault(),
          choices: shownOf(of.slice(0, 10)),
        });
        // (a manual pick's: every login, names and accounts alone, the person searching them on the device)
        const listedManual = (of: readonly BitwardenItem[]) => ({
          station: stationName,
          stationAddress: station,
          manual: true,
          ...vault(),
          choices: shownOf(of),
        });
        const logins = manual ? allLogins(visibleItems(m)) : siteLogins(visibleItems(m), site, fallback);
        if (logins.length === 0) {
          if (isConfiguredFolderMissing(m)) {
            return yield* fail("password_folder_missing", t("core-views.passwords.folderMissing", { folder: m.config.folderName!.trim() }));
          }
          if (!manual && m.config.folderName?.trim() && siteLogins(m.items, site, fallback).length > 0) {
            return yield* fail("password_outside_folder", t("core-views.passwords.outsideFolder", { folder: m.config.folderName!.trim() }));
          }
          return yield* fail("password_no_match", t("core-views.passwords.signinNone", { host: site }));
        }
        const itemId = typeof p.itemId === "string" ? p.itemId : "";
        const account = typeof p.account === "string" ? p.account : "";
        const expect = typeof p.expect === "string" ? p.expect : "";
        if (itemId === "" || p.confirmed !== true || expect !== station) return manual ? listedManual(logins) : listed(logins);
        const picked = logins.find((it) => it.id === itemId);
        if (!picked) return yield* fail("password_no_match", t("core-views.passwords.signinNone", { host: site }));
        const pickedUsername = picked.username ?? "";
        const truncatedUsername = capUtf8Bytes(pickedUsername, MAX_CHOICE_FIELD_BYTES);
        const shownUsername = m.signinShownUsernames.get(cardKey)?.get(picked.id);
        if (
          truncatedUsername !== account ||
          shownUsername === undefined ||
          pickedUsername !== shownUsername
        ) {
          return manual ? listedManual(logins) : listed(logins);
        }
        yield* askPerson(
          inner,
          t(manual ? "core-views.passwords.signinReasonManual" : "core-views.passwords.signinReason", {
            name: capUtf8Bytes(picked.name, MAX_CHOICE_FIELD_BYTES),
            account: capUtf8Bytes(pickedUsername || "—", MAX_CHOICE_FIELD_BYTES),
            host: site,
            station: stationName,
          }),
          "password_refused",
        );
        // (read again as the person answered: the plugin locked, turned off or its folder changed meanwhile, nothing goes;
        // its account changed by a sync meanwhile, not the one the person was shown: the list again)
        const m1 = mem(inner);
        if (!m1.enabled || !m1.config || !bitwardenProvider(m1).isUnlocked() || m1.unlockEpoch !== epoch) {
          return yield* fail("password_locked", t("core-views.passwords.signinUnlock"));
        }
        const fallback1 = effectiveDefaultMatch(m1);
        const now = manual ? allLogins(visibleItems(m1)) : siteLogins(visibleItems(m1), site, fallback1);
        const item = now.find((it) => it.id === itemId);
        if (!item) return yield* fail("password_no_match", t("core-views.passwords.signinNone", { host: site }));
        if ((item.username ?? "") !== pickedUsername) return manual ? listedManual(now) : listed(now);
        const matchedRule = matchRuleOf(item, site, fallback1) ?? (manual ? { uri: site, match: 1 } : null);
        if (matchedRule === null) return yield* fail("password_no_match", t("core-views.passwords.signinNone", { host: site }));
        const code = item.totp ? totpCode(item.totp, nowS(inner)) : null;
        const body: Record<string, unknown> = {
          ...(item.username ? { username: item.username } : {}),
          password: item.password!,
          ...(code ? { code } : {}),
          ...(typeof p.keep === "boolean" ? { keep: p.keep } : {}),
          site,
          rule: matchedRule,
        };
        // (to the route that decides by the matched rule: a station from before it has none and types nothing, said so;
        // Farview refuses Bitwarden fill and points to Chrome or signing in on screen; other refusals are told in fixed
        // words, nothing of what was sent echoed)
        yield* Effect.mapError(
          askStation(inner, station, "POST", `/browser/sign-ins/${encodeURIComponent(id)}/fill-for`, body, ctx),
          (e) => e.status === 404
            ? new CoreError("password_station_old", t("core-views.passwords.signinStationOld"))
            : e.code === "signin_farview_unsupported"
              ? new CoreError("password_farview_unsupported", t("core-views.passwords.signinFarviewUnsupported"))
              : new CoreError("password_fill_failed", t("core-views.passwords.signinFillFailed")),
        );
        m1.signinShownUsernames.get(cardKey)?.delete(item.id);
        if (m1.unlocked) armLockTimer(inner);
        return { filled: true, name: capUtf8Bytes(item.name, MAX_CHOICE_FIELD_BYTES) };
      }

      case "deny": {
        const requestId = typeof p.request === "string" ? p.request.trim() : "";
        if (requestId === "") return yield* fail("password_invalid", t("core-views.passwords.missingRequest"));
        const m = mem(inner);
        const entry = m.requests.get(ws)?.get(requestId);
        if (!entry) {
          return yield* fail("password_not_found", t("core-views.passwords.requestNotFound"));
        }
        const { request: r, station } = entry;
        const signer = yield* signerOrOutside(inner, ws);
        const deny: PasswordDeny = signPasswordObject(
          {
            v: 1 as const,
            ws,
            request: r.id,
            at: nowS(inner),
          },
          PASSWORD_TAG.deny,
          signer,
        );
        yield* askStation(inner, `${ws}/${station}`, "POST", "/passwords/denials", deny, ctx);
        m.requests.get(ws)?.delete(r.id);
        m.settled.set(r.id, { status: "denied" });
        notifyChanged(inner, ws);
        return { request: r.id, status: "denied" };
      }

      default:
        return yield* fail("password_invalid", t("core-views.passwords.unknownCall", { name: String(call.name) }));
    }
  });
}

/// This device's lock signer, which every grant and denial is signed with (the station takes them only from a device
/// on the person's lock in force: their own, or the workspace's in safe mode). None: this device was never approved
/// onto it (a new install, or the other channel's app, which keeps its own keys), and the error says how to be.
function signerOrOutside(inner: Inner, ws: string): Effect.Effect<Signer, CoreError> {
  return Effect.flatMap(Effect.mapError(Signer.load(inner.host), asCoreError), (signer) =>
    signer
      ? Effect.succeed(signer)
      : Effect.fail(new CoreError("password_no_signer", t(safeMode(inner, ws) ? "core-misc.personal.outsideSafe" : "core-misc.personal.outside"))),
  );
}

const MAX_CHOICE_FIELD_BYTES = 256;
/// Sign-in cards whose shown logins are kept to confirm against (all let go of past it, as a lock lets them go).
const SIGNIN_CARDS_SHOWN = 64;

const utf8Encoder = new TextEncoder();

function capUtf8Bytes(s: string, maxBytes: number): string {
  if (utf8Encoder.encode(s).byteLength <= maxBytes) return s;
  let bytes = 0;
  let out = "";
  for (const ch of s) {
    const n = utf8Encoder.encode(ch).byteLength;
    if (bytes + n > maxBytes) break;
    bytes += n;
    out += ch;
  }
  return out;
}

function allLogins(items: readonly BitwardenItem[]): BitwardenItem[] {
  return items.filter((it) => it.cipherType === 1 && !!it.password);
}

function owner(inner: Inner): Owner {
  return {
    owns: (topic: Topic) => topic.topic === "passwords",
    start: (topic: Topic) => {
      const ws = String(topic.workspace ?? "");
      inner.runner.fork(
        Effect.gen(function* () {
          yield* loadConfig(inner);
          notifyChanged(inner, ws);
        }),
      );
    },
    compute: (topic: Topic) => {
      const ws = String(topic.workspace ?? "");
      mem(inner).seen.read();
      mem(inner).seen.read(ws);
      return { ok: passwordsView(inner, ws) };
    },
  };
}

export function install(inner: Inner): void {
  handlers.password = (core, call, _progress, _at, ctx) => runCall(core, call as Of, ctx);
  inner.stations.also.push({
    read: (address) => readStation(inner, address),
    event: (address, name, data) => heardEvent(inner, address, name, data),
  });
  inner.router.owners.push(owner(inner));
  inner.runner.fork(
    Effect.gen(function* () {
      yield* loadConfig(inner);
      notifyChanged(inner, null);
    }),
  );
}
