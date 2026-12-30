// Encrypted replica broker state stored inside the Directory Durable Object:
// workspace broker tokens (SHA-256 hash only), conditional fence CAS pins, tracked object bytes,
// and monthly PUT usage counters. The cloud never sees decryption keys or plaintext content.
import { clock, nowSeconds } from "../auth";
import type { Env } from "../env";
import type { DirectoryDb, DirectoryHost } from "./db";
import { MANAGERS, fail, type Row } from "./types";

export const MAX_REPLICA_OBJECT_BYTES = 64 * 1024 * 1024;
export const MAX_REPLICA_CONTROL_BYTES = 4 * 1024 * 1024;
export const MAX_REPLICA_FENCE_BYTES = 4096;
export const MAX_REPLICA_GC_KEYS = 1000;
export const REPLICA_TOKEN_PREFIX = "sfrk_";
export const PRESIGN_TTL_MIN_SEC = 60;
export const PRESIGN_TTL_MAX_SEC = 300;
export const PRESIGN_TTL_DEFAULT_SEC = 180;
const GIB_BYTES = 1024 * 1024 * 1024;
const MAX_SAFE_INT = 9007199254740991;
const S3_BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

export interface ReplicaR2Config {
  endpoint: string;
  bucket: string;
  access_key_id: string;
  secret_access_key: string;
  region: string;
}

export interface FencePin {
  owner: string;
  epoch: number;
  revision: number;
  hash: string;
  ledger: string | null;
}

export interface ReplicaFenceRow {
  workspace: string;
  key: string;
  source: string;
  pin: FencePin;
  root: string | null;
  etag: string;
  updated_at: number;
}

export interface ReplicaFenceSnapshot {
  etag: string;
  source: string;
  pin: FencePin;
  root: string | null;
}

export interface ReplicaStatusView {
  configured: boolean;
  storage_gib: number;
  used_bytes: number;
  monthly_puts: number;
  monthly_puts_limit: number;
  has_token: boolean;
  domain: string;
}

export interface ReplicaIssuedToken {
  endpoint: string;
  domain: string;
  token: string;
  storage_gib: number;
  monthly_puts_limit: number;
}

function isStrictIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  return parts.every((part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

/** Parses `REPLICA_R2_JSON` strictly; returns null when unset or invalid (fail-closed dark launch). */
export function parseReplicaR2(env: Pick<Env, "REPLICA_R2_JSON">): ReplicaR2Config | null {
  const raw = env.REPLICA_R2_JSON?.trim();
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const data = parsed as {
    endpoint?: unknown;
    bucket?: unknown;
    access_key_id?: unknown;
    secret_access_key?: unknown;
    region?: unknown;
  };
  const rawEndpoint = data.endpoint;
  if (
    typeof rawEndpoint !== "string" ||
    !rawEndpoint ||
    /\s/.test(rawEndpoint) ||
    rawEndpoint.includes("?") ||
    rawEndpoint.includes("#") ||
    rawEndpoint.includes(";") ||
    !/^https:\/\/[^/]+\/*$/.test(rawEndpoint) ||
    /:\/*$/.test(rawEndpoint)
  ) {
    return null;
  }
  const authority = rawEndpoint.slice("https://".length).replace(/\/+$/, "");
  const rawHost = authority.startsWith("[")
    ? authority.slice(0, authority.indexOf("]") + 1)
    : authority.replace(/:\d+$/, "");
  if (/^[0-9.]+$/.test(rawHost) && !isStrictIpv4(rawHost)) return null;
  let url: URL;
  try {
    url = new URL(rawEndpoint);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.search || url.hash || !/^\/+$/.test(url.pathname)) {
    return null;
  }
  if (url.port !== "") {
    const port = Number(url.port);
    if (!/^\d+$/.test(url.port) || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  const endpoint = rawEndpoint.replace(/\/+$/, "");
  const bucket = data.bucket;
  if (typeof bucket !== "string" || !S3_BUCKET_RE.test(bucket)) return null;
  const accessKeyId = data.access_key_id;
  if (typeof accessKeyId !== "string" || accessKeyId.length === 0 || /\s/.test(accessKeyId)) return null;
  const secretAccessKey = data.secret_access_key;
  if (typeof secretAccessKey !== "string" || secretAccessKey.length === 0 || /\s/.test(secretAccessKey)) return null;
  let region = "auto";
  if (data.region !== undefined && data.region !== null) {
    if (typeof data.region !== "string" || data.region.length === 0 || /\s/.test(data.region)) return null;
    region = data.region;
  }
  return {
    endpoint,
    bucket,
    access_key_id: accessKeyId,
    secret_access_key: secretAccessKey,
    region,
  };
}

export function isHex64(value: string): boolean {
  return HEX64_RE.test(value);
}

export function trimTrailingSlash(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return value.slice(0, end);
}

export function hasBadKeyChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c <= 32 || c === 127 || c === 92 || c === 63 || c === 35) return true;
  }
  return false;
}

/** Exact match to `is_protected_fence_key` in `replica_sink.pion`. */
export function isProtectedFenceKey(key: string): boolean {
  return (
    key === "fence.enc" ||
    key.endsWith("/fence.enc") ||
    key === "tombstones.enc" ||
    key.endsWith("/tombstones.enc") ||
    key === "origin.enc" ||
    key.endsWith("/origin.enc") ||
    key.endsWith(".probe")
  );
}

export function isCleanRelKey(key: string): boolean {
  if (!key || hasBadKeyChars(key) || key.startsWith("/") || key.endsWith("/")) return false;
  for (const seg of key.split("/")) {
    if (!seg || seg === "." || seg === "..") return false;
  }
  return true;
}

export function isCleanListPrefix(prefix: string): boolean {
  if (prefix === "") return true;
  if (hasBadKeyChars(prefix) || prefix.startsWith("/") || prefix.includes("//")) return false;
  const trimmed = trimTrailingSlash(prefix);
  if (trimmed === "") return false;
  return isCleanRelKey(trimmed);
}

/** Exact match to `is_valid_broker_key` in `replica_sink.pion`. */
export function isValidBrokerKey(base: string, key: string): boolean {
  const cleanBase = trimTrailingSlash(base);
  if (!cleanBase || hasBadKeyChars(cleanBase) || hasBadKeyChars(key)) return false;
  const prefix = `${cleanBase}/`;
  if (!key.startsWith(prefix) || key.length <= prefix.length) return false;
  return isCleanRelKey(key.slice(prefix.length));
}

/** Exact match to `is_immutable_staging_key` in `replica_sink.pion`. */
export function isImmutableStagingKey(base: string, key: string): boolean {
  return isValidBrokerKey(base, key) && !isProtectedFenceKey(key);
}

/** RFC 3986 encoding matching `rfc3986_encode` in `s3.pion`. */
export function rfc3986Encode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Segment-wise RFC 3986 path encoding matching `encode_s3_path` in `s3.pion`. */
export function encodeS3Path(key: string): string {
  return key.split("/").map(rfc3986Encode).join("/");
}

/** Exact match to `strong_tag` in `s3_conditional.pion`. */
export function strongTag(tag: string | null | undefined): string | null {
  if (typeof tag !== "string" || tag.length < 3 || !tag.startsWith('"') || !tag.endsWith('"')) return null;
  for (let i = 1; i < tag.length - 1; i++) {
    const c = tag.charCodeAt(i);
    if (c < 33 || c > 126 || c === 34) return null;
  }
  return tag;
}

function fenceNum(raw: string): number | null {
  if (!/^(0|[1-9]\d*)$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0 || String(n) !== raw) return null;
  return n;
}

export function parseOptionalHash(raw: string | null | undefined): { ok: true; value: string | null } | { ok: false } {
  if (typeof raw !== "string") return { ok: false };
  const trimmed = raw.trim();
  if (trimmed === "-") return { ok: true, value: null };
  if (!isHex64(trimmed)) return { ok: false };
  return { ok: true, value: trimmed };
}

export function validPin(pin: FencePin): boolean {
  return (
    isHex64(pin.owner) &&
    Number.isSafeInteger(pin.epoch) &&
    pin.epoch >= 1 &&
    Number.isSafeInteger(pin.revision) &&
    pin.revision >= pin.epoch &&
    pin.revision <= MAX_SAFE_INT &&
    isHex64(pin.hash) &&
    (pin.ledger === null || isHex64(pin.ledger))
  );
}

/** Exact match to `format_fence_pin_header` in `replica_sink.pion`. */
export function formatFencePinHeader(pin: FencePin): string {
  return `${pin.owner} ${pin.epoch} ${pin.revision} ${pin.hash} ${pin.ledger ?? "-"}`;
}

/** Exact match to `parse_fence_pin_header` in `replica_sink.pion`. */
export function parseFencePinHeader(raw: string | null | undefined): FencePin | null {
  if (typeof raw !== "string") return null;
  const parts = raw.trim().split(" ");
  if (parts.length !== 5) return null;
  const epoch = fenceNum(parts[1]!);
  const revision = fenceNum(parts[2]!);
  const ledger = parseOptionalHash(parts[4]);
  if (epoch === null || revision === null || !ledger.ok) return null;
  const pin: FencePin = {
    owner: parts[0]!,
    epoch,
    revision,
    hash: parts[3]!,
    ledger: ledger.value,
  };
  return validPin(pin) ? pin : null;
}

export function sameFencePin(a: FencePin, b: FencePin): boolean {
  return (
    a.owner === b.owner &&
    a.epoch === b.epoch &&
    a.revision === b.revision &&
    a.hash === b.hash &&
    a.ledger === b.ledger
  );
}

/** Returns lowercase 64-char SHA-256 hex digest for strings or byte arrays. */
export async function sha256Hex(input: Uint8Array | string): Promise<string> {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const buf = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function utcMonth(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 7);
}

function rowToFence(row: Row): ReplicaFenceRow {
  return {
    workspace: row.workspace as string,
    key: row.key as string,
    source: row.source as string,
    pin: {
      owner: row.pin_owner as string,
      epoch: row.pin_epoch as number,
      revision: row.pin_revision as number,
      hash: row.pin_hash as string,
      ledger: (row.pin_ledger as string | null) ?? null,
    },
    root: (row.root as string | null) ?? null,
    etag: row.etag as string,
    updated_at: row.updated_at as number,
  };
}

function sameSnapshot(existing: ReplicaFenceRow | null, expected: ReplicaFenceSnapshot | null): boolean {
  if (existing === null && expected === null) return true;
  if (existing === null || expected === null) return false;
  return (
    existing.etag === expected.etag &&
    existing.source === expected.source &&
    sameFencePin(existing.pin, expected.pin) &&
    existing.root === expected.root
  );
}

export class DirectoryReplica {
  #db: DirectoryDb;
  #host: DirectoryHost;

  constructor(db: DirectoryDb, host: DirectoryHost) {
    this.#db = db;
    this.#host = host;
  }

  #workspaceQuotaRow(workspace: string): { createdBy: string | null; explicitStorage: boolean; explicitPuts: boolean } {
    const row = this.#db.one("SELECT created_by, storage_gib, replica_monthly_puts FROM workspaces WHERE id = ?", workspace)
      ?? fail(404, "workspace_not_found");
    return {
      createdBy: (row.created_by as string | null) ?? null,
      explicitStorage: typeof row.storage_gib === "number",
      explicitPuts: typeof row.replica_monthly_puts === "number",
    };
  }

  #usedBytes(workspace: string, createdBy: string | null, explicitStorage: boolean): number {
    if (explicitStorage) {
      return this.#db.one("SELECT COALESCE(SUM(size), 0) AS n FROM replica_objects WHERE workspace = ?", workspace)!.n as number;
    }
    if (!createdBy) return 0;
    return this.#db.one(
      `SELECT COALESCE(SUM(o.size), 0) AS n FROM replica_objects o
       JOIN workspaces w ON w.id = o.workspace
       WHERE w.created_by = ? AND w.storage_gib IS NULL`,
      createdBy,
    )!.n as number;
  }

  #usedMonthlyPuts(workspace: string, createdBy: string | null, explicitPuts: boolean, month: string): number {
    if (explicitPuts) {
      return this.#db.one("SELECT COALESCE(puts, 0) AS n FROM replica_monthly_usage WHERE workspace = ? AND month = ?", workspace, month)?.n as number ?? 0;
    }
    if (!createdBy) return 0;
    return this.#db.one(
      `SELECT COALESCE(SUM(u.puts), 0) AS n FROM replica_monthly_usage u
       JOIN workspaces w ON w.id = u.workspace
       WHERE w.created_by = ? AND w.replica_monthly_puts IS NULL AND u.month = ?`,
      createdBy,
      month,
    )!.n as number;
  }

  #resolveWorkspace(tokenHash: string, domain: string): string {
    if (!isHex64(tokenHash)) fail(401, "unauthorized");
    const row = this.#db.one("SELECT workspace FROM replica_tokens WHERE token_hash = ?", tokenHash) ?? fail(401, "unauthorized");
    const workspace = row.workspace as string;
    if (!domain || domain !== workspace) fail(403, "wrong_domain");
    return workspace;
  }

  #incrementPuts(workspace: string, month: string): void {
    this.#db.run(
      `INSERT INTO replica_monthly_usage (workspace, month, puts) VALUES (?, ?, 1)
       ON CONFLICT (workspace, month) DO UPDATE SET puts = puts + 1`,
      workspace,
      month,
    );
  }

  #upsertObject(workspace: string, key: string, size: number, sha256: string, etag: string | null, nowSec: number): void {
    this.#db.run(
      `INSERT INTO replica_objects (workspace, key, size, sha256, etag, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (workspace, key) DO UPDATE SET size = excluded.size, sha256 = excluded.sha256, etag = excluded.etag, created_at = excluded.created_at`,
      workspace,
      key,
      size,
      sha256,
      etag,
      nowSec,
    );
  }

  #checkAndReserveQuota(workspace: string, key: string, sha256: string, size: number, nowMs: number, idempotentSameSha: boolean): { deltaBytes: number; sameSha: boolean; month: string } {
    const caps = this.#host.workspaceCaps(workspace);
    if (caps.storage_gib <= 0) fail(403, "storage_not_available");
    const q = this.#workspaceQuotaRow(workspace);
    const month = utcMonth(nowMs);
    const usedPuts = this.#usedMonthlyPuts(workspace, q.createdBy, q.explicitPuts, month);
    if (usedPuts + 1 > caps.replica_monthly_puts) fail(429, "replica_put_limit");
    const existing = this.#db.one("SELECT size, sha256 FROM replica_objects WHERE workspace = ? AND key = ?", workspace, key);
    const sameSha = Boolean(existing && idempotentSameSha && existing.sha256 === sha256);
    const deltaBytes = sameSha ? 0 : (existing ? Math.max(0, size - (existing.size as number)) : size);
    const usedBytes = this.#usedBytes(workspace, q.createdBy, q.explicitStorage);
    const limitBytes = caps.storage_gib * GIB_BYTES;
    if (usedBytes + deltaBytes > limitBytes) fail(429, "replica_storage_limit");
    return { deltaBytes, sameSha, month };
  }

  status(sub: string, workspace: string): ReplicaStatusView {
    this.#db.role(sub, workspace);
    const configured = parseReplicaR2(this.#db.env) !== null;
    const caps = this.#host.workspaceCaps(workspace);
    const q = this.#workspaceQuotaRow(workspace);
    const month = utcMonth(clock.now());
    const usedBytes = this.#usedBytes(workspace, q.createdBy, q.explicitStorage);
    const monthlyPuts = this.#usedMonthlyPuts(workspace, q.createdBy, q.explicitPuts, month);
    const hasToken = Boolean(this.#db.one("SELECT 1 AS x FROM replica_tokens WHERE workspace = ?", workspace));
    return {
      configured,
      storage_gib: caps.storage_gib,
      used_bytes: usedBytes,
      monthly_puts: monthlyPuts,
      monthly_puts_limit: caps.replica_monthly_puts,
      has_token: hasToken,
      domain: workspace,
    };
  }

  async issueToken(sub: string, workspace: string): Promise<ReplicaIssuedToken> {
    this.#db.role(sub, workspace, MANAGERS);
    this.#db.enterprise.checkWorkspaceWritable(workspace);
    if (parseReplicaR2(this.#db.env) === null) fail(503, "replica_not_configured");
    const caps = this.#host.workspaceCaps(workspace);
    if (caps.storage_gib <= 0) fail(403, "storage_not_available");
    const raw = crypto.getRandomValues(new Uint8Array(32));
    const hex = [...raw].map((b) => b.toString(16).padStart(2, "0")).join("");
    const token = `${REPLICA_TOKEN_PREFIX}${hex}`;
    const tokenHash = await sha256Hex(token);
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run(
        `INSERT INTO replica_tokens (workspace, token_hash, created_by, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (workspace) DO UPDATE SET token_hash = excluded.token_hash, created_by = excluded.created_by, created_at = excluded.created_at`,
        workspace,
        tokenHash,
        sub,
        nowSeconds(),
      );
    });
    const endpoint = new URL(this.#db.env.PUBLIC_ORIGIN).origin;
    return {
      endpoint,
      domain: workspace,
      token,
      storage_gib: caps.storage_gib,
      monthly_puts_limit: caps.replica_monthly_puts,
    };
  }

  revokeToken(sub: string, workspace: string): { revoked: true } {
    this.#db.role(sub, workspace, MANAGERS);
    this.#db.enterprise.checkWorkspaceWritable(workspace);
    this.#db.run("DELETE FROM replica_tokens WHERE workspace = ?", workspace);
    return { revoked: true };
  }

  resolveToken(tokenHash: string, domain: string): { workspace: string } {
    const workspace = this.#resolveWorkspace(tokenHash, domain);
    return { workspace };
  }

  /** Atomically checks quotas, increments monthly PUTs, and reserves object bytes before presigning a PUT. */
  reservePut(tokenHash: string, domain: string, key: string, sha256: string, contentLength: number, nowMs: number): { workspace: string } {
    if (!isCleanRelKey(key) || isProtectedFenceKey(key)) fail(403, "protected_key");
    if (!isHex64(sha256) || !Number.isSafeInteger(contentLength) || contentLength <= 0 || contentLength > MAX_REPLICA_OBJECT_BYTES) {
      fail(400, "invalid_request");
    }
    return this.#db.ctx.storage.transactionSync(() => {
      const workspace = this.#resolveWorkspace(tokenHash, domain);
      const { sameSha, month } = this.#checkAndReserveQuota(workspace, key, sha256, contentLength, nowMs, true);
      this.#incrementPuts(workspace, month);
      if (!sameSha) {
        this.#upsertObject(workspace, key, contentLength, sha256, null, Math.floor(nowMs / 1000));
      }
      return { workspace };
    });
  }

  /** Atomically checks quotas and increments monthly PUTs before a conditional control PUT. */
  beginObjectPut(tokenHash: string, domain: string, key: string, sha256: string, size: number, nowMs: number): { workspace: string } {
    if (!isCleanRelKey(key)) fail(400, "invalid_key");
    if (!isHex64(sha256) || !Number.isSafeInteger(size) || size < 0 || size > MAX_REPLICA_CONTROL_BYTES) {
      fail(400, "invalid_request");
    }
    return this.#db.ctx.storage.transactionSync(() => {
      const workspace = this.#resolveWorkspace(tokenHash, domain);
      const { month } = this.#checkAndReserveQuota(workspace, key, sha256, size, nowMs, false);
      this.#incrementPuts(workspace, month);
      return { workspace };
    });
  }

  commitObjectPut(workspace: string, key: string, sha256: string, size: number, etag: string, nowMs: number): void {
    this.#db.run(
      `INSERT INTO replica_objects (workspace, key, size, sha256, etag, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (workspace, key) DO UPDATE SET size = excluded.size, sha256 = excluded.sha256, etag = excluded.etag, created_at = excluded.created_at`,
      workspace,
      key,
      size,
      sha256,
      etag,
      Math.floor(nowMs / 1000),
    );
  }

  /** Verifies fence CAS preconditions, checks quotas, and increments monthly PUTs before writing to R2. */
  prepareFencePublish(
    tokenHash: string,
    domain: string,
    key: string,
    source: string,
    size: number,
    sha256: string,
    ifNoneMatch: string | null,
    ifMatch: string | null,
    expectedPin: FencePin | null,
    expectedRoot: string | null,
    nowMs: number,
  ): { workspace: string; old: ReplicaFenceSnapshot | null } {
    return this.#db.ctx.storage.transactionSync(() => {
      const workspace = this.#resolveWorkspace(tokenHash, domain);
      const oldRow = this.#db.one("SELECT * FROM replica_fences WHERE workspace = ? AND key = ?", workspace, key);
      const old = oldRow ? rowToFence(oldRow) : null;
      if (old === null) {
        if (ifNoneMatch !== "*" || ifMatch !== null || expectedPin !== null) fail(412, "fence_conflict");
      } else {
        if (
          ifMatch !== old.etag ||
          old.source !== source ||
          !expectedPin ||
          !sameFencePin(old.pin, expectedPin) ||
          old.root !== expectedRoot
        ) {
          fail(412, "fence_conflict");
        }
      }
      const { month } = this.#checkAndReserveQuota(workspace, key, sha256, size, nowMs, false);
      this.#incrementPuts(workspace, month);
      return {
        workspace,
        old: old ? { etag: old.etag, source: old.source, pin: old.pin, root: old.root } : null,
      };
    });
  }

  /** Atomically re-checks the expected previous fence snapshot and records the newly written fence version. */
  commitFencePublish(
    workspace: string,
    key: string,
    source: string,
    size: number,
    sha256: string,
    expectedOld: ReplicaFenceSnapshot | null,
    nextPin: FencePin,
    nextRoot: string | null,
    newEtag: string,
    nowMs: number,
  ): void {
    this.#db.ctx.storage.transactionSync(() => {
      const curRow = this.#db.one("SELECT * FROM replica_fences WHERE workspace = ? AND key = ?", workspace, key);
      const cur = curRow ? rowToFence(curRow) : null;
      if (!sameSnapshot(cur, expectedOld)) fail(412, "fence_conflict");
      const nowSec = Math.floor(nowMs / 1000);
      this.#db.run(
        `INSERT INTO replica_fences (workspace, key, source, pin_owner, pin_epoch, pin_revision, pin_hash, pin_ledger, root, etag, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (workspace, key) DO UPDATE SET
           source = excluded.source,
           pin_owner = excluded.pin_owner,
           pin_epoch = excluded.pin_epoch,
           pin_revision = excluded.pin_revision,
           pin_hash = excluded.pin_hash,
           pin_ledger = excluded.pin_ledger,
           root = excluded.root,
           etag = excluded.etag,
           updated_at = excluded.updated_at`,
        workspace,
        key,
        source,
        nextPin.owner,
        nextPin.epoch,
        nextPin.revision,
        nextPin.hash,
        nextPin.ledger,
        nextRoot,
        newEtag,
        nowSec,
      );
      this.#upsertObject(workspace, key, size, sha256, newEtag, nowSec);
    });
  }

  /** Verifies bearer token, domain binding, and current fence state before a GC delete batch. */
  verifyFenceForGc(
    tokenHash: string,
    domain: string,
    fenceKey: string,
    source: string,
    ifMatch: string,
    expectedPin: FencePin,
    expectedRoot: string | null,
  ): { workspace: string } {
    const workspace = this.#resolveWorkspace(tokenHash, domain);
    const curRow = this.#db.one("SELECT * FROM replica_fences WHERE workspace = ? AND key = ?", workspace, fenceKey);
    const cur = curRow ? rowToFence(curRow) : null;
    if (
      !cur ||
      cur.source !== source ||
      cur.etag !== ifMatch ||
      !sameFencePin(cur.pin, expectedPin) ||
      cur.root !== expectedRoot
    ) {
      fail(412, "stale_fence");
    }
    return { workspace };
  }

  /** Removes deleted object metadata rows so their bytes are freed from storage quota. */
  deleteObjects(workspace: string, keys: readonly string[]): void {
    if (keys.length === 0) return;
    this.#db.ctx.storage.transactionSync(() => {
      for (const key of keys) {
        this.#db.run("DELETE FROM replica_objects WHERE workspace = ? AND key = ?", workspace, key);
      }
    });
  }
}
