// Cloud Replica Broker HTTP layer (`/v1/replica/*`): tenant-isolated proxy, SigV4 presigner,
// R2 fence self-healing reconciliation, batch DeleteObjects GC, and background cleanup/reconcile cron tasks.
// Zero-plaintext: the cloud never receives decryption keys or plaintext content.
import { AwsClient } from "aws4fetch";
import { bearerToken, clock, reply } from "./auth";
import type { Directory } from "./directory";
import {
  CLEANUP_RETRY_BACKOFF_SEC,
  CONTROL_PUT_TIMEOUT_MS,
  DELETE_BATCH_TIMEOUT_MS,
  encodeS3Path,
  FENCE_GC_LOCK_SEC,
  formatFencePinHeader,
  INFLIGHT_STALE_SEC,
  isCleanListPrefix,
  isCleanRelKey,
  isHex64,
  isImmutableStagingKey,
  isProtectedFenceKey,
  MAX_REPLICA_CONTROL_BYTES,
  MAX_REPLICA_FENCE_BYTES,
  MAX_REPLICA_GC_KEYS,
  MAX_REPLICA_OBJECT_BYTES,
  parseFencePinHeader,
  parseOptionalHash,
  parseReplicaR2,
  PRESIGN_TTL_DEFAULT_SEC,
  PRESIGN_TTL_MAX_SEC,
  PRESIGN_TTL_MIN_SEC,
  RECONCILE_RETRY_BACKOFF_SEC,
  REPLICA_TOKEN_PREFIX,
  sameFencePin,
  sha256Hex,
  strongTag,
  trimTrailingSlash,
  utcMonthAgo,
  type FencePin,
  type ReplicaFenceHeadSnapshot,
  type ReplicaR2Config,
} from "./directory/replica";
import { DirectoryError } from "./directory/types";
import { cloudEnterprise } from "./enterprise";
import type { Env } from "./env";

export { parseReplicaR2 };

const REPLICA_JSON_MAX_BYTES = 16 * 1024;
const REPLICA_GC_JSON_MAX_BYTES = 2 * 1024 * 1024;
const S3_DELETE_BATCH_SIZE = 1000;
const REPLICA_TOKEN_RE = new RegExp(`^${REPLICA_TOKEN_PREFIX}[0-9a-f]{64}$`);

const REPLICA_STATUS: Record<string, number> = {
  unauthorized: 401,
  wrong_domain: 403,
  storage_not_available: 403,
  protected_key: 403,
  replica_not_configured: 503,
  replica_put_limit: 429,
  replica_storage_limit: 429,
  key_conflict: 409,
  fence_conflict: 412,
  stale_fence: 412,
  fence_busy: 503,
  invalid_key: 400,
  invalid_request: 400,
  workspace_not_found: 404,
};

function statusForCode(code: string): number | undefined {
  if (Object.hasOwn(REPLICA_STATUS, code)) return REPLICA_STATUS[code];
  const extra = cloudEnterprise().extraErrorStatus;
  if (extra && Object.hasOwn(extra, code)) return extra[code];
  return undefined;
}

function replicaError(error: unknown): Response {
  if (error instanceof DirectoryError) {
    return reply({ error: error.code }, statusForCode(error.code) ?? error.status ?? 500);
  }
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") {
      const s = statusForCode(code);
      if (s !== undefined) return reply({ error: code }, s);
    }
    const fromMsg = statusForCode(error.message);
    if (fromMsg !== undefined) return reply({ error: error.message }, fromMsg);
    const match = /^DirectoryError: ([a-z_]+)$/.exec(error.message);
    if (match && match[1]) {
      const s = statusForCode(match[1]);
      if (s !== undefined) return reply({ error: match[1] }, s);
    }
  }
  throw error;
}

function r2Client(cfg: ReplicaR2Config, retries = 0): AwsClient {
  return new AwsClient({
    accessKeyId: cfg.access_key_id,
    secretAccessKey: cfg.secret_access_key,
    service: "s3",
    region: cfg.region,
    retries,
  });
}

function r2ObjectUrl(cfg: ReplicaR2Config, workspace: string, key: string): string {
  return `${cfg.endpoint}/${cfg.bucket}/${workspace}/${encodeS3Path(key)}`;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

function awsDatetime(nowMs: number): string {
  return new Date(nowMs).toISOString().replace(/[:-]|\.\d{3}/g, "");
}

// Pure TypeScript RFC 1321 MD5 digest for S3 DeleteObjects `Content-MD5` header (portable across Node & workerd).
const MD5_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];
const MD5_K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0);

/** Computes base64-encoded RFC 1321 MD5 digest of `input`. */
export function md5Base64(input: Uint8Array): string {
  const bitLen = input.byteLength * 8;
  const padLen = ((56 - ((input.byteLength + 1) % 64)) + 64) % 64;
  const total = input.byteLength + 1 + padLen + 8;
  const buf = new Uint8Array(total);
  buf.set(input);
  buf[input.byteLength] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(total - 8, bitLen >>> 0, true);
  view.setUint32(total - 4, Math.floor(bitLen / 0x100000000) >>> 0, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  const m = new Uint32Array(16);

  for (let offset = 0; offset < total; offset += 64) {
    for (let j = 0; j < 16; j++) m[j] = view.getUint32(offset + j * 4, true);
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let i = 0; i < 64; i++) {
      let f = 0;
      let g = 0;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      const sum = (a + f + MD5_K[i]! + m[g]!) >>> 0;
      const rot = ((sum << MD5_S[i]!) | (sum >>> (32 - MD5_S[i]!))) >>> 0;
      a = d;
      d = c;
      c = b;
      b = (b + rot) >>> 0;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  const out = new Uint8Array(16);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, a0, true);
  outView.setUint32(4, b0, true);
  outView.setUint32(8, c0, true);
  outView.setUint32(12, d0, true);
  return bytesToBase64(out);
}

async function readBoundedBytes(request: Request, maxBytes: number): Promise<Uint8Array | "too_large"> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    if (!/^\d+$/.test(declared.trim())) return "too_large";
    if (Number(declared.trim()) > maxBytes) return "too_large";
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return "too_large";
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function readJsonBody(request: Request, maxBytes: number): Promise<Record<string, unknown> | Response> {
  const bytes = await readBoundedBytes(request, maxBytes);
  if (bytes === "too_large") return reply({ error: "too_large" }, 413);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return reply({ error: "invalid_request" }, 400);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return reply({ error: "invalid_request" }, 400);
  }
  return parsed as Record<string, unknown>;
}

function unescapeXml(value: string): string {
  return value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function hasCompleteListXml(xml: string): boolean {
  const rootOpens = (xml.match(/<ListBucketResult(?:\s[^>]*)?>/gi) ?? []).length;
  const rootCloses = (xml.match(/<\/ListBucketResult>/gi) ?? []).length;
  if (rootOpens !== 1 || rootCloses !== 1 || !/<\/ListBucketResult>\s*$/i.test(xml)) return false;
  const truncOpens = (xml.match(/<IsTruncated(?:\s[^>]*)?>/gi) ?? []).length;
  const truncCloses = (xml.match(/<\/IsTruncated>/gi) ?? []).length;
  if (truncOpens !== 1 || truncCloses !== 1) return false;
  const contentsOpens = (xml.match(/<Contents(?:\s[^>]*)?>/gi) ?? []).length;
  const contentsCloses = (xml.match(/<\/Contents>/gi) ?? []).length;
  const keyOpens = (xml.match(/<Key(?:\s[^>]*)?>/gi) ?? []).length;
  const keyCloses = (xml.match(/<\/Key>/gi) ?? []).length;
  if (contentsOpens !== contentsCloses || contentsOpens !== keyOpens || keyOpens !== keyCloses) return false;
  const countOpens = (xml.match(/<KeyCount(?:\s[^>]*)?>/gi) ?? []).length;
  const countCloses = (xml.match(/<\/KeyCount>/gi) ?? []).length;
  if (countOpens !== countCloses || countOpens > 1) return false;
  if (countOpens === 1) {
    const countMatch = /<KeyCount(?:\s[^>]*)?>([\s\S]*?)<\/KeyCount>/i.exec(xml);
    if (!countMatch) return false;
    const rawCount = countMatch[1]!.trim();
    if (!/^\d+$/.test(rawCount) || Number(rawCount) !== keyOpens) return false;
  }
  return true;
}

/** Strips the tenant `${workspace}/` prefix from ListObjectsV2 XML and fails closed on any foreign key or truncated XML. */
function rewriteListXml(xml: string, workspace: string): string | null {
  if (!hasCompleteListXml(xml) || !/<IsTruncated(?:\s[^>]*)?>(?:true|false)<\/IsTruncated>/i.test(xml)) return null;
  const tenantPrefix = `${workspace}/`;
  let leaked = false;

  const stripTenant = (raw: string, allowExactWorkspace: boolean): string | null => {
    const decoded = unescapeXml(raw);
    if (decoded.startsWith(tenantPrefix)) return escapeXml(decoded.slice(tenantPrefix.length));
    if (allowExactWorkspace && decoded === workspace) return "";
    return null;
  };

  let out = xml.replace(/<Name(?:\s[^>]*)?>([\s\S]*?)<\/Name>/gi, () => `<Name>${escapeXml(workspace)}</Name>`);

  out = out.replace(/<Key(?:\s[^>]*)?>([\s\S]*?)<\/Key>/gi, (_m, inner: string) => {
    const stripped = stripTenant(inner, false);
    if (stripped === null) {
      leaked = true;
      return "";
    }
    return `<Key>${stripped}</Key>`;
  });

  out = out.replace(/<StartAfter(?:\s[^>]*)?>([\s\S]*?)<\/StartAfter>/gi, (_m, inner: string) => {
    if (inner === "") return "<StartAfter></StartAfter>";
    const stripped = stripTenant(inner, true);
    if (stripped === null) {
      leaked = true;
      return "";
    }
    return `<StartAfter>${stripped}</StartAfter>`;
  });

  out = out.replace(/<Prefix(?:\s[^>]*)?>([\s\S]*?)<\/Prefix>/gi, (_m, inner: string) => {
    const stripped = stripTenant(inner, true);
    if (stripped === null) {
      leaked = true;
      return "";
    }
    return `<Prefix>${stripped}</Prefix>`;
  });

  return leaked ? null : out;
}

function parseListPage(xml: string, workspace: string): { keys: string[]; isTruncated: boolean; nextToken: string | null } | null {
  if (!hasCompleteListXml(xml)) return null;
  const truncMatch = /<IsTruncated(?:\s[^>]*)?>(true|false)<\/IsTruncated>/i.exec(xml);
  if (!truncMatch) return null;
  const isTruncated = truncMatch[1]!.toLowerCase() === "true";
  const tenantPrefix = `${workspace}/`;
  const keys: string[] = [];
  for (const m of xml.matchAll(/<Key(?:\s[^>]*)?>([\s\S]*?)<\/Key>/gi)) {
    const decoded = unescapeXml(m[1]!);
    if (!decoded.startsWith(tenantPrefix)) return null;
    keys.push(decoded.slice(tenantPrefix.length));
  }
  const tokenMatch = /<NextContinuationToken(?:\s[^>]*)?>([\s\S]*?)<\/NextContinuationToken>/i.exec(xml);
  const nextToken = tokenMatch ? unescapeXml(tokenMatch[1]!) : null;
  return { keys, isTruncated, nextToken };
}

function resolveDomain(primary: string | null | undefined, headerDomain: string | null): string | null {
  const p = typeof primary === "string" ? primary.trim() : "";
  const h = headerDomain !== null ? headerDomain.trim() : "";
  if (p && h && p !== h) return null;
  const chosen = p || h;
  return chosen || null;
}

function validPinTransition(oldPin: FencePin, nextPin: FencePin): boolean {
  if (nextPin.epoch < oldPin.epoch) return false;
  if (nextPin.revision !== oldPin.revision + 1) return false;
  if (nextPin.revision - oldPin.revision < nextPin.epoch - oldPin.epoch) return false;
  if (nextPin.epoch === oldPin.epoch && nextPin.owner !== oldPin.owner) return false;
  return true;
}

function parseFenceHead(headers: Headers): ReplicaFenceHeadSnapshot | null {
  const etag = strongTag(headers.get("etag")?.trim());
  const source = headers.get("x-amz-meta-sf-source")?.trim() ?? "";
  const pin = parseFencePinHeader(headers.get("x-amz-meta-sf-pin"));
  const root = parseOptionalHash(headers.get("x-amz-meta-sf-root"));
  const sha256 = headers.get("x-amz-meta-sf-sha256")?.trim() ?? "";
  const lenRaw = headers.get("content-length")?.trim() ?? "";
  if (!etag || !isHex64(source) || !pin || !root.ok || !isHex64(sha256) || pin.hash !== sha256 || !/^\d+$/.test(lenRaw)) {
    return null;
  }
  const size = Number(lenRaw);
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_REPLICA_FENCE_BYTES) return null;
  return { etag, source, pin, root: root.value, size, sha256 };
}

async function reconcileFenceFromR2(
  r2: ReplicaR2Config,
  dir: DurableObjectStub<Directory>,
  workspace: string,
  fenceKey: string,
  expectedLockOpId: string | null,
  expectedCurEtag: string | null,
  nowMs: number,
): Promise<Response | null> {
  const client = r2Client(r2);
  let head: Response;
  try {
    head = await client.fetch(r2ObjectUrl(r2, workspace, fenceKey), { method: "HEAD" });
  } catch {
    return reply({ error: "fence_busy" }, 503);
  }
  await head.body?.cancel().catch(() => {});
  let snapshot: ReplicaFenceHeadSnapshot | null = null;
  if (head.status === 404) {
    snapshot = null;
  } else if (head.ok) {
    snapshot = parseFenceHead(head.headers);
    if (!snapshot) return reply({ error: "invalid_r2_response" }, 502);
  } else {
    return reply({ error: "fence_busy" }, 503);
  }
  try {
    await dir.replicaReconcileFence(workspace, fenceKey, expectedLockOpId, expectedCurEtag, snapshot, nowMs);
  } catch (error) {
    return replicaError(error);
  }
  return null;
}

async function deleteObjectsBatch(
  client: AwsClient,
  r2: ReplicaR2Config,
  workspace: string,
  batch: readonly string[],
): Promise<{ deleted: string[]; errors: { key: string; code: string; message: string }[] }> {
  const tenantPrefix = `${workspace}/`;
  const xml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<Delete><Quiet>false</Quiet>` +
    batch.map((k) => `<Object><Key>${escapeXml(tenantPrefix + k)}</Key></Object>`).join("") +
    `</Delete>`;
  const body = new TextEncoder().encode(xml);
  const contentMd5 = md5Base64(body);
  const deleted: string[] = [];
  const errors: { key: string; code: string; message: string }[] = [];
  const seen = new Set<string>();
  const allowed = new Set(batch);

  let upstream: Response;
  try {
    upstream = await client.fetch(`${r2.endpoint}/${r2.bucket}?delete`, {
      method: "POST",
      headers: {
        "content-type": "application/xml",
        "content-md5": contentMd5,
      },
      body,
      signal: AbortSignal.timeout(DELETE_BATCH_TIMEOUT_MS),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    for (const k of batch) errors.push({ key: k, code: "UpstreamError", message });
    return { deleted, errors };
  }

  const respXml = await upstream.text().catch(() => "");
  if (!upstream.ok) {
    for (const k of batch) errors.push({ key: k, code: `Http${upstream.status}`, message: `R2 batch delete returned ${upstream.status}` });
    return { deleted, errors };
  }

  let foreignLeak = false;
  for (const m of respXml.matchAll(/<Deleted>([\s\S]*?)<\/Deleted>/g)) {
    const km = /<Key>([\s\S]*?)<\/Key>/.exec(m[1]!);
    if (!km) continue;
    const raw = unescapeXml(km[1]!);
    if (!raw.startsWith(tenantPrefix)) {
      foreignLeak = true;
      continue;
    }
    const rel = raw.slice(tenantPrefix.length);
    if (allowed.has(rel) && !seen.has(rel)) {
      seen.add(rel);
      deleted.push(rel);
    }
  }
  for (const m of respXml.matchAll(/<Error>([\s\S]*?)<\/Error>/g)) {
    const block = m[1]!;
    const km = /<Key>([\s\S]*?)<\/Key>/.exec(block);
    const cm = /<Code>([\s\S]*?)<\/Code>/.exec(block);
    const mm = /<Message>([\s\S]*?)<\/Message>/.exec(block);
    if (!km) continue;
    const raw = unescapeXml(km[1]!);
    if (!raw.startsWith(tenantPrefix)) {
      foreignLeak = true;
      continue;
    }
    const rel = raw.slice(tenantPrefix.length);
    if (allowed.has(rel) && !seen.has(rel)) {
      seen.add(rel);
      const code = cm ? unescapeXml(cm[1]!) : "DeleteError";
      if (code === "NoSuchKey") {
        deleted.push(rel);
      } else {
        errors.push({
          key: rel,
          code,
          message: mm ? unescapeXml(mm[1]!) : "R2 failed to delete object",
        });
      }
    }
  }

  if (foreignLeak) {
    return { deleted: [], errors: batch.map((k) => ({ key: k, code: "InvalidR2Response", message: "R2 returned unexpected tenant prefix" })) };
  }

  for (const k of batch) {
    if (!seen.has(k)) {
      errors.push({ key: k, code: "MissingResult", message: "R2 DeleteObjects omitted key from response" });
    }
  }
  return { deleted, errors };
}

async function handlePresignPut(request: Request, dir: DurableObjectStub<Directory>, r2: ReplicaR2Config, tokenHash: string): Promise<Response> {
  const body = await readJsonBody(request, REPLICA_JSON_MAX_BYTES);
  if (body instanceof Response) return body;
  const domain = resolveDomain(typeof body.domain === "string" ? body.domain : null, request.headers.get("x-sf-domain"));
  if (!domain) return reply({ error: "wrong_domain" }, 403);
  const key = body.key;
  if (typeof key !== "string" || !isCleanRelKey(key)) return reply({ error: "invalid_key" }, 400);
  if (isProtectedFenceKey(key)) return reply({ error: "protected_key" }, 403);
  const sha256 = body.sha256;
  if (typeof sha256 !== "string" || !isHex64(sha256)) return reply({ error: "invalid_sha256" }, 400);
  const contentLength = body.contentLength;
  if (typeof contentLength !== "number" || !Number.isSafeInteger(contentLength) || contentLength <= 0 || contentLength > MAX_REPLICA_OBJECT_BYTES) {
    return reply({ error: "invalid_length" }, 400);
  }
  const ttlSec = body.ttlSec === undefined ? PRESIGN_TTL_DEFAULT_SEC : body.ttlSec;
  if (typeof ttlSec !== "number" || !Number.isSafeInteger(ttlSec) || ttlSec < PRESIGN_TTL_MIN_SEC || ttlSec > PRESIGN_TTL_MAX_SEC) {
    return reply({ error: "invalid_ttl" }, 400);
  }

  try {
    new URL(r2ObjectUrl(r2, domain, key));
  } catch {
    return reply({ error: "invalid_key" }, 400);
  }

  const nowMs = clock.now();
  let workspace: string;
  try {
    ({ workspace } = await dir.replicaReservePut(tokenHash, domain, key, sha256, contentLength, ttlSec, nowMs));
  } catch (error) {
    return replicaError(error);
  }

  const sha256Base64 = bytesToBase64(hexToBytes(sha256));
  const target = new URL(r2ObjectUrl(r2, workspace, key));
  target.searchParams.set("X-Amz-Expires", String(ttlSec));
  const client = r2Client(r2);
  const signed = await client.sign(target.href, {
    method: "PUT",
    headers: {
      "content-length": String(contentLength),
      "if-none-match": "*",
      "x-amz-checksum-sha256": sha256Base64,
    },
    aws: { signQuery: true, allHeaders: true, datetime: awsDatetime(nowMs) },
  });

  return reply({
    url: signed.url,
    method: "PUT",
    key,
    sha256,
    maxBytes: contentLength,
    issuedAtMs: nowMs,
    expiresAtMs: nowMs + ttlSec * 1000,
    headers: {
      "if-none-match": "*",
      "x-amz-checksum-sha256": sha256Base64,
    },
  });
}

async function handleList(request: Request, url: URL, dir: DurableObjectStub<Directory>, r2: ReplicaR2Config, tokenHash: string): Promise<Response> {
  const domain = resolveDomain(url.searchParams.get("domain"), request.headers.get("x-sf-domain"));
  if (!domain) return reply({ error: "wrong_domain" }, 403);
  const prefix = url.searchParams.get("prefix") ?? "";
  if (!isCleanListPrefix(prefix)) return reply({ error: "invalid_prefix" }, 400);
  const maxKeysRaw = url.searchParams.get("max-keys");
  if (maxKeysRaw !== null) {
    if (!/^\d+$/.test(maxKeysRaw)) return reply({ error: "invalid_max_keys" }, 400);
    const maxKeys = Number(maxKeysRaw);
    if (!Number.isSafeInteger(maxKeys) || maxKeys < 1 || maxKeys > 1000) return reply({ error: "invalid_max_keys" }, 400);
  }
  const startAfter = url.searchParams.get("start-after");
  if (startAfter !== null && startAfter !== "" && !isCleanRelKey(startAfter)) {
    return reply({ error: "invalid_start_after" }, 400);
  }
  const continuationToken = url.searchParams.get("continuation-token");

  let workspace: string;
  try {
    ({ workspace } = await dir.replicaResolveToken(tokenHash, domain));
  } catch (error) {
    return replicaError(error);
  }

  const target = new URL(`${r2.endpoint}/${r2.bucket}`);
  target.searchParams.set("list-type", "2");
  target.searchParams.set("prefix", `${workspace}/${prefix}`);
  if (maxKeysRaw !== null) target.searchParams.set("max-keys", maxKeysRaw);
  if (continuationToken) {
    target.searchParams.set("continuation-token", continuationToken);
  } else if (startAfter) {
    target.searchParams.set("start-after", `${workspace}/${startAfter}`);
  }

  const upstream = await r2Client(r2).fetch(target.href, { method: "GET" });
  if (!upstream.ok) {
    const errText = await upstream.text().catch(() => "");
    return new Response(errText, { status: upstream.status, headers: { "content-type": upstream.headers.get("content-type") ?? "text/plain", "cache-control": "no-store" } });
  }
  const rewritten = rewriteListXml(await upstream.text(), workspace);
  if (rewritten === null) return reply({ error: "invalid_r2_response" }, 502);
  return new Response(rewritten, {
    status: 200,
    headers: { "content-type": "application/xml", "cache-control": "no-store" },
  });
}

async function handleGetOrHeadObject(request: Request, url: URL, dir: DurableObjectStub<Directory>, r2: ReplicaR2Config, tokenHash: string): Promise<Response> {
  const domain = resolveDomain(url.searchParams.get("domain"), request.headers.get("x-sf-domain"));
  if (!domain) return reply({ error: "wrong_domain" }, 403);
  const key = url.searchParams.get("key") ?? "";
  if (!isCleanRelKey(key)) return reply({ error: "invalid_key" }, 400);

  let workspace: string;
  try {
    ({ workspace } = await dir.replicaResolveToken(tokenHash, domain));
  } catch (error) {
    return replicaError(error);
  }

  const reqHeaders = new Headers({ "accept-encoding": "identity" });
  const ifMatch = request.headers.get("if-match");
  if (ifMatch !== null) {
    const tag = strongTag(ifMatch.trim());
    if (!tag) return reply({ error: "invalid_etag" }, 400);
    reqHeaders.set("if-match", tag);
  }
  const range = request.headers.get("range");
  if (request.method === "GET" && range !== null) {
    reqHeaders.set("range", range);
  }

  const upstream = await r2Client(r2).fetch(r2ObjectUrl(r2, workspace, key), {
    method: request.method,
    headers: reqHeaders,
  });

  const rawEncoding = upstream.headers.get("content-encoding");
  if (rawEncoding !== null) {
    const normalized = rawEncoding.trim().toLowerCase();
    if (normalized !== "" && normalized !== "identity") {
      await upstream.body?.cancel().catch(() => {});
      return reply({ error: "invalid_r2_response" }, 502);
    }
  }

  // Never forward internal `x-amz-meta-*` headers to clients.
  const outHeaders = new Headers({ "content-encoding": "identity", "cache-control": "no-store" });
  for (const name of ["etag", "content-length", "content-range", "content-type"]) {
    const v = upstream.headers.get(name);
    if (v !== null) outHeaders.set(name, v);
  }
  if (request.method === "HEAD") {
    await upstream.body?.cancel().catch(() => {});
    return new Response(null, { status: upstream.status, headers: outHeaders });
  }
  return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
}

async function handleControlPut(
  request: Request,
  url: URL,
  path: string,
  dir: DurableObjectStub<Directory>,
  r2: ReplicaR2Config,
  tokenHash: string,
): Promise<Response> {
  const domain = resolveDomain(url.searchParams.get("domain"), request.headers.get("x-sf-domain"));
  if (!domain) return reply({ error: "wrong_domain" }, 403);
  const key = url.searchParams.get("key") ?? "";
  if (!isCleanRelKey(key)) return reply({ error: "invalid_key" }, 400);

  const isProbe = path === "/v1/replica/probe";
  const isTombstone = path === "/v1/replica/fence/tombstone";
  const isOrigin = path === "/v1/replica/fence/origin";
  if ((isProbe && !key.endsWith(".probe")) || (isTombstone && !key.endsWith("/tombstones.enc")) || (isOrigin && !key.endsWith("/origin.enc"))) {
    return reply({ error: "protected_key" }, 403);
  }

  const ifNoneMatch = request.headers.get("if-none-match");
  const ifMatchRaw = request.headers.get("if-match");
  let condHeader: ["if-none-match" | "if-match", string];
  if (isTombstone || isOrigin) {
    if (ifMatchRaw !== null || ifNoneMatch?.trim() !== "*") {
      return reply({ error: "invalid_condition" }, 400);
    }
    condHeader = ["if-none-match", "*"];
  } else {
    if ((ifNoneMatch !== null) === (ifMatchRaw !== null)) {
      return reply({ error: "invalid_condition" }, 400);
    }
    if (ifNoneMatch !== null) {
      if (ifNoneMatch.trim() !== "*") return reply({ error: "invalid_condition" }, 400);
      condHeader = ["if-none-match", "*"];
    } else {
      const tag = strongTag(ifMatchRaw!.trim());
      if (!tag) return reply({ error: "invalid_etag" }, 400);
      condHeader = ["if-match", tag];
    }
  }

  const expectedSha = request.headers.get("x-sf-body-sha256")?.trim() ?? "";
  if (!isHex64(expectedSha)) return reply({ error: "invalid_sha256" }, 400);
  const body = await readBoundedBytes(request, MAX_REPLICA_CONTROL_BYTES);
  if (body === "too_large") return reply({ error: "too_large" }, 413);
  if ((await sha256Hex(body)) !== expectedSha) return reply({ error: "body_sha256_mismatch" }, 400);

  const nowMs = clock.now();
  let workspace: string;
  let opId: string;
  try {
    ({ workspace, opId } = await dir.replicaBeginObjectPut(tokenHash, domain, key, expectedSha, body.byteLength, nowMs));
  } catch (error) {
    return replicaError(error);
  }

  let upstream: Response;
  try {
    upstream = await r2Client(r2).fetch(r2ObjectUrl(r2, workspace, key), {
      method: "PUT",
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(body.byteLength),
        [condHeader[0]]: condHeader[1],
      },
      body,
      signal: AbortSignal.timeout(CONTROL_PUT_TIMEOUT_MS),
    });
  } catch (error) {
    // Outcome unknown on network error or timeout: keep inflight reservation for cron HEAD reconciliation.
    throw error;
  }

  if (!upstream.ok) {
    if (upstream.status >= 400 && upstream.status < 500) {
      await dir.replicaAbortObjectPut(workspace, opId).catch(() => {});
    }
    const errText = await upstream.text().catch(() => "");
    return new Response(errText, { status: upstream.status, headers: { "content-type": upstream.headers.get("content-type") ?? "text/plain", "cache-control": "no-store" } });
  }
  const etag = strongTag(upstream.headers.get("etag")?.trim());
  if (!etag) return reply({ error: "missing_etag" }, 502);
  await dir.replicaCommitObjectPut(workspace, opId, key, expectedSha, body.byteLength, etag, nowMs);
  return new Response(null, { status: 200, headers: { etag, "cache-control": "no-store" } });
}

async function handleFencePublish(request: Request, dir: DurableObjectStub<Directory>, r2: ReplicaR2Config, tokenHash: string): Promise<Response> {
  const domain = request.headers.get("x-sf-domain")?.trim() ?? "";
  if (!domain) return reply({ error: "wrong_domain" }, 403);
  const source = request.headers.get("x-sf-source")?.trim() ?? "";
  const rawBase = request.headers.get("x-sf-base")?.trim() ?? "";
  const base = trimTrailingSlash(rawBase);
  const key = request.headers.get("x-sf-key")?.trim() ?? "";
  const bodySha = request.headers.get("x-sf-body-sha256")?.trim() ?? "";
  if (!isHex64(source) || !base || !isCleanRelKey(base) || key !== `${base}/fence.enc` || !isHex64(bodySha)) {
    return reply({ error: "invalid_request" }, 400);
  }
  const nextPin = parseFencePinHeader(request.headers.get("x-sf-next-pin"));
  const nextRoot = parseOptionalHash(request.headers.get("x-sf-next-root"));
  if (!nextPin || nextPin.hash !== bodySha || !nextRoot.ok) {
    return reply({ error: "invalid_pin" }, 400);
  }

  const ifNoneMatchRaw = request.headers.get("if-none-match");
  const ifMatchRaw = request.headers.get("if-match");
  let ifNoneMatch: string | null = null;
  let ifMatch: string | null = null;
  let expectedPin: FencePin | null = null;
  let expectedRoot: string | null = null;

  if (ifNoneMatchRaw !== null) {
    if (ifMatchRaw !== null || ifNoneMatchRaw.trim() !== "*" || request.headers.get("x-sf-expected-pin") !== null || request.headers.get("x-sf-expected-root") !== null) {
      return reply({ error: "invalid_condition" }, 400);
    }
    if (nextPin.revision !== nextPin.epoch) return reply({ error: "invalid_pin" }, 400);
    ifNoneMatch = "*";
  } else if (ifMatchRaw !== null) {
    ifMatch = strongTag(ifMatchRaw.trim());
    expectedPin = parseFencePinHeader(request.headers.get("x-sf-expected-pin"));
    const expRootParsed = parseOptionalHash(request.headers.get("x-sf-expected-root"));
    if (!ifMatch || !expectedPin || !expRootParsed.ok) return reply({ error: "invalid_condition" }, 400);
    if (!validPinTransition(expectedPin, nextPin)) return reply({ error: "invalid_pin" }, 400);
    expectedRoot = expRootParsed.value;
  } else {
    return reply({ error: "invalid_condition" }, 400);
  }

  const body = await readBoundedBytes(request, MAX_REPLICA_FENCE_BYTES);
  if (body === "too_large") return reply({ error: "too_large" }, 413);
  if (body.byteLength === 0 || (await sha256Hex(body)) !== bodySha) {
    return reply({ error: "body_sha256_mismatch" }, 400);
  }

  let nowMs = clock.now();
  let prep: Awaited<ReturnType<Directory["replicaPrepareFencePublish"]>>;
  try {
    prep = await dir.replicaPrepareFencePublish(tokenHash, domain, key, source, body.byteLength, bodySha, ifNoneMatch, ifMatch, expectedPin, expectedRoot, nowMs);
  } catch (error) {
    return replicaError(error);
  }
  if (prep.needsReconcile) {
    const errRes = await reconcileFenceFromR2(r2, dir, prep.workspace, key, prep.expectedLockOpId, prep.expectedCurEtag, nowMs);
    if (errRes) return errRes;
    nowMs = clock.now();
    try {
      prep = await dir.replicaPrepareFencePublish(tokenHash, domain, key, source, body.byteLength, bodySha, ifNoneMatch, ifMatch, expectedPin, expectedRoot, nowMs, true);
    } catch (error) {
      return replicaError(error);
    }
    if (prep.needsReconcile) return reply({ error: "fence_busy" }, 503);
  }

  const { workspace, opId, inflightId, old } = prep;
  let upstream: Response;
  try {
    upstream = await r2Client(r2).fetch(r2ObjectUrl(r2, workspace, key), {
      method: "PUT",
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(body.byteLength),
        "x-amz-meta-sf-source": source,
        "x-amz-meta-sf-pin": formatFencePinHeader(nextPin),
        "x-amz-meta-sf-root": nextRoot.value ?? "-",
        "x-amz-meta-sf-sha256": bodySha,
        ...(ifNoneMatch ? { "if-none-match": ifNoneMatch } : { "if-match": ifMatch! }),
      },
      body,
      signal: AbortSignal.timeout(CONTROL_PUT_TIMEOUT_MS),
    });
  } catch (error) {
    // Outcome unknown: retain publish lock & inflight reservation for R2 HEAD reconciliation.
    throw error;
  }

  if (!upstream.ok) {
    if (upstream.status >= 400 && upstream.status < 500) {
      await dir.replicaAbortFencePublish(workspace, opId, key).catch(() => {});
    }
    const errText = await upstream.text().catch(() => "");
    return new Response(errText, { status: upstream.status, headers: { "content-type": upstream.headers.get("content-type") ?? "text/plain", "cache-control": "no-store" } });
  }
  const newEtag = strongTag(upstream.headers.get("etag")?.trim());
  if (!newEtag) return reply({ error: "missing_etag" }, 502);

  try {
    await dir.replicaCommitFencePublish(workspace, opId, inflightId, key, source, body.byteLength, bodySha, old, nextPin, nextRoot.value, newEtag, nowMs);
  } catch (error) {
    return replicaError(error);
  }
  return new Response(null, {
    status: 200,
    headers: {
      etag: newEtag,
      "x-sf-fence-hash": bodySha,
      "cache-control": "no-store",
    },
  });
}

async function handleGcDelete(request: Request, dir: DurableObjectStub<Directory>, r2: ReplicaR2Config, tokenHash: string): Promise<Response> {
  const domain = request.headers.get("x-sf-domain")?.trim() ?? "";
  if (!domain) return reply({ error: "wrong_domain" }, 403);
  const source = request.headers.get("x-sf-source")?.trim() ?? "";
  const rawBase = request.headers.get("x-sf-base")?.trim() ?? "";
  const base = trimTrailingSlash(rawBase);
  const ifMatch = strongTag(request.headers.get("if-match")?.trim());
  const pin = parseFencePinHeader(request.headers.get("x-sf-pin"));
  const root = parseOptionalHash(request.headers.get("x-sf-root"));
  if (!isHex64(source) || !base || !isCleanRelKey(base) || !ifMatch || !pin || !root.ok) {
    return reply({ error: "stale_fence" }, 412);
  }

  const body = await readJsonBody(request, REPLICA_GC_JSON_MAX_BYTES);
  if (body instanceof Response) return body;
  if (body.domain !== undefined && body.domain !== domain) return reply({ error: "wrong_domain" }, 403);
  if (body.source !== undefined && body.source !== source) return reply({ error: "invalid_request" }, 400);
  if (body.base !== undefined && (typeof body.base !== "string" || trimTrailingSlash(body.base) !== base)) {
    return reply({ error: "invalid_request" }, 400);
  }
  if (body.etag !== undefined && body.etag !== ifMatch) return reply({ error: "stale_fence" }, 412);
  if (body.root !== undefined) {
    if (body.root === null) {
      if (root.value !== null) return reply({ error: "stale_fence" }, 412);
    } else if (typeof body.root !== "string" || body.root !== root.value) {
      return reply({ error: "stale_fence" }, 412);
    }
  }
  if (body.pin !== undefined) {
    if (!body.pin || typeof body.pin !== "object" || Array.isArray(body.pin)) {
      return reply({ error: "stale_fence" }, 412);
    }
    const bp = body.pin as Record<string, unknown>;
    const bodyLedger = bp.ledger === null ? null : bp.ledger;
    if (
      bp.owner !== pin.owner ||
      bp.epoch !== pin.epoch ||
      bp.revision !== pin.revision ||
      bp.hash !== pin.hash ||
      bodyLedger !== pin.ledger
    ) {
      return reply({ error: "stale_fence" }, 412);
    }
  }

  if (!Array.isArray(body.keys) || body.keys.length > MAX_REPLICA_GC_KEYS || !body.keys.every((k) => typeof k === "string")) {
    return reply({ error: "invalid_request" }, 400);
  }
  const uniqueKeys: string[] = [];
  const seenInput = new Set<string>();
  for (const key of body.keys as string[]) {
    if (!isImmutableStagingKey(base, key)) return reply({ error: "protected_key" }, 403);
    if (!seenInput.has(key)) {
      seenInput.add(key);
      uniqueKeys.push(key);
    }
  }

  const fenceKey = `${base}/fence.enc`;
  let nowMs = clock.now();
  let lock: Awaited<ReturnType<Directory["replicaBeginGcDelete"]>>;
  try {
    lock = await dir.replicaBeginGcDelete(tokenHash, domain, fenceKey, source, ifMatch, pin, root.value, nowMs);
  } catch (error) {
    return replicaError(error);
  }
  if (lock.needsReconcile) {
    const errRes = await reconcileFenceFromR2(r2, dir, lock.workspace, fenceKey, lock.expectedLockOpId, lock.expectedCurEtag, nowMs);
    if (errRes) return errRes;
    nowMs = clock.now();
    try {
      lock = await dir.replicaBeginGcDelete(tokenHash, domain, fenceKey, source, ifMatch, pin, root.value, nowMs, true);
    } catch (error) {
      return replicaError(error);
    }
    if (lock.needsReconcile) return reply({ error: "fence_busy" }, 503);
  }

  const { workspace, opId, snapshotGen, startedAtSec } = lock;
  const lockExpiresAtSec = startedAtSec + FENCE_GC_LOCK_SEC;
  const minNeededSec = Math.ceil(DELETE_BATCH_TIMEOUT_MS / 1000);
  const deleted: string[] = [];
  const errors: { key: string; code: string; message: string }[] = [];
  try {
    if (uniqueKeys.length > 0) {
      const client = r2Client(r2);
      for (let i = 0; i < uniqueKeys.length; i += S3_DELETE_BATCH_SIZE) {
        if (i === 0) {
          if (Math.floor(clock.now() / 1000) + minNeededSec >= lockExpiresAtSec) {
            for (const rem of uniqueKeys) {
              errors.push({ key: rem, code: "LockLost", message: "GC lock margin insufficient before first batch delete" });
            }
            break;
          }
        } else {
          const renewNowMs = clock.now();
          const renewed = await dir.replicaRenewGcLock(workspace, fenceKey, opId, renewNowMs);
          if (!renewed.ok || Math.floor(clock.now() / 1000) + minNeededSec >= Math.floor(renewNowMs / 1000) + FENCE_GC_LOCK_SEC) {
            for (const rem of uniqueKeys.slice(i)) {
              errors.push({ key: rem, code: "LockLost", message: "GC lock lost before batch delete" });
            }
            break;
          }
        }
        const batch = uniqueKeys.slice(i, i + S3_DELETE_BATCH_SIZE);
        const res = await deleteObjectsBatch(client, r2, workspace, batch);
        deleted.push(...res.deleted);
        errors.push(...res.errors);
      }
    }
  } finally {
    await dir.replicaFinishGcDelete(workspace, fenceKey, opId, deleted, snapshotGen, startedAtSec);
  }
  return reply({ deleted, errors });
}

/** Handles all `/v1/replica/*` broker endpoints with Bearer token + domain binding + tenant prefix isolation. */
export async function handleReplicaRequest(request: Request, env: Env, url: URL): Promise<Response> {
  const r2 = parseReplicaR2(env);
  if (!r2) return reply({ error: "replica_not_configured" }, 503);

  const token = bearerToken(request);
  if (!token || !REPLICA_TOKEN_RE.test(token)) return reply({ error: "unauthorized" }, 401);
  const tokenHash = await sha256Hex(token);
  const dir = env.DIRECTORY.getByName("primary");
  const path = url.pathname;
  const method = request.method;

  if (method === "POST" && path === "/v1/replica/presign-put") {
    return handlePresignPut(request, dir, r2, tokenHash);
  }
  if (method === "GET" && path === "/v1/replica/list") {
    return handleList(request, url, dir, r2, tokenHash);
  }
  if ((method === "GET" || method === "HEAD") && path === "/v1/replica/object") {
    return handleGetOrHeadObject(request, url, dir, r2, tokenHash);
  }
  if (method === "PUT" && (path === "/v1/replica/probe" || path === "/v1/replica/fence/tombstone" || path === "/v1/replica/fence/origin")) {
    return handleControlPut(request, url, path, dir, r2, tokenHash);
  }
  if (method === "POST" && path === "/v1/replica/fence/publish") {
    return handleFencePublish(request, dir, r2, tokenHash);
  }
  if (method === "POST" && path === "/v1/replica/gc/delete") {
    return handleGcDelete(request, dir, r2, tokenHash);
  }
  return reply({ error: "not_found" }, 404);
}

/**
 * Cron task: empties R2 prefixes for deleted workspaces before releasing their held `pending_bytes`.
 * Backs off 60s on failure so partial deletions are always retried safely.
 */
export async function reapReplicaCleanup(env: Env, limit = 10): Promise<void> {
  const r2 = parseReplicaR2(env);
  if (!r2) return;
  const dir = env.DIRECTORY.getByName("primary");
  const nowSec = Math.floor(clock.now() / 1000);
  const due = await dir.replicaCleanupDue(nowSec, limit);
  if (due.length === 0) return;

  const client = r2Client(r2);
  for (const workspace of due) {
    try {
      let continuation: string | null = null;
      let complete = false;
      let deletedAny = false;
      for (;;) {
        const target = new URL(`${r2.endpoint}/${r2.bucket}`);
        target.searchParams.set("list-type", "2");
        target.searchParams.set("prefix", `${workspace}/`);
        target.searchParams.set("max-keys", String(S3_DELETE_BATCH_SIZE));
        if (continuation) target.searchParams.set("continuation-token", continuation);
        const listRes = await client.fetch(target.href, { method: "GET" });
        if (!listRes.ok) {
          await listRes.body?.cancel().catch(() => {});
          throw new Error(`list failed with ${listRes.status}`);
        }
        const page = parseListPage(await listRes.text(), workspace);
        if (!page) throw new Error("invalid list XML");
        if (page.keys.length > 0) {
          const del = await deleteObjectsBatch(client, r2, workspace, page.keys);
          if (del.errors.length > 0) {
            throw new Error(`batch delete had ${del.errors.length} error(s)`);
          }
          deletedAny = true;
        }
        if (!page.isTruncated) {
          if (deletedAny) {
            const confirmUrl = new URL(`${r2.endpoint}/${r2.bucket}`);
            confirmUrl.searchParams.set("list-type", "2");
            confirmUrl.searchParams.set("prefix", `${workspace}/`);
            confirmUrl.searchParams.set("max-keys", "1");
            const confirmRes = await client.fetch(confirmUrl.href, { method: "GET" });
            if (!confirmRes.ok) {
              await confirmRes.body?.cancel().catch(() => {});
              throw new Error(`confirm list failed with ${confirmRes.status}`);
            }
            const confirmPage = parseListPage(await confirmRes.text(), workspace);
            if (!confirmPage || confirmPage.keys.length > 0 || confirmPage.isTruncated) {
              throw new Error("prefix not empty on confirmation list");
            }
          }
          complete = true;
          break;
        }
        if (!page.nextToken) throw new Error("truncated list missing NextContinuationToken");
        continuation = page.nextToken;
      }
      if (complete) {
        await dir.replicaCleanupDone(workspace);
      }
    } catch {
      await dir.replicaCleanupRetry(workspace, nowSec + CLEANUP_RETRY_BACKOFF_SEC).catch(() => {});
    }
  }
}

/**
 * Cron task: reconciles expired presigned objects (HEAD 200 commits actual size, 404 releases bytes),
 * stale in-flight control/fence writes (>180s), backs off failing items to avoid head-of-line blocking,
 * and prunes monthly PUT rows older than 3 months.
 */
export async function reconcileReplicaState(env: Env, limit = 20): Promise<void> {
  const r2 = parseReplicaR2(env);
  if (!r2) return;
  const dir = env.DIRECTORY.getByName("primary");
  const nowMs = clock.now();
  const nowSec = Math.floor(nowMs / 1000);
  const client = r2Client(r2);

  const expired = await dir.replicaExpiredPresignsDue(nowSec, limit);
  for (const row of expired) {
    try {
      const head = await client.fetch(r2ObjectUrl(r2, row.workspace, row.key), { method: "HEAD" });
      await head.body?.cancel().catch(() => {});
      if (head.status === 404) {
        await dir.replicaExpirePresign(row.workspace, row.key, row.generation, row.expires_at);
      } else if (head.ok) {
        const lenRaw = head.headers.get("content-length")?.trim() ?? "";
        const actualSize = /^\d+$/.test(lenRaw) ? Number(lenRaw) : row.size;
        const etag = strongTag(head.headers.get("etag")?.trim());
        await dir.replicaConfirmPresign(row.workspace, row.key, row.generation, row.expires_at, actualSize, etag, nowSec);
      } else {
        await dir.replicaRetryExpiredPresign(row.workspace, row.key, row.generation, row.expires_at, nowSec + RECONCILE_RETRY_BACKOFF_SEC);
      }
    } catch {
      await dir.replicaRetryExpiredPresign(row.workspace, row.key, row.generation, row.expires_at, nowSec + RECONCILE_RETRY_BACKOFF_SEC).catch(() => {});
    }
  }

  const inflights = await dir.replicaStaleInflightDue(nowSec - INFLIGHT_STALE_SEC, nowSec, limit);
  for (const row of inflights) {
    try {
      if (row.lock_kind === "publish" && row.lock_key) {
        const errRes = await reconcileFenceFromR2(r2, dir, row.workspace, row.lock_key, row.lock_op_id, row.lock_cur_etag, nowMs);
        if (errRes) {
          await dir.replicaRetryStaleInflight(row.id, nowSec + RECONCILE_RETRY_BACKOFF_SEC).catch(() => {});
        }
        continue;
      }
      const head = await client.fetch(r2ObjectUrl(r2, row.workspace, row.key), { method: "HEAD" });
      await head.body?.cancel().catch(() => {});
      if (head.status === 404) {
        await dir.replicaAbortObjectPut(row.workspace, row.id);
      } else if (head.ok) {
        const lenRaw = head.headers.get("content-length")?.trim() ?? "";
        const etag = strongTag(head.headers.get("etag")?.trim());
        if (/^\d+$/.test(lenRaw) && etag) {
          const actualSize = Number(lenRaw);
          const restoredSha = row.target_size === actualSize ? row.target_sha256 : null;
          await dir.replicaCommitObjectPut(row.workspace, row.id, row.key, restoredSha, actualSize, etag, nowMs, true);
        } else {
          await dir.replicaRetryStaleInflight(row.id, nowSec + RECONCILE_RETRY_BACKOFF_SEC);
        }
      } else {
        await dir.replicaRetryStaleInflight(row.id, nowSec + RECONCILE_RETRY_BACKOFF_SEC);
      }
    } catch {
      await dir.replicaRetryStaleInflight(row.id, nowSec + RECONCILE_RETRY_BACKOFF_SEC).catch(() => {});
    }
  }

  await dir.replicaPruneMonthlyUsage(utcMonthAgo(nowMs, 3));
}
