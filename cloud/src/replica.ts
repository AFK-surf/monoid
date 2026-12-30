// Cloud Replica Broker HTTP layer (`/v1/replica/*`): tenant-isolated proxy and SigV4 presigner
// for encrypted SFB1 station backups stored in Cloudflare R2.
// Zero-plaintext: the cloud never receives decryption keys or plaintext content.
import { AwsClient } from "aws4fetch";
import { bearerToken, clock, reply } from "./auth";
import type { Directory } from "./directory";
import {
  encodeS3Path,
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
  REPLICA_TOKEN_PREFIX,
  sha256Hex,
  strongTag,
  trimTrailingSlash,
  type FencePin,
  type ReplicaR2Config,
} from "./directory/replica";
import { DirectoryError } from "./directory/types";
import type { Env } from "./env";

export { parseReplicaR2 };

const REPLICA_JSON_MAX_BYTES = 16 * 1024;
const REPLICA_GC_JSON_MAX_BYTES = 256 * 1024;
const REPLICA_TOKEN_RE = new RegExp(`^${REPLICA_TOKEN_PREFIX}[0-9a-f]{64}$`);

const REPLICA_STATUS: Record<string, number> = {
  unauthorized: 401,
  wrong_domain: 403,
  storage_not_available: 403,
  protected_key: 403,
  replica_not_configured: 503,
  replica_put_limit: 429,
  replica_storage_limit: 429,
  fence_conflict: 412,
  stale_fence: 412,
  invalid_key: 400,
  invalid_request: 400,
  workspace_not_found: 404,
};

function replicaError(error: unknown): Response {
  if (error instanceof DirectoryError) {
    return reply({ error: error.code }, REPLICA_STATUS[error.code] ?? 500);
  }
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && Object.hasOwn(REPLICA_STATUS, code)) {
      return reply({ error: code }, REPLICA_STATUS[code]!);
    }
    if (Object.hasOwn(REPLICA_STATUS, error.message)) {
      return reply({ error: error.message }, REPLICA_STATUS[error.message]!);
    }
    const match = /^DirectoryError: ([a-z_]+)$/.exec(error.message);
    if (match && match[1] && Object.hasOwn(REPLICA_STATUS, match[1])) {
      return reply({ error: match[1] }, REPLICA_STATUS[match[1]]!);
    }
  }
  throw error;
}

function r2Client(cfg: ReplicaR2Config): AwsClient {
  return new AwsClient({
    accessKeyId: cfg.access_key_id,
    secretAccessKey: cfg.secret_access_key,
    service: "s3",
    region: cfg.region,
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

/** Strips the tenant `${workspace}/` prefix from ListObjectsV2 XML and fails closed on any foreign key. */
function rewriteListXml(xml: string, workspace: string): string | null {
  if (!/<IsTruncated>(?:true|false)<\/IsTruncated>/i.test(xml)) return null;
  const tenantPrefix = `${workspace}/`;
  let leaked = false;

  const stripTenant = (raw: string, allowExactWorkspace: boolean): string | null => {
    const decoded = unescapeXml(raw);
    if (decoded.startsWith(tenantPrefix)) return escapeXml(decoded.slice(tenantPrefix.length));
    if (allowExactWorkspace && decoded === workspace) return "";
    return null;
  };

  let out = xml.replace(/<Name>([\s\S]*?)<\/Name>/g, () => `<Name>${escapeXml(workspace)}</Name>`);

  out = out.replace(/<Key>([\s\S]*?)<\/Key>/g, (_m, inner: string) => {
    const stripped = stripTenant(inner, false);
    if (stripped === null) {
      leaked = true;
      return "";
    }
    return `<Key>${stripped}</Key>`;
  });

  out = out.replace(/<StartAfter>([\s\S]*?)<\/StartAfter>/g, (_m, inner: string) => {
    if (inner === "") return "<StartAfter></StartAfter>";
    const stripped = stripTenant(inner, true);
    if (stripped === null) {
      leaked = true;
      return "";
    }
    return `<StartAfter>${stripped}</StartAfter>`;
  });

  out = out.replace(/<Prefix>([\s\S]*?)<\/Prefix>/g, (_m, inner: string) => {
    const stripped = stripTenant(inner, true);
    if (stripped === null) {
      leaked = true;
      return "";
    }
    return `<Prefix>${stripped}</Prefix>`;
  });

  return leaked ? null : out;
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

  const nowMs = clock.now();
  let workspace: string;
  try {
    ({ workspace } = await dir.replicaReservePut(tokenHash, domain, key, sha256, contentLength, nowMs));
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
  try {
    ({ workspace } = await dir.replicaBeginObjectPut(tokenHash, domain, key, expectedSha, body.byteLength, nowMs));
  } catch (error) {
    return replicaError(error);
  }

  const upstream = await r2Client(r2).fetch(r2ObjectUrl(r2, workspace, key), {
    method: "PUT",
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(body.byteLength),
      [condHeader[0]]: condHeader[1],
    },
    body,
  });

  if (!upstream.ok) {
    const errText = await upstream.text().catch(() => "");
    return new Response(errText, { status: upstream.status, headers: { "content-type": upstream.headers.get("content-type") ?? "text/plain", "cache-control": "no-store" } });
  }
  const etag = strongTag(upstream.headers.get("etag")?.trim());
  if (!etag) return reply({ error: "missing_etag" }, 502);
  await dir.replicaCommitObjectPut(workspace, key, expectedSha, body.byteLength, etag, nowMs);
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

  const nowMs = clock.now();
  let workspace: string;
  let old: Awaited<ReturnType<Directory["replicaPrepareFencePublish"]>>["old"];
  try {
    ({ workspace, old } = await dir.replicaPrepareFencePublish(
      tokenHash,
      domain,
      key,
      source,
      body.byteLength,
      bodySha,
      ifNoneMatch,
      ifMatch,
      expectedPin,
      expectedRoot,
      nowMs,
    ));
  } catch (error) {
    return replicaError(error);
  }

  const upstream = await r2Client(r2).fetch(r2ObjectUrl(r2, workspace, key), {
    method: "PUT",
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(body.byteLength),
      ...(ifNoneMatch ? { "if-none-match": ifNoneMatch } : { "if-match": ifMatch! }),
    },
    body,
  });

  if (!upstream.ok) {
    const errText = await upstream.text().catch(() => "");
    return new Response(errText, { status: upstream.status, headers: { "content-type": upstream.headers.get("content-type") ?? "text/plain", "cache-control": "no-store" } });
  }
  const newEtag = strongTag(upstream.headers.get("etag")?.trim());
  if (!newEtag) return reply({ error: "missing_etag" }, 502);

  try {
    await dir.replicaCommitFencePublish(workspace, key, source, body.byteLength, bodySha, old, nextPin, nextRoot.value, newEtag, nowMs);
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
  if (!Array.isArray(body.keys) || body.keys.length > MAX_REPLICA_GC_KEYS || !body.keys.every((k) => typeof k === "string")) {
    return reply({ error: "invalid_request" }, 400);
  }
  const keys = body.keys as string[];
  for (const key of keys) {
    if (!isImmutableStagingKey(base, key)) return reply({ error: "protected_key" }, 403);
  }

  let workspace: string;
  try {
    ({ workspace } = await dir.replicaVerifyFenceForGc(tokenHash, domain, `${base}/fence.enc`, source, ifMatch, pin, root.value));
  } catch (error) {
    return replicaError(error);
  }

  if (keys.length === 0) return reply({ deleted: [], errors: [] });

  const client = r2Client(r2);
  const deleted: string[] = [];
  const errors: { key: string; code: string; message: string }[] = [];
  for (const key of keys) {
    try {
      const upstream = await client.fetch(r2ObjectUrl(r2, workspace, key), { method: "DELETE" });
      await upstream.body?.cancel().catch(() => {});
      if (upstream.ok || upstream.status === 404) {
        deleted.push(key);
      } else {
        errors.push({ key, code: `Http${upstream.status}`, message: `R2 delete returned ${upstream.status}` });
      }
    } catch (error) {
      errors.push({ key, code: "UpstreamError", message: error instanceof Error ? error.message : String(error) });
    }
  }

  if (deleted.length > 0) await dir.replicaDeleteObjects(workspace, deleted);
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
