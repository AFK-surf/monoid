// Encrypted replica broker state stored inside the Directory Durable Object:
// workspace broker tokens (SHA-256 hex only), conditional fence CAS pins & locks,
// O(1) tracked object/reserved byte totals, in-flight reservations, durable R2 deletion cleanup,
// and quota-scoped monthly PUT usage counters. The cloud never sees decryption keys or plaintext content.
import { clock, nowSeconds } from "../auth";
import type { Env } from "../env";
import type { DirectoryDb, DirectoryHost } from "./db";
import { MANAGERS, fail, type Row } from "./types";

export const MAX_REPLICA_OBJECT_BYTES = 64 * 1024 * 1024;
export const MAX_REPLICA_CONTROL_BYTES = 16 * 1024 * 1024;
export const MAX_REPLICA_FENCE_BYTES = 4096;
export const MAX_REPLICA_GC_KEYS = 5000;
export const REPLICA_TOKEN_PREFIX = "sfrk_";
export const PRESIGN_TTL_MIN_SEC = 60;
export const PRESIGN_TTL_MAX_SEC = 300;
export const PRESIGN_TTL_DEFAULT_SEC = 180;
export const PRESIGN_GRACE_SEC = 30;
export const FENCE_PUBLISH_LOCK_SEC = 120;
export const FENCE_GC_LOCK_SEC = 120;
export const INFLIGHT_STALE_SEC = 180;
export const CONTROL_PUT_TIMEOUT_MS = 60_000;
export const DELETE_BATCH_TIMEOUT_MS = 30_000;
export const RECONCILE_RETRY_BACKOFF_SEC = 300;
export const CLEANUP_RETRY_BACKOFF_SEC = 60;
const GIB_BYTES = 1024 * 1024 * 1024;
const MAX_SAFE_INT = 9007199254740991;
const S3_BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const PRINTABLE_ASCII_RE = /^[\x21-\x7e]+$/;
const DNS_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const STRICT_IPV4_PART_RE = /^(?:0|[1-9]\d{0,2})$/;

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

export interface ReplicaFenceHeadSnapshot extends ReplicaFenceSnapshot {
  size: number;
  sha256: string;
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

export type PrepareFenceResult =
  | { needsReconcile: true; workspace: string; expectedLockOpId: string | null; expectedCurEtag: string | null }
  | { needsReconcile: false; workspace: string; opId: string; inflightId: string; old: ReplicaFenceSnapshot | null };

export type BeginGcResult =
  | { needsReconcile: true; workspace: string; expectedLockOpId: string | null; expectedCurEtag: string | null }
  | { needsReconcile: false; workspace: string; opId: string; snapshotGen: number; startedAtSec: number };

export interface ExpiredPresignRow {
  workspace: string;
  key: string;
  generation: number;
  size: number;
  expires_at: number;
}

export interface StaleInflightRow {
  id: string;
  workspace: string;
  key: string;
  delta_bytes: number;
  target_size: number | null;
  target_sha256: string | null;
  lock_key: string | null;
  lock_op_id: string | null;
  lock_kind: string | null;
  lock_cur_etag: string | null;
}

interface QuotaScope {
  createdBy: string | null;
  explicitStorage: boolean;
  explicitPuts: boolean;
  storageShared: boolean;
  putsShared: boolean;
  storageScope: string;
  putsScope: string;
}

function isStrictIpv4(host: string): boolean {
  const parts = host.split(".");
  return parts.length === 4 && parts.every((part) => STRICT_IPV4_PART_RE.test(part) && Number(part) <= 255);
}

function isValidStrictHost(host: string, isIpv6: boolean): boolean {
  if (!host) return false;
  if (isIpv6) {
    try {
      const u = new URL(`https://[${host}]/`);
      return u.hostname.startsWith("[") && u.hostname.endsWith("]");
    } catch {
      return false;
    }
  }
  if (/^[0-9.]+$/.test(host)) return isStrictIpv4(host);
  if (host.length > 253 || host.startsWith(".") || host.endsWith(".")) return false;
  const labels = host.split(".");
  if (!labels.every((label) => DNS_LABEL_RE.test(label))) return false;
  const last = labels[labels.length - 1]!;
  return !/^\d+$/.test(last) && !/^0[xX][0-9a-fA-F]*$/.test(last);
}

/** Parses `REPLICA_R2_JSON` strictly; matches `cloud/deploy.py` and fails closed with null. */
export function parseReplicaR2(env: Pick<Env, "REPLICA_R2_JSON">): ReplicaR2Config | null {
  const raw = env.REPLICA_R2_JSON?.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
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
    !PRINTABLE_ASCII_RE.test(rawEndpoint) ||
    rawEndpoint.includes("?") ||
    rawEndpoint.includes("#") ||
    rawEndpoint.includes(";") ||
    rawEndpoint.includes("\\") ||
    !/^https:\/\/[^/]+\/*$/.test(rawEndpoint) ||
    /:\/*$/.test(rawEndpoint)
  ) {
    return null;
  }
  const authority = rawEndpoint.slice("https://".length).replace(/\/+$/, "");
  if (!authority || authority.includes("@")) return null;
  let portRaw: string | undefined;
  if (authority.startsWith("[")) {
    const m = /^\[([0-9A-Fa-f:.]+)\](?::([0-9]+))?$/.exec(authority);
    if (!m || !isValidStrictHost(m[1]!, true)) return null;
    portRaw = m[2];
  } else {
    const m = /^([^:\[\]]+)(?::([0-9]+))?$/.exec(authority);
    if (!m || !isValidStrictHost(m[1]!, false)) return null;
    portRaw = m[2];
  }
  if (portRaw !== undefined) {
    const port = Number(portRaw);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  const endpoint = rawEndpoint.replace(/\/+$/, "");
  try {
    new URL(endpoint);
  } catch {
    return null;
  }
  const bucket = data.bucket;
  if (typeof bucket !== "string" || !S3_BUCKET_RE.test(bucket)) return null;
  const accessKeyId = data.access_key_id;
  if (typeof accessKeyId !== "string" || !PRINTABLE_ASCII_RE.test(accessKeyId)) return null;
  const secretAccessKey = data.secret_access_key;
  if (typeof secretAccessKey !== "string" || !PRINTABLE_ASCII_RE.test(secretAccessKey)) return null;
  let region = "auto";
  if (data.region !== undefined && data.region !== null) {
    if (typeof data.region !== "string" || !PRINTABLE_ASCII_RE.test(data.region)) return null;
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

/** Clean relative key check aligned with `validate_presigned_url` (rejects `..` anywhere). */
export function isCleanRelKey(key: string): boolean {
  if (!key || hasBadKeyChars(key) || key.startsWith("/") || key.endsWith("/") || key.includes("..")) return false;
  for (const seg of key.split("/")) {
    if (!seg || seg === "." || seg === "..") return false;
  }
  return true;
}

export function isCleanListPrefix(prefix: string): boolean {
  if (prefix === "") return true;
  if (hasBadKeyChars(prefix) || prefix.startsWith("/") || prefix.includes("//") || prefix.includes("..")) return false;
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

/** Returns UTC `YYYY-MM` shifted back by `months` months. */
export function utcMonthAgo(nowMs: number, months: number): string {
  const d = new Date(nowMs);
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - months, 1));
  return target.toISOString().slice(0, 7);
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

function isNewerPin(candidate: FencePin, current: FencePin): boolean {
  return candidate.epoch > current.epoch || (candidate.epoch === current.epoch && candidate.revision > current.revision);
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

  #nextGen(): number {
    const row = this.#db.one(
      `INSERT INTO replica_seq (id, next_gen) VALUES (1, 1)
       ON CONFLICT (id) DO UPDATE SET next_gen = next_gen + 1
       RETURNING next_gen`,
    );
    return row!.next_gen as number;
  }

  #currentGen(): number {
    const row = this.#db.one("SELECT next_gen FROM replica_seq WHERE id = 1");
    return (row?.next_gen as number | undefined) ?? 0;
  }

  #addTotals(workspace: string, committedDelta: number, reservedDelta: number): void {
    if (committedDelta === 0 && reservedDelta === 0) return;
    this.#db.run(
      `INSERT INTO replica_workspace_totals (workspace, committed_bytes, reserved_bytes) VALUES (?, MAX(0, ?), MAX(0, ?))
       ON CONFLICT (workspace) DO UPDATE SET
         committed_bytes = MAX(0, committed_bytes + ?),
         reserved_bytes = MAX(0, reserved_bytes + ?)`,
      workspace,
      committedDelta,
      reservedDelta,
      committedDelta,
      reservedDelta,
    );
  }

  #isPersonalWithCreator(workspace: string, createdBy: string | null, maxMembers: unknown, maxStations: unknown): boolean {
    if (!createdBy) return false;
    if (maxMembers != null && maxStations != null) return false;
    if (this.#db.enterprise.workspaceCaps(workspace) !== null) return false;
    return Boolean(this.#db.one("SELECT 1 AS x FROM users WHERE sub = ?", createdBy));
  }

  #quotaScope(workspace: string): QuotaScope {
    const row = this.#db.one("SELECT created_by, max_members, max_stations, storage_gib, replica_monthly_puts FROM workspaces WHERE id = ?", workspace)
      ?? fail(404, "workspace_not_found");
    const createdBy = (row.created_by as string | null) ?? null;
    const explicitStorage = typeof row.storage_gib === "number";
    const explicitPuts = typeof row.replica_monthly_puts === "number";
    const personal = this.#isPersonalWithCreator(workspace, createdBy, row.max_members, row.max_stations);
    const storageShared = personal && !explicitStorage;
    const putsShared = personal && !explicitPuts;
    return {
      createdBy,
      explicitStorage,
      explicitPuts,
      storageShared,
      putsShared,
      storageScope: storageShared ? `acct:${createdBy!}` : `ws:${workspace}`,
      putsScope: putsShared ? `acct:${createdBy!}` : `ws:${workspace}`,
    };
  }

  #workspaceExists(workspace: string): boolean {
    return Boolean(this.#db.one("SELECT 1 AS x FROM workspaces WHERE id = ?", workspace));
  }

  /** O(1) per workspace byte accounting using `replica_workspace_totals` + pending R2 deletion bytes. */
  #usedBytes(workspace: string, scope: QuotaScope): number {
    if (!scope.storageShared) {
      const row = this.#db.one("SELECT committed_bytes + reserved_bytes AS n FROM replica_workspace_totals WHERE workspace = ?", workspace);
      return (row?.n as number | undefined) ?? 0;
    }
    const createdBy = scope.createdBy!;
    const wsRows = this.#db.rows(
      "SELECT id, max_members, max_stations FROM workspaces WHERE created_by = ? AND storage_gib IS NULL",
      createdBy,
    );
    let total = 0;
    const sharedIds: string[] = [];
    for (const w of wsRows) {
      const id = w.id as string;
      if (w.max_members != null && w.max_stations != null) continue;
      if (this.#db.enterprise.workspaceCaps(id) !== null) continue;
      sharedIds.push(id);
    }
    if (sharedIds.length > 0) {
      const row = this.#db.one(
        `SELECT COALESCE(SUM(committed_bytes + reserved_bytes), 0) AS n
         FROM replica_workspace_totals
         WHERE workspace IN (SELECT value FROM json_each(?))`,
        JSON.stringify(sharedIds),
      );
      total += (row?.n as number | undefined) ?? 0;
    }
    const pending = this.#db.one(
      "SELECT COALESCE(SUM(pending_bytes), 0) AS n FROM replica_cleanup WHERE created_by = ? AND explicit_storage = 0",
      createdBy,
    );
    total += (pending?.n as number | undefined) ?? 0;
    return total;
  }

  #usedMonthlyPuts(scope: QuotaScope, month: string): number {
    const row = this.#db.one("SELECT puts AS n FROM replica_monthly_usage WHERE scope = ? AND month = ?", scope.putsScope, month);
    return (row?.n as number | undefined) ?? 0;
  }

  #resolveWorkspace(tokenHash: string, domain: string): string {
    if (!isHex64(tokenHash)) fail(401, "unauthorized");
    const row = this.#db.one("SELECT workspace FROM replica_tokens WHERE token_hash = ?", tokenHash) ?? fail(401, "unauthorized");
    const workspace = row.workspace as string;
    if (!domain || domain !== workspace) fail(403, "wrong_domain");
    return workspace;
  }

  #incrementPuts(scope: QuotaScope, month: string): void {
    this.#db.run(
      `INSERT INTO replica_monthly_usage (scope, month, puts) VALUES (?, ?, 1)
       ON CONFLICT (scope, month) DO UPDATE SET puts = puts + 1`,
      scope.putsScope,
      month,
    );
  }

  #releaseInflight(workspace: string, inflightId: string | null): void {
    if (!inflightId) return;
    const row = this.#db.one("SELECT delta_bytes FROM replica_inflight_puts WHERE id = ? AND workspace = ?", inflightId, workspace);
    if (!row) return;
    this.#db.run("DELETE FROM replica_inflight_puts WHERE id = ? AND workspace = ?", inflightId, workspace);
    this.#addTotals(workspace, 0, -(row.delta_bytes as number));
  }

  #insertInflight(workspace: string, key: string, deltaBytes: number, nowSec: number, targetSize: number | null, targetSha256: string | null): string {
    const opId = crypto.randomUUID();
    this.#db.run(
      "INSERT INTO replica_inflight_puts (id, workspace, key, delta_bytes, target_size, target_sha256, created_at, next_check_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0)",
      opId,
      workspace,
      key,
      deltaBytes,
      targetSize,
      targetSha256,
      nowSec,
    );
    this.#addTotals(workspace, 0, deltaBytes);
    return opId;
  }

  #upsertCommittedObject(workspace: string, key: string, size: number, sha256: string | null, etag: string | null, nowSec: number): void {
    const existing = this.#db.one("SELECT size FROM replica_objects WHERE workspace = ? AND key = ?", workspace, key);
    const oldSize = existing ? (existing.size as number) : 0;
    const gen = this.#nextGen();
    this.#db.run(
      `INSERT INTO replica_objects (workspace, key, size, sha256, etag, created_at, generation, state, expires_at, next_check_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'committed', NULL, 0)
       ON CONFLICT (workspace, key) DO UPDATE SET
         size = excluded.size,
         sha256 = COALESCE(excluded.sha256, replica_objects.sha256),
         etag = excluded.etag,
         created_at = excluded.created_at,
         generation = excluded.generation,
         state = 'committed',
         expires_at = replica_objects.expires_at,
         next_check_at = 0`,
      workspace,
      key,
      size,
      sha256,
      etag,
      nowSec,
      gen,
    );
    this.#addTotals(workspace, size - oldSize, 0);
  }

  #checkPutCap(workspace: string, scope: QuotaScope, month: string): { storageGib: number; limitBytes: number } {
    const caps = this.#host.workspaceCaps(workspace);
    if (caps.storage_gib <= 0) fail(403, "storage_not_available");
    const usedPuts = this.#usedMonthlyPuts(scope, month);
    if (usedPuts + 1 > caps.replica_monthly_puts) fail(429, "replica_put_limit");
    return { storageGib: caps.storage_gib, limitBytes: caps.storage_gib * GIB_BYTES };
  }

  status(sub: string, workspace: string): ReplicaStatusView {
    this.#db.role(sub, workspace);
    const configured = parseReplicaR2(this.#db.env) !== null;
    const caps = this.#host.workspaceCaps(workspace);
    const scope = this.#quotaScope(workspace);
    const month = utcMonth(clock.now());
    const usedBytes = this.#usedBytes(workspace, scope);
    const monthlyPuts = this.#usedMonthlyPuts(scope, month);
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

  /**
   * Called inside `DirectoryWorkspaces.remove` transaction: enqueues durable R2 prefix cleanup,
   * holds shared personal quota bytes until R2 is confirmed empty, and deletes workspace-scoped rows
   * while preserving account-scoped monthly PUT counters (`acct:<sub`).
   */
  removeWorkspaceTx(workspace: string, nowSec = nowSeconds()): void {
    const w = this.#db.one("SELECT created_by, max_members, max_stations, storage_gib FROM workspaces WHERE id = ?", workspace);
    const createdBy = (w?.created_by as string | null) ?? null;
    const explicitStorageFlag = w && typeof w.storage_gib !== "number" && this.#isPersonalWithCreator(workspace, createdBy, w.max_members, w.max_stations) ? 0 : 1;
    const totals = this.#db.one("SELECT committed_bytes, reserved_bytes FROM replica_workspace_totals WHERE workspace = ?", workspace);
    const pendingBytes = ((totals?.committed_bytes as number | undefined) ?? 0) + ((totals?.reserved_bytes as number | undefined) ?? 0);
    const hasAny =
      pendingBytes > 0 ||
      Boolean(this.#db.one("SELECT 1 AS x FROM replica_tokens WHERE workspace = ?", workspace)) ||
      Boolean(this.#db.one("SELECT 1 AS x FROM replica_fences WHERE workspace = ?", workspace)) ||
      Boolean(this.#db.one("SELECT 1 AS x FROM replica_objects WHERE workspace = ? LIMIT 1", workspace)) ||
      Boolean(this.#db.one("SELECT 1 AS x FROM replica_inflight_puts WHERE workspace = ? LIMIT 1", workspace)) ||
      Boolean(this.#db.one("SELECT 1 AS x FROM replica_fence_locks WHERE workspace = ? LIMIT 1", workspace));
    if (hasAny) {
      const maxExpRow = this.#db.one("SELECT MAX(expires_at) AS m FROM replica_objects WHERE workspace = ?", workspace);
      const maxExp = (maxExpRow?.m as number | null | undefined) ?? null;
      const hasInflight =
        Boolean(this.#db.one("SELECT 1 AS x FROM replica_inflight_puts WHERE workspace = ? LIMIT 1", workspace)) ||
        Boolean(this.#db.one("SELECT 1 AS x FROM replica_fence_locks WHERE workspace = ? LIMIT 1", workspace));
      const nextAt = Math.max(
        nowSec,
        maxExp ? maxExp + PRESIGN_GRACE_SEC : 0,
        hasInflight ? nowSec + INFLIGHT_STALE_SEC + 30 : 0,
      );
      this.#db.run(
        `INSERT INTO replica_cleanup (workspace, created_by, explicit_storage, pending_bytes, created_at, next_at, attempts)
         VALUES (?, ?, ?, ?, ?, ?, 0)
         ON CONFLICT (workspace) DO UPDATE SET
           created_by = excluded.created_by,
           explicit_storage = excluded.explicit_storage,
           pending_bytes = replica_cleanup.pending_bytes + excluded.pending_bytes,
           next_at = MAX(replica_cleanup.next_at, excluded.next_at)`,
        workspace,
        createdBy,
        explicitStorageFlag,
        pendingBytes,
        nowSec,
        nextAt,
      );
    }
    for (const table of ["replica_tokens", "replica_fences", "replica_fence_locks", "replica_objects", "replica_inflight_puts", "replica_workspace_totals"]) {
      this.#db.run(`DELETE FROM ${table} WHERE workspace = ?`, workspace);
    }
    this.#db.run("DELETE FROM replica_monthly_usage WHERE scope = ?", `ws:${workspace}`);
  }

  /** Atomically checks quotas, enforces immutable key identity, increments monthly PUTs, and reserves object bytes. */
  reservePut(tokenHash: string, domain: string, key: string, sha256: string, contentLength: number, ttlSec: number, nowMs: number): { workspace: string } {
    if (!isCleanRelKey(key) || isProtectedFenceKey(key)) fail(403, "protected_key");
    if (!isHex64(sha256) || !Number.isSafeInteger(contentLength) || contentLength <= 0 || contentLength > MAX_REPLICA_OBJECT_BYTES) {
      fail(400, "invalid_request");
    }
    return this.#db.ctx.storage.transactionSync(() => {
      const workspace = this.#resolveWorkspace(tokenHash, domain);
      this.#db.enterprise.checkWorkspaceWritable(workspace);
      const scope = this.#quotaScope(workspace);
      const month = utcMonth(nowMs);
      const { limitBytes } = this.#checkPutCap(workspace, scope, month);
      const nowSec = Math.floor(nowMs / 1000);
      // Block presigns targeting any key under an active GC lock's `${base}/` prefix.
      const activeGcLocks = this.#db.rows(
        "SELECT key FROM replica_fence_locks WHERE workspace = ? AND kind = 'gc' AND expires_at > ?",
        workspace,
        nowSec,
      );
      for (const lockRow of activeGcLocks) {
        const fkey = lockRow.key as string;
        if (fkey.endsWith("/fence.enc")) {
          const basePrefix = fkey.slice(0, -"fence.enc".length);
          if (key.startsWith(basePrefix)) fail(503, "fence_busy");
        }
      }
      const newExpiresAt = nowSec + ttlSec;
      const existing = this.#db.one("SELECT size, sha256, state, expires_at FROM replica_objects WHERE workspace = ? AND key = ?", workspace, key);
      if (existing) {
        if (existing.sha256 !== sha256 || existing.size !== contentLength) {
          fail(409, "key_conflict");
        }
        this.#incrementPuts(scope, month);
        const gen = this.#nextGen();
        const curExp = (existing.expires_at as number | null) ?? 0;
        const nextExp = Math.max(curExp, newExpiresAt);
        this.#db.run(
          "UPDATE replica_objects SET generation = ?, expires_at = ? WHERE workspace = ? AND key = ?",
          gen,
          nextExp,
          workspace,
          key,
        );
        return { workspace };
      }
      const usedBytes = this.#usedBytes(workspace, scope);
      if (usedBytes + contentLength > limitBytes) fail(429, "replica_storage_limit");
      this.#incrementPuts(scope, month);
      const gen = this.#nextGen();
      this.#db.run(
        `INSERT INTO replica_objects (workspace, key, size, sha256, etag, created_at, generation, state, expires_at, next_check_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?, 'presigned', ?, 0)`,
        workspace,
        key,
        contentLength,
        sha256,
        nowSec,
        gen,
        newExpiresAt,
      );
      this.#addTotals(workspace, contentLength, 0);
      return { workspace };
    });
  }

  /** Atomically checks quotas, records an in-flight byte reservation, and increments monthly PUTs for a control PUT. */
  beginObjectPut(tokenHash: string, domain: string, key: string, sha256: string, size: number, nowMs: number): { workspace: string; opId: string } {
    if (!isCleanRelKey(key)) fail(400, "invalid_key");
    if (!isHex64(sha256) || !Number.isSafeInteger(size) || size < 0 || size > MAX_REPLICA_CONTROL_BYTES) {
      fail(400, "invalid_request");
    }
    return this.#db.ctx.storage.transactionSync(() => {
      const workspace = this.#resolveWorkspace(tokenHash, domain);
      this.#db.enterprise.checkWorkspaceWritable(workspace);
      if (this.#db.one("SELECT 1 AS x FROM replica_inflight_puts WHERE workspace = ? AND key = ?", workspace, key)) {
        fail(503, "fence_busy");
      }
      const scope = this.#quotaScope(workspace);
      const month = utcMonth(nowMs);
      const { limitBytes } = this.#checkPutCap(workspace, scope, month);
      const existing = this.#db.one("SELECT size FROM replica_objects WHERE workspace = ? AND key = ?", workspace, key);
      const deltaBytes = existing ? Math.max(0, size - (existing.size as number)) : size;
      const usedBytes = this.#usedBytes(workspace, scope);
      if (usedBytes + deltaBytes > limitBytes) fail(429, "replica_storage_limit");
      this.#incrementPuts(scope, month);
      const opId = this.#insertInflight(workspace, key, deltaBytes, Math.floor(nowMs / 1000), size, sha256);
      return { workspace, opId };
    });
  }

  /**
   * Finalizes an in-flight control PUT only if the workspace and `opId` reservation still exist.
   * During reconciliation (`isReconcile = true`), preserves the existing object's `sha256` whenever
   * the R2 `etag` is unchanged (proving the new write never replaced the prior object).
   */
  commitObjectPut(workspace: string, opId: string, key: string, sha256: string | null, size: number, etag: string, nowMs: number, isReconcile = false): void {
    this.#db.ctx.storage.transactionSync(() => {
      if (!this.#workspaceExists(workspace)) return;
      const inflight = this.#db.one("SELECT delta_bytes FROM replica_inflight_puts WHERE id = ? AND workspace = ?", opId, workspace);
      if (!inflight) return;
      let effectiveSha = sha256;
      if (isReconcile) {
        const existing = this.#db.one("SELECT etag, sha256 FROM replica_objects WHERE workspace = ? AND key = ?", workspace, key);
        if (existing && existing.etag === etag) {
          effectiveSha = (existing.sha256 as string | null) ?? null;
        }
      }
      this.#releaseInflight(workspace, opId);
      this.#upsertCommittedObject(workspace, key, size, effectiveSha, etag, Math.floor(nowMs / 1000));
    });
  }

  /** Releases an in-flight control PUT reservation on definite upstream rejection (4xx) or confirmed 404. */
  abortObjectPut(workspace: string, opId: string): void {
    this.#db.ctx.storage.transactionSync(() => {
      this.#releaseInflight(workspace, opId);
    });
  }

  /** Verifies fence lock & CAS preconditions, checks quotas, acquires publish lock, and reserves bytes. */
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
    reconciled = false,
  ): PrepareFenceResult {
    return this.#db.ctx.storage.transactionSync(() => {
      const workspace = this.#resolveWorkspace(tokenHash, domain);
      this.#db.enterprise.checkWorkspaceWritable(workspace);
      const nowSec = Math.floor(nowMs / 1000);
      const oldRow = this.#db.one("SELECT * FROM replica_fences WHERE workspace = ? AND key = ?", workspace, key);
      const old = oldRow ? rowToFence(oldRow) : null;
      const lock = this.#db.one("SELECT kind, op_id, expires_at FROM replica_fence_locks WHERE workspace = ? AND key = ?", workspace, key);
      if (lock) {
        if (lock.kind === "gc") {
          if ((lock.expires_at as number) > nowSec) fail(503, "fence_busy");
          this.#db.run("DELETE FROM replica_fence_locks WHERE workspace = ? AND key = ?", workspace, key);
        } else {
          return {
            needsReconcile: true,
            workspace,
            expectedLockOpId: lock.op_id as string,
            expectedCurEtag: old?.etag ?? null,
          };
        }
      }
      if (old === null) {
        if (ifMatch !== null) {
          if (reconciled) fail(412, "fence_conflict");
          return { needsReconcile: true, workspace, expectedLockOpId: null, expectedCurEtag: null };
        }
        if (ifNoneMatch !== "*" || expectedPin !== null) fail(412, "fence_conflict");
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
      const scope = this.#quotaScope(workspace);
      const month = utcMonth(nowMs);
      const { limitBytes } = this.#checkPutCap(workspace, scope, month);
      const existing = this.#db.one("SELECT size FROM replica_objects WHERE workspace = ? AND key = ?", workspace, key);
      const deltaBytes = existing ? Math.max(0, size - (existing.size as number)) : size;
      const usedBytes = this.#usedBytes(workspace, scope);
      if (usedBytes + deltaBytes > limitBytes) fail(429, "replica_storage_limit");
      this.#incrementPuts(scope, month);
      const inflightId = this.#insertInflight(workspace, key, deltaBytes, nowSec, size, sha256);
      const opId = crypto.randomUUID();
      this.#db.run(
        `INSERT INTO replica_fence_locks (workspace, key, kind, op_id, inflight_id, source, started_at, expires_at)
         VALUES (?, ?, 'publish', ?, ?, ?, ?, ?)`,
        workspace,
        key,
        opId,
        inflightId,
        source,
        nowSec,
        nowSec + FENCE_PUBLISH_LOCK_SEC,
      );
      return {
        needsReconcile: false,
        workspace,
        opId,
        inflightId,
        old: old ? { etag: old.etag, source: old.source, pin: old.pin, root: old.root } : null,
      };
    });
  }

  /**
   * Atomically commits a published fence. Supports idempotent settlement if a concurrent reconcile
   * already wrote the exact published state, and commits directly if `cur` still matches `expectedOld`
   * (R2 conditional write already succeeded, avoiding R2=F2 / DO=F1 split-brain).
   */
  commitFencePublish(
    workspace: string,
    opId: string,
    inflightId: string,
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
      if (!this.#workspaceExists(workspace)) return;
      const lock = this.#db.one("SELECT kind, op_id FROM replica_fence_locks WHERE workspace = ? AND key = ?", workspace, key);
      const curRow = this.#db.one("SELECT * FROM replica_fences WHERE workspace = ? AND key = ?", workspace, key);
      const cur = curRow ? rowToFence(curRow) : null;
      const isOwnLock = Boolean(lock && lock.kind === "publish" && lock.op_id === opId);
      if (
        cur !== null &&
        cur.etag === newEtag &&
        cur.source === source &&
        sameFencePin(cur.pin, nextPin) &&
        cur.root === nextRoot
      ) {
        this.#releaseInflight(workspace, inflightId);
        if (isOwnLock) {
          this.#db.run("DELETE FROM replica_fence_locks WHERE workspace = ? AND key = ? AND op_id = ?", workspace, key, opId);
        }
        return;
      }
      if (!sameSnapshot(cur, expectedOld)) fail(412, "fence_conflict");
      const nowSec = Math.floor(nowMs / 1000);
      this.#releaseInflight(workspace, inflightId);
      if (isOwnLock) {
        this.#db.run("DELETE FROM replica_fence_locks WHERE workspace = ? AND key = ? AND op_id = ?", workspace, key, opId);
      }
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
      this.#upsertCommittedObject(workspace, key, size, sha256, newEtag, nowSec);
    });
  }

  /** Releases a publish lock and its in-flight reservation on definite R2 rejection (4xx). */
  abortFencePublish(workspace: string, opId: string, key: string): void {
    this.#db.ctx.storage.transactionSync(() => {
      const lock = this.#db.one("SELECT inflight_id FROM replica_fence_locks WHERE workspace = ? AND key = ? AND kind = 'publish' AND op_id = ?", workspace, key, opId);
      if (!lock) return;
      this.#releaseInflight(workspace, (lock.inflight_id as string | null) ?? null);
      this.#db.run("DELETE FROM replica_fence_locks WHERE workspace = ? AND key = ? AND op_id = ?", workspace, key, opId);
    });
  }

  /**
   * Reconciles `replica_fences` and any crashed/leftover `publish` lock from an authoritative R2 HEAD result.
   * Guarded by `(expectedLockOpId, expectedCurEtag)` and strict `(epoch, revision)` monotonicity so a late
   * HEAD can never roll back an advanced fence or delete a newer lock.
   */
  reconcileFence(
    workspace: string,
    key: string,
    expectedLockOpId: string | null,
    expectedCurEtag: string | null,
    snapshot: ReplicaFenceHeadSnapshot | null,
    nowMs: number,
  ): void {
    this.#db.ctx.storage.transactionSync(() => {
      if (!this.#workspaceExists(workspace)) return;
      const nowSec = Math.floor(nowMs / 1000);
      const lock = this.#db.one("SELECT kind, op_id, inflight_id, expires_at FROM replica_fence_locks WHERE workspace = ? AND key = ?", workspace, key);
      const curRow = this.#db.one("SELECT * FROM replica_fences WHERE workspace = ? AND key = ?", workspace, key);
      const cur = curRow ? rowToFence(curRow) : null;
      const curLockOpId = (lock?.op_id as string | undefined) ?? null;
      const curEtag = cur?.etag ?? null;
      if (curLockOpId !== expectedLockOpId || curEtag !== expectedCurEtag) return;
      const r2IsNewer = snapshot !== null && (cur === null || (snapshot.etag !== cur.etag && isNewerPin(snapshot.pin, cur.pin)));
      if (lock) {
        if (lock.kind === "gc") {
          if ((lock.expires_at as number) > nowSec) fail(503, "fence_busy");
        } else {
          const unexpired = (lock.expires_at as number) > nowSec;
          if (unexpired && !r2IsNewer) fail(503, "fence_busy");
          this.#releaseInflight(workspace, (lock.inflight_id as string | null) ?? null);
        }
        this.#db.run("DELETE FROM replica_fence_locks WHERE workspace = ? AND key = ? AND op_id = ?", workspace, key, lock.op_id as string);
      }
      if (snapshot !== null && (cur === null || isNewerPin(snapshot.pin, cur.pin))) {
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
          snapshot.source,
          snapshot.pin.owner,
          snapshot.pin.epoch,
          snapshot.pin.revision,
          snapshot.pin.hash,
          snapshot.pin.ledger,
          snapshot.root,
          snapshot.etag,
          nowSec,
        );
        this.#upsertCommittedObject(workspace, key, snapshot.size, snapshot.sha256, snapshot.etag, nowSec);
      }
    });
  }

  /** Verifies fence state and acquires an exclusive GC lock in the same transaction. */
  beginGcDelete(
    tokenHash: string,
    domain: string,
    fenceKey: string,
    source: string,
    ifMatch: string,
    expectedPin: FencePin,
    expectedRoot: string | null,
    nowMs: number,
    reconciled = false,
  ): BeginGcResult {
    return this.#db.ctx.storage.transactionSync(() => {
      const workspace = this.#resolveWorkspace(tokenHash, domain);
      this.#db.enterprise.checkWorkspaceWritable(workspace);
      const nowSec = Math.floor(nowMs / 1000);
      const curRow = this.#db.one("SELECT * FROM replica_fences WHERE workspace = ? AND key = ?", workspace, fenceKey);
      const cur = curRow ? rowToFence(curRow) : null;
      const lock = this.#db.one("SELECT kind, op_id, expires_at FROM replica_fence_locks WHERE workspace = ? AND key = ?", workspace, fenceKey);
      if (lock) {
        if (lock.kind === "publish") {
          return {
            needsReconcile: true,
            workspace,
            expectedLockOpId: lock.op_id as string,
            expectedCurEtag: cur?.etag ?? null,
          };
        }
        if ((lock.expires_at as number) > nowSec) fail(503, "fence_busy");
        this.#db.run("DELETE FROM replica_fence_locks WHERE workspace = ? AND key = ?", workspace, fenceKey);
      }
      if (!cur) {
        if (reconciled) fail(412, "stale_fence");
        return { needsReconcile: true, workspace, expectedLockOpId: null, expectedCurEtag: null };
      }
      if (
        cur.source !== source ||
        cur.etag !== ifMatch ||
        !sameFencePin(cur.pin, expectedPin) ||
        cur.root !== expectedRoot
      ) {
        fail(412, "stale_fence");
      }
      const snapshotGen = this.#currentGen();
      const opId = crypto.randomUUID();
      this.#db.run(
        `INSERT INTO replica_fence_locks (workspace, key, kind, op_id, inflight_id, source, started_at, expires_at)
         VALUES (?, ?, 'gc', ?, NULL, ?, ?, ?)`,
        workspace,
        fenceKey,
        opId,
        source,
        nowSec,
        nowSec + FENCE_GC_LOCK_SEC,
      );
      return { needsReconcile: false, workspace, opId, snapshotGen, startedAtSec: nowSec };
    });
  }

  /** Renews an active GC lock before sending subsequent delete batches; fails closed if the lock was lost or expired. */
  renewGcLock(workspace: string, fenceKey: string, opId: string, nowMs: number): { ok: boolean } {
    return this.#db.ctx.storage.transactionSync(() => {
      const nowSec = Math.floor(nowMs / 1000);
      const lock = this.#db.one(
        "SELECT 1 AS x FROM replica_fence_locks WHERE workspace = ? AND key = ? AND kind = 'gc' AND op_id = ? AND expires_at > ?",
        workspace,
        fenceKey,
        opId,
        nowSec,
      );
      if (!lock) return { ok: false };
      this.#db.run(
        "UPDATE replica_fence_locks SET expires_at = ? WHERE workspace = ? AND key = ? AND kind = 'gc' AND op_id = ?",
        nowSec + FENCE_GC_LOCK_SEC,
        workspace,
        fenceKey,
        opId,
      );
      return { ok: true };
    });
  }

  /**
   * Releases the GC lock and removes deleted object rows only when they predate the GC snapshot.
   * Evaluates presign grace against `startedAtSec` (when `beginGcDelete` ran) so a late GC completion
   * never deletes bytes for objects whose presign was still within `expires_at + PRESIGN_GRACE_SEC` at GC start.
   */
  finishGcDelete(
    workspace: string,
    fenceKey: string,
    opId: string,
    deletedKeys: readonly string[],
    snapshotGen: number,
    startedAtSec: number,
  ): void {
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.run("DELETE FROM replica_fence_locks WHERE workspace = ? AND key = ? AND kind = 'gc' AND op_id = ?", workspace, fenceKey, opId);
      if (deletedKeys.length === 0 || !this.#workspaceExists(workspace)) return;
      let reclaimed = 0;
      for (const key of deletedKeys) {
        const row = this.#db.one(
          "SELECT size, generation, expires_at FROM replica_objects WHERE workspace = ? AND key = ? AND generation <= ?",
          workspace,
          key,
          snapshotGen,
        );
        if (!row) continue;
        const exp = row.expires_at as number | null;
        const gen = row.generation as number;
        if (exp !== null && exp + PRESIGN_GRACE_SEC > startedAtSec) {
          const nextGen = this.#nextGen();
          this.#db.run(
            "UPDATE replica_objects SET state = 'presigned', etag = NULL, generation = ?, next_check_at = 0 WHERE workspace = ? AND key = ? AND generation = ?",
            nextGen,
            workspace,
            key,
            gen,
          );
          continue;
        }
        this.#db.run("DELETE FROM replica_objects WHERE workspace = ? AND key = ? AND generation = ?", workspace, key, gen);
        reclaimed += row.size as number;
      }
      if (reclaimed > 0) this.#addTotals(workspace, -reclaimed, 0);
    });
  }

  cleanupDue(nowSec: number, limit = 10): string[] {
    return this.#db.rows(
      "SELECT workspace FROM replica_cleanup WHERE next_at <= ? ORDER BY next_at LIMIT ?",
      nowSec,
      limit,
    ).map((r) => r.workspace as string);
  }

  cleanupRetry(workspace: string, nextAt: number): void {
    this.#db.run(
      "UPDATE replica_cleanup SET next_at = ?, attempts = attempts + 1 WHERE workspace = ?",
      nextAt,
      workspace,
    );
  }

  cleanupDone(workspace: string): void {
    this.#db.run("DELETE FROM replica_cleanup WHERE workspace = ?", workspace);
  }

  expiredPresignsDue(nowSec: number, limit = 20): ExpiredPresignRow[] {
    return this.#db.rows(
      `SELECT workspace, key, generation, size, expires_at FROM replica_objects
       WHERE state = 'presigned' AND expires_at IS NOT NULL AND expires_at + ? <= ? AND next_check_at <= ?
       ORDER BY next_check_at, expires_at LIMIT ?`,
      PRESIGN_GRACE_SEC,
      nowSec,
      nowSec,
      limit,
    ) as unknown as ExpiredPresignRow[];
  }

  confirmPresign(workspace: string, key: string, generation: number, expectedExpiresAt: number, actualSize: number, etag: string | null, nowSec: number): void {
    this.#db.ctx.storage.transactionSync(() => {
      if (!this.#workspaceExists(workspace)) return;
      const row = this.#db.one(
        "SELECT size FROM replica_objects WHERE workspace = ? AND key = ? AND state = 'presigned' AND generation = ? AND expires_at = ?",
        workspace,
        key,
        generation,
        expectedExpiresAt,
      );
      if (!row) return;
      this.#db.run(
        "UPDATE replica_objects SET state = 'committed', size = ?, etag = ?, created_at = ?, next_check_at = 0 WHERE workspace = ? AND key = ? AND state = 'presigned' AND generation = ? AND expires_at = ?",
        actualSize,
        etag,
        nowSec,
        workspace,
        key,
        generation,
        expectedExpiresAt,
      );
      const delta = actualSize - (row.size as number);
      if (delta !== 0) this.#addTotals(workspace, delta, 0);
    });
  }

  expirePresign(workspace: string, key: string, generation: number, expectedExpiresAt: number): void {
    this.#db.ctx.storage.transactionSync(() => {
      if (!this.#workspaceExists(workspace)) return;
      const row = this.#db.one(
        "SELECT size FROM replica_objects WHERE workspace = ? AND key = ? AND state = 'presigned' AND generation = ? AND expires_at = ?",
        workspace,
        key,
        generation,
        expectedExpiresAt,
      );
      if (!row) return;
      this.#db.run(
        "DELETE FROM replica_objects WHERE workspace = ? AND key = ? AND state = 'presigned' AND generation = ? AND expires_at = ?",
        workspace,
        key,
        generation,
        expectedExpiresAt,
      );
      this.#addTotals(workspace, -(row.size as number), 0);
    });
  }

  retryExpiredPresign(workspace: string, key: string, generation: number, expectedExpiresAt: number, nextCheckAt: number): void {
    this.#db.run(
      "UPDATE replica_objects SET next_check_at = ? WHERE workspace = ? AND key = ? AND state = 'presigned' AND generation = ? AND expires_at = ?",
      nextCheckAt,
      workspace,
      key,
      generation,
      expectedExpiresAt,
    );
  }

  staleInflightDue(cutoffSec: number, nowSec: number, limit = 20): StaleInflightRow[] {
    return this.#db.rows(
      `SELECT p.id, p.workspace, p.key, p.delta_bytes, p.target_size, p.target_sha256,
              l.key AS lock_key, l.op_id AS lock_op_id, l.kind AS lock_kind, f.etag AS lock_cur_etag
       FROM replica_inflight_puts p
       LEFT JOIN replica_fence_locks l ON l.inflight_id = p.id
       LEFT JOIN replica_fences f ON f.workspace = l.workspace AND f.key = l.key
       WHERE p.created_at <= ? AND p.next_check_at <= ?
       ORDER BY p.next_check_at, p.created_at LIMIT ?`,
      cutoffSec,
      nowSec,
      limit,
    ) as unknown as StaleInflightRow[];
  }

  retryStaleInflight(id: string, nextCheckAt: number): void {
    this.#db.run("UPDATE replica_inflight_puts SET next_check_at = ? WHERE id = ?", nextCheckAt, id);
  }

  pruneMonthlyUsage(beforeMonth: string): void {
    this.#db.run("DELETE FROM replica_monthly_usage WHERE month < ?", beforeMonth);
  }
}
