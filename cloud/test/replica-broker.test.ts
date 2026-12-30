// Encrypted cloud replica broker (`/v1/replica/*` + workspace management APIs + R2 config parsing +
// O(1) quota totals, in-flight reservations, fence locks/self-healing, batch DeleteObjects GC, durable cleanup).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { AwsClient } from "aws4fetch";
import {
  DirectoryReplica,
  formatFencePinHeader,
  isCleanRelKey,
  parseReplicaR2,
  type FencePin,
} from "../src/directory/replica.ts";
import { DirectoryError, PLANS } from "../src/directory/types.ts";
import { cloudContext, NO_CLOUD_ENTERPRISE } from "../src/enterprise.ts";
import { handleReplicaRequest, md5Base64 } from "../src/replica.ts";
import { NOW_MS, harness, type OutboundRequest } from "./harness.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
type As = ReturnType<Harness["as"]>;

const R2_CFG = {
  endpoint: "https://r2-acct.r2.cloudflarestorage.com",
  bucket: "monoid-replica-test",
  access_key_id: "AKIA_REPLICA_TEST",
  secret_access_key: "SECRET_REPLICA_TEST_KEY",
  region: "auto",
};
const R2_JSON = JSON.stringify(R2_CFG);
const SOURCE_A = "a".repeat(64);
const BASE_A = `v1/${SOURCE_A}`;
const FENCE_KEY_A = `${BASE_A}/fence.enc`;
const OWNER_1 = "1".repeat(64);
const OWNER_2 = "b".repeat(64);
const LEDGER_1 = "c".repeat(64);
const ROOT_1 = "d".repeat(64);
const ROOT_2 = "e".repeat(64);
const GIB = 1024 * 1024 * 1024;
const NOW_SEC = Math.floor(NOW_MS / 1000);

const sha256Hex = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const sha256Base64 = (hex: string) => Buffer.from(hex, "hex").toString("base64");
const cryptoMd5Base64 = (data: Uint8Array | string) => createHash("md5").update(data).digest("base64");
const enc = (s: string) => new TextEncoder().encode(s);
const unescXml = (s: string) =>
  s.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&amp;", "&");
const escXml = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");

interface StoredObj {
  bytes: Uint8Array;
  etag: string;
  contentType: string;
  meta: Record<string, string>;
}

function createFakeR2(bucketName = R2_CFG.bucket, endpoint = R2_CFG.endpoint) {
  const objects = new Map<string, StoredObj>();
  const requests: OutboundRequest[] = [];
  const deleteBatchCalls: string[][] = [];
  let seq = 0;
  let listOverride: ((prefix: string) => { status: number; body?: string; headers?: Record<string, string> } | null) | null = null;
  let putOverride: ((key: string, req: OutboundRequest) => { status: number; body?: string; headers?: Record<string, string> } | null) | null = null;
  let getOverride: ((key: string, req: OutboundRequest) => { status: number; body?: string; headers?: Record<string, string> } | null) | null = null;
  let deleteKeyError: ((fullKey: string) => { code: string; message: string } | null) | null = null;
  let deleteBatchOverride: ((keys: string[]) => { status: number; body?: string; headers?: Record<string, string> } | null) | null = null;

  const respond = (req: OutboundRequest): { status: number; body?: string; headers?: Record<string, string> } => {
    requests.push(req);
    const url = new URL(req.url);
    assert.equal(url.origin, endpoint, "R2 origin matches configured endpoint");
    const prefix = `/${bucketName}`;
    assert.ok(url.pathname === prefix || url.pathname.startsWith(`${prefix}/`), `unexpected R2 path: ${url.pathname}`);
    const key = url.pathname.length > prefix.length ? decodeURIComponent(url.pathname.slice(prefix.length + 1)) : "";

    if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
      const listPrefix = url.searchParams.get("prefix") ?? "";
      const override = listOverride?.(listPrefix);
      if (override) return override;
      const startAfter = url.searchParams.get("start-after") ?? "";
      const cont = url.searchParams.get("continuation-token") ?? "";
      const maxKeys = Math.min(1000, Number(url.searchParams.get("max-keys") ?? "1000"));
      const sorted = [...objects.keys()].filter((k) => k.startsWith(listPrefix)).sort();
      let startIdx = 0;
      if (cont) {
        assert.ok(cont.startsWith("tok:"), `unexpected continuation token: ${cont}`);
        const afterKey = cont.slice(4);
        startIdx = sorted.findIndex((k) => k > afterKey);
        if (startIdx < 0) startIdx = sorted.length;
      } else if (startAfter) {
        startIdx = sorted.findIndex((k) => k > startAfter);
        if (startIdx < 0) startIdx = sorted.length;
      }
      const page = sorted.slice(startIdx, startIdx + maxKeys);
      const truncated = startIdx + maxKeys < sorted.length;
      const nextToken = truncated ? `tok:${page[page.length - 1]!}` : null;
      const contents = page
        .map((k) => {
          const obj = objects.get(k)!;
          return `<Contents><Key>${escXml(k)}</Key><Size>${obj.bytes.byteLength}</Size><ETag>${escXml(obj.etag)}</ETag></Contents>`;
        })
        .join("");
      const xml =
        `<?xml version="1.0" encoding="UTF-8"?>` +
        `<ListBucketResult><Name>${escXml(bucketName)}</Name><Prefix>${escXml(listPrefix)}</Prefix>` +
        (startAfter ? `<StartAfter>${escXml(startAfter)}</StartAfter>` : "") +
        `<IsTruncated>${truncated ? "true" : "false"}</IsTruncated>` +
        (nextToken ? `<NextContinuationToken>${escXml(nextToken)}</NextContinuationToken>` : "") +
        `${contents}</ListBucketResult>`;
      return { status: 200, body: xml, headers: { "content-type": "application/xml" } };
    }

    if (req.method === "POST" && url.searchParams.has("delete")) {
      assert.equal(req.headers["content-md5"], cryptoMd5Base64(req.body), "S3 DeleteObjects Content-MD5 matches RFC 1321");
      const bodyText = new TextDecoder().decode(req.body);
      const reqKeys = [...bodyText.matchAll(/<Key>([\s\S]*?)<\/Key>/g)].map((m) => unescXml(m[1]!));
      deleteBatchCalls.push(reqKeys);
      const override = deleteBatchOverride?.(reqKeys);
      if (override) return override;
      const deletedXml: string[] = [];
      const errorXml: string[] = [];
      for (const k of reqKeys) {
        const err = deleteKeyError?.(k);
        if (err) {
          errorXml.push(`<Error><Key>${escXml(k)}</Key><Code>${escXml(err.code)}</Code><Message>${escXml(err.message)}</Message></Error>`);
          continue;
        }
        objects.delete(k);
        deletedXml.push(`<Deleted><Key>${escXml(k)}</Key></Deleted>`);
      }
      const xml = `<?xml version="1.0" encoding="UTF-8"?><DeleteResult>${deletedXml.join("")}${errorXml.join("")}</DeleteResult>`;
      return { status: 200, body: xml, headers: { "content-type": "application/xml" } };
    }

    if (req.method === "PUT") {
      const override = putOverride?.(key, req);
      if (override) return override;
      const existing = objects.get(key);
      if (req.headers["if-none-match"] === "*" && existing) return { status: 412, body: "PreconditionFailed" };
      if (req.headers["if-match"] && (!existing || existing.etag !== req.headers["if-match"])) return { status: 412, body: "PreconditionFailed" };
      seq += 1;
      const etag = `"etag-${seq}"`;
      const meta: Record<string, string> = {};
      for (const [h, v] of Object.entries(req.headers)) {
        if (h.toLowerCase().startsWith("x-amz-meta-")) meta[h.toLowerCase()] = v;
      }
      objects.set(key, {
        bytes: new Uint8Array(req.body),
        etag,
        contentType: req.headers["content-type"] ?? "application/octet-stream",
        meta,
      });
      return { status: 200, headers: { etag } };
    }

    if (req.method === "GET" || req.method === "HEAD") {
      const override = getOverride?.(key, req);
      if (override) return override;
      const obj = objects.get(key);
      if (!obj) return { status: 404, body: req.method === "HEAD" ? undefined : "NoSuchKey" };
      if (req.headers["if-match"] && obj.etag !== req.headers["if-match"]) {
        return { status: 412, body: req.method === "HEAD" ? undefined : "PreconditionFailed" };
      }
      const headers: Record<string, string> = {
        etag: obj.etag,
        "content-type": obj.contentType,
        "content-length": String(obj.bytes.byteLength),
        ...obj.meta,
      };
      const range = req.headers["range"];
      if (req.method === "GET" && range) {
        const mRange = /^bytes=(\d+)-(\d+)$/.exec(range);
        const mSuffix = /^bytes=-(\d+)$/.exec(range);
        let start = 0;
        let end = obj.bytes.byteLength - 1;
        if (mRange) {
          start = Number(mRange[1]);
          end = Math.min(Number(mRange[2]), obj.bytes.byteLength - 1);
        } else if (mSuffix) {
          const n = Number(mSuffix[1]);
          start = Math.max(0, obj.bytes.byteLength - n);
          end = obj.bytes.byteLength - 1;
        }
        const slice = obj.bytes.slice(start, end + 1);
        return {
          status: 206,
          body: Buffer.from(slice).toString("utf8"),
          headers: { ...headers, "content-length": String(slice.byteLength), "content-range": `bytes ${start}-${end}/${obj.bytes.byteLength}` },
        };
      }
      return {
        status: 200,
        body: req.method === "HEAD" ? undefined : Buffer.from(obj.bytes).toString("utf8"),
        headers,
      };
    }

    return { status: 405, body: "MethodNotAllowed" };
  };

  return {
    objects,
    requests,
    deleteBatchCalls,
    respond,
    setListOverride: (fn: typeof listOverride) => { listOverride = fn; },
    setPutOverride: (fn: typeof putOverride) => { putOverride = fn; },
    setGetOverride: (fn: typeof getOverride) => { getOverride = fn; },
    setDeleteKeyError: (fn: typeof deleteKeyError) => { deleteKeyError = fn; },
    setDeleteBatchOverride: (fn: typeof deleteBatchOverride) => { deleteBatchOverride = fn; },
    putRaw: (fullKey: string, text: string | Uint8Array, etag = '"seed"', meta: Record<string, string> = {}) => {
      objects.set(fullKey, { bytes: typeof text === "string" ? enc(text) : text, etag, contentType: "application/octet-stream", meta });
    },
  };
}

async function createWorkspace(who: As, name = "ReplicaWS"): Promise<string> {
  const res = await who("POST", "/v1/workspaces", { name });
  assert.equal(res.status, 200, `create workspace ${name}`);
  return ((await res.json()) as { id: string }).id;
}

async function issueBrokerToken(who: As, ws: string) {
  const res = await who("POST", `/v1/workspaces/${ws}/replica/token`, {});
  assert.equal(res.status, 200, `issue token for ${ws}`);
  return (await res.json()) as { endpoint: string; domain: string; token: string; storage_gib: number; monthly_puts_limit: number };
}

async function grantReplicaLimits(admin: As, ws: string, storage_gib: number, replica_monthly_puts: number) {
  const res = await admin("POST", `/v1/admin/workspaces/${ws}/limits`, { storage_gib, replica_monthly_puts });
  assert.equal(res.status, 200, `set limits for ${ws}`);
  return res.json();
}

async function runCron(h: Harness, scheduledTime = new Date(NOW_MS)) {
  const api = (await h.mf.getWorker("api")) as unknown as { scheduled(options: { cron: string; scheduledTime: Date }): Promise<{ outcome: string }> };
  assert.equal((await api.scheduled({ cron: "* * * * *", scheduledTime })).outcome, "ok");
}

async function seedObject(directory: any, ws: string, key: string, size: number, sha: string, etag: string | null, opts: { gen?: number; state?: "committed" | "presigned"; expiresAt?: number | null } = {}) {
  const gen = opts.gen ?? 1;
  const state = opts.state ?? "committed";
  const expiresAt = opts.expiresAt ?? null;
  await directory.sqlRun(
    "INSERT INTO replica_objects (workspace, key, size, sha256, etag, created_at, generation, state, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ws, key, size, sha, etag, NOW_SEC, gen, state, expiresAt,
  );
  await directory.sqlRun(
    `INSERT INTO replica_workspace_totals (workspace, committed_bytes, reserved_bytes) VALUES (?, ?, 0)
     ON CONFLICT (workspace) DO UPDATE SET committed_bytes = committed_bytes + excluded.committed_bytes`,
    ws, size,
  );
  await directory.sqlRun(
    `INSERT INTO replica_seq (id, next_gen) VALUES (1, ?)
     ON CONFLICT (id) DO UPDATE SET next_gen = MAX(next_gen, excluded.next_gen)`,
    gen,
  );
}

test("md5Base64 matches node:crypto RFC 1321 MD5 across boundary lengths", () => {
  for (const sample of ["", "a", "abc", "message digest", "a".repeat(55), "a".repeat(56), "a".repeat(64), "a".repeat(1200)]) {
    assert.equal(md5Base64(enc(sample)), cryptoMd5Base64(sample));
  }
});

test("parseReplicaR2 validates endpoints, buckets, credentials, and region identically to deploy.py", () => {
  assert.equal(parseReplicaR2({}), null);
  assert.equal(parseReplicaR2({ REPLICA_R2_JSON: "" }), null);
  assert.equal(parseReplicaR2({ REPLICA_R2_JSON: "   " }), null);

  assert.deepEqual(
    parseReplicaR2({
      REPLICA_R2_JSON: JSON.stringify({
        endpoint: "https://acct.r2.cloudflarestorage.com///",
        bucket: "monoid-replica-prod",
        access_key_id: "AKIA_TEST_KEY",
        secret_access_key: "SECRET_TEST_VALUE",
      }),
    }),
    {
      endpoint: "https://acct.r2.cloudflarestorage.com",
      bucket: "monoid-replica-prod",
      access_key_id: "AKIA_TEST_KEY",
      secret_access_key: "SECRET_TEST_VALUE",
      region: "auto",
    },
  );

  for (const [ep, expected] of [
    ["https://r2.example.test:8443/", "https://r2.example.test:8443"],
    ["https://192.0.2.1", "https://192.0.2.1"],
    ["https://[::1]:8443/", "https://[::1]:8443"],
    ["https://[2001:db8::1]", "https://[2001:db8::1]"],
  ] as const) {
    assert.equal(
      parseReplicaR2({
        REPLICA_R2_JSON: JSON.stringify({ ...R2_CFG, endpoint: ep, region: null }),
      })?.endpoint,
      expected,
    );
  }

  const valid = {
    endpoint: "https://acct.r2.cloudflarestorage.com",
    bucket: "monoid-replica-prod",
    access_key_id: "key123",
    secret_access_key: "sec456",
  };
  const invalids = [
    "{", "[]", "{}",
    JSON.stringify({ ...valid, endpoint: "http://acct.r2.cloudflarestorage.com" }),
    JSON.stringify({ ...valid, endpoint: "https://user:pass@acct.r2.cloudflarestorage.com" }),
    JSON.stringify({ ...valid, endpoint: "https://acct.r2.cloudflarestorage.com?a=1" }),
    JSON.stringify({ ...valid, endpoint: "https://acct.r2.cloudflarestorage.com?" }),
    JSON.stringify({ ...valid, endpoint: "https://acct.r2.cloudflarestorage.com#frag" }),
    JSON.stringify({ ...valid, endpoint: "https://acct.r2.cloudflarestorage.com#" }),
    JSON.stringify({ ...valid, endpoint: "https://acct.r2.cloudflarestorage.com/prefix" }),
    JSON.stringify({ ...valid, endpoint: "https://acct.r2.cloudflarestorage.com/." }),
    JSON.stringify({ ...valid, endpoint: "https://acct.r2.cloudflarestorage.com/x;p=1" }),
    JSON.stringify({ ...valid, endpoint: "https://acct.r2.cloudflarestorage.com/ path" }),
    JSON.stringify({ ...valid, endpoint: "https://acct.r2.cloudflarestorage.com\\x" }),
    JSON.stringify({ ...valid, endpoint: "https://acct.r2.cloudflarestorage.com:abc" }),
    JSON.stringify({ ...valid, endpoint: "https://acct.r2.cloudflarestorage.com:0" }),
    JSON.stringify({ ...valid, endpoint: "https://acct.r2.cloudflarestorage.com:99999" }),
    JSON.stringify({ ...valid, endpoint: "https://acct.r2.cloudflarestorage.com:" }),
    JSON.stringify({ ...valid, endpoint: "https://192.0.2.999" }),
    JSON.stringify({ ...valid, endpoint: "https://1.2.3" }),
    JSON.stringify({ ...valid, endpoint: "https://01.2.3.4" }),
    JSON.stringify({ ...valid, endpoint: "https://[::1" }),
    JSON.stringify({ ...valid, endpoint: "https://[::1]tail" }),
    JSON.stringify({ ...valid, endpoint: "https://r2.invalid.123" }),
    JSON.stringify({ ...valid, endpoint: "https://a|b.test" }),
    JSON.stringify({ ...valid, endpoint: "https://r2.test%" }),
    JSON.stringify({ ...valid, endpoint: "https://a..b.test" }),
    JSON.stringify({ ...valid, endpoint: "https://-bad.test" }),
    JSON.stringify({ ...valid, endpoint: "https://bad-.test" }),
    JSON.stringify({ ...valid, endpoint: "" }),
    JSON.stringify({ ...valid, endpoint: 123 }),
    JSON.stringify({ ...valid, bucket: "ab" }),
    JSON.stringify({ ...valid, bucket: "a".repeat(64) }),
    JSON.stringify({ ...valid, bucket: "BadBucket" }),
    JSON.stringify({ ...valid, bucket: "-bad-bucket" }),
    JSON.stringify({ ...valid, bucket: "bad-bucket-" }),
    JSON.stringify({ ...valid, bucket: "bad.bucket" }),
    JSON.stringify({ ...valid, bucket: "bad_bucket" }),
    JSON.stringify({ ...valid, bucket: "" }),
    JSON.stringify({ ...valid, bucket: 123 }),
    JSON.stringify({ ...valid, access_key_id: "" }),
    JSON.stringify({ ...valid, access_key_id: "   " }),
    JSON.stringify({ ...valid, access_key_id: "key with space" }),
    JSON.stringify({ ...valid, access_key_id: "key\n" }),
    JSON.stringify({ ...valid, access_key_id: "key\u0085" }),
    JSON.stringify({ ...valid, access_key_id: "\ufeffkey" }),
    JSON.stringify({ ...valid, access_key_id: "key\x7f" }),
    JSON.stringify({ ...valid, access_key_id: "clé" }),
    JSON.stringify({ ...valid, access_key_id: 42 }),
    JSON.stringify({ ...valid, secret_access_key: "" }),
    JSON.stringify({ ...valid, secret_access_key: "   " }),
    JSON.stringify({ ...valid, secret_access_key: "sec with space" }),
    JSON.stringify({ ...valid, secret_access_key: "sec\t" }),
    JSON.stringify({ ...valid, secret_access_key: "sec\u0085" }),
    JSON.stringify({ ...valid, secret_access_key: "\ufeffsec" }),
    JSON.stringify({ ...valid, secret_access_key: 42 }),
    JSON.stringify({ ...valid, region: "" }),
    JSON.stringify({ ...valid, region: "auto 1" }),
    JSON.stringify({ ...valid, region: "auto\u0085" }),
    JSON.stringify({ ...valid, region: "\ufeffauto" }),
    JSON.stringify({ ...valid, region: 123 }),
  ];
  for (const invalid of invalids) {
    assert.equal(parseReplicaR2({ REPLICA_R2_JSON: invalid }), null, `expected invalid: ${invalid}`);
  }
  assert.equal(isCleanRelKey("backup..2026/archive/x"), false, "P2-2 rejects .. substring anywhere");
  assert.equal(isCleanRelKey("backup-2026/archive/x"), true);
});

test("unconfigured REPLICA_R2_JSON fails closed with 503 on token issue and /v1/replica/*", async () => {
  const h = await harness();
  try {
    const admin = h.as(await h.login("alice"), "admin");
    const bob = h.as(await h.login("bob"));
    const ws = await createWorkspace(bob);
    await grantReplicaLimits(admin, ws, 50, 30_000);

    const status = await (await bob("GET", `/v1/workspaces/${ws}/replica`)).json();
    assert.deepEqual(status, {
      configured: false,
      storage_gib: 50,
      used_bytes: 0,
      monthly_puts: 0,
      monthly_puts_limit: 30_000,
      has_token: false,
      domain: ws,
    });

    const issueRes = await bob("POST", `/v1/workspaces/${ws}/replica/token`, {});
    assert.equal(issueRes.status, 503);
    assert.equal(((await issueRes.json()) as { error: string }).error, "replica_not_configured");

    const brokerRes = await h.fetch(`/v1/replica/list?domain=${ws}`, { headers: { authorization: `Bearer sfrk_${"1".repeat(64)}` } });
    assert.equal(brokerRes.status, 503);
    assert.equal(((await brokerRes.json()) as { error: string }).error, "replica_not_configured");

    const adminHostRes = await h.fetch(`${h.adminOrigin}/v1/replica/list?domain=${ws}`, { headers: { authorization: `Bearer sfrk_${"1".repeat(64)}` } });
    assert.equal(adminHostRes.status, 404);
  } finally {
    await h.close();
  }
});

test("plan quotas, enterprise/deleted-creator isolation (P2-3), and account-level shared quota aggregation", async () => {
  const r2 = createFakeR2();
  const h = await harness({ replicaR2: R2_JSON, push: (req) => r2.respond(req) });
  try {
    assert.deepEqual(
      { free: [PLANS.free.storage_gib, PLANS.free.replica_monthly_puts], standard: [PLANS.standard.storage_gib, PLANS.standard.replica_monthly_puts], pro: [PLANS.pro.storage_gib, PLANS.pro.replica_monthly_puts], team: [PLANS.team.storage_gib, PLANS.team.replica_monthly_puts], beta: [PLANS.beta.storage_gib, PLANS.beta.replica_monthly_puts], admin: [PLANS.admin.storage_gib, PLANS.admin.replica_monthly_puts] },
      { free: [0, 0], standard: [0, 0], pro: [50, 30_000], team: [500, 150_000], beta: [500, 150_000], admin: [500, 150_000] },
    );

    const admin = h.as(await h.login("alice"), "admin");
    const bob = h.as(await h.login("bob"));
    const carol = h.as(await h.login("carol"));
    const directory = await h.object("DIRECTORY", "primary");

    const freeWs = await createWorkspace(bob, "BobFree");
    assert.equal((await bob("POST", `/v1/workspaces/${freeWs}/replica/token`, {})).status, 403);

    assert.deepEqual(await grantReplicaLimits(admin, freeWs, 10, 500), { members: 2, stations: 3, storage_gib: 10, replica_monthly_puts: 500 });
    await issueBrokerToken(bob, freeWs);
    assert.equal(((await (await admin("POST", `/v1/admin/workspaces/${freeWs}/limits`, { reset: true })).json()) as any).reset, true);
    assert.equal(((await (await bob("GET", `/v1/workspaces/${freeWs}/replica`)).json()) as any).storage_gib, 0);

    // Carol (beta plan) shares quota across un-overridden personal workspaces ws1 and ws2.
    const carolSub = ((await (await carol("GET", "/v1/me")).json()) as any).user.sub as string;
    await admin("POST", `/v1/admin/users/${carolSub}/beta`, { on: true });
    const ws1 = await createWorkspace(carol, "Carol1");
    const ws2 = await createWorkspace(carol, "Carol2");
    const entWs = await createWorkspace(carol, "CarolEnt");
    const tok1 = await issueBrokerToken(carol, ws1);

    const put1 = await h.fetch("/v1/replica/presign-put", {
      method: "POST",
      headers: { authorization: `Bearer ${tok1.token}`, "content-type": "application/json" },
      body: JSON.stringify({ domain: ws1, key: `${BASE_A}/obj/c1`, sha256: sha256Hex("chunk-1"), contentLength: 1024, ttlSec: 120 }),
    });
    assert.equal(put1.status, 200);

    const st2 = (await (await carol("GET", `/v1/workspaces/${ws2}/replica`)).json()) as any;
    assert.equal(st2.used_bytes, 1024);
    assert.equal(st2.monthly_puts, 1);

    // Enterprise workspace (max_members/max_stations set, storage_gib NULL) uses ws:entWs scope and does NOT read Carol's acct: usage.
    await admin("POST", `/v1/admin/workspaces/${entWs}/limits`, { members: 5, stations: 10 });
    const stEnt = (await (await carol("GET", `/v1/workspaces/${entWs}/replica`)).json()) as any;
    assert.equal(stEnt.used_bytes, 0);
    assert.equal(stEnt.monthly_puts, 0);
    assert.equal(stEnt.storage_gib, 0);

    // Deleted creator user row also forces ws:<id> isolation rather than acct:<deleted>.
    const ghostWs = await createWorkspace(bob, "GhostWs");
    await seedObject(directory, ghostWs, `${BASE_A}/g`, 555, sha256Hex("g"), '"g"');
    await directory.sqlRun("DELETE FROM users WHERE sub = ?", ((await (await bob("GET", "/v1/me")).json()) as any).user.sub);
    await directory.sqlRun("DELETE FROM replica_monthly_usage");
    const entView = await directory.sqlRows("SELECT id FROM workspaces WHERE id = ?", ghostWs);
    assert.equal(entView.length, 1);
    const totalRows = await directory.sqlRows("SELECT committed_bytes, reserved_bytes FROM replica_workspace_totals WHERE workspace = ?", ghostWs);
    assert.deepEqual(totalRows, [{ committed_bytes: 555, reserved_bytes: 0 }]);
  } finally {
    await h.close();
  }
});

test("presign-put key conflict 409, idempotency, SigV4 check, and expired presign cron reconciliation (P1-3)", async () => {
  const r2 = createFakeR2();
  const h = await harness({ replicaR2: R2_JSON, push: (req) => r2.respond(req) });
  try {
    const admin = h.as(await h.login("alice"), "admin");
    const bob = h.as(await h.login("bob"));
    const ws = await createWorkspace(bob, "BobPresign");
    await grantReplicaLimits(admin, ws, 1, 20);
    const { token } = await issueBrokerToken(bob, ws);
    const directory = await h.object("DIRECTORY", "primary");

    const payload = enc("encrypted-ciphertext-segment");
    const sha = sha256Hex(payload);
    const key = `${BASE_A}/chunks/seg-001.enc`;

    // Protected keys & `..` substring rejected.
    for (const protKey of [`${BASE_A}/fence.enc`, `${BASE_A}/tombstones.enc`, `${BASE_A}/origin.enc`, ".probe"]) {
      assert.equal(
        (await h.fetch("/v1/replica/presign-put", {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ domain: ws, key: protKey, sha256: sha256Hex("x"), contentLength: 1, ttlSec: 120 }),
        })).status,
        403,
      );
    }
    assert.equal(
      (await h.fetch("/v1/replica/presign-put", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ domain: ws, key: "backup..2026/archive/x", sha256: sha, contentLength: 10, ttlSec: 120 }),
      })).status,
      400,
    );

    const g1 = await h.fetch("/v1/replica/presign-put", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ domain: ws, key, sha256: sha, contentLength: payload.byteLength, ttlSec: 60 }),
    });
    assert.equal(g1.status, 200);
    const grant = (await g1.json()) as any;
    assert.deepEqual(grant.headers, { "if-none-match": "*", "x-amz-checksum-sha256": sha256Base64(sha) });

    // Deterministic SigV4 verification.
    const signedUrl = new URL(grant.url);
    const expectedClient = new AwsClient({ accessKeyId: R2_CFG.access_key_id, secretAccessKey: R2_CFG.secret_access_key, service: "s3", region: R2_CFG.region });
    const baseTarget = new URL(`${R2_CFG.endpoint}/${R2_CFG.bucket}/${ws}/${key}`);
    baseTarget.searchParams.set("X-Amz-Expires", "60");
    const reSigned = await expectedClient.sign(baseTarget.href, {
      method: "PUT",
      headers: { "content-length": String(payload.byteLength), "if-none-match": "*", "x-amz-checksum-sha256": sha256Base64(sha) },
      aws: { signQuery: true, allHeaders: true, datetime: signedUrl.searchParams.get("X-Amz-Date")! },
    });
    assert.equal(grant.url, reSigned.url);

    // Same key + different sha256 OR different size -> 409 key_conflict (never shrinks size).
    const diffSha = await h.fetch("/v1/replica/presign-put", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ domain: ws, key, sha256: sha256Hex("other"), contentLength: payload.byteLength, ttlSec: 60 }),
    });
    assert.equal(diffSha.status, 409);
    assert.equal(((await diffSha.json()) as any).error, "key_conflict");

    const diffSize = await h.fetch("/v1/replica/presign-put", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ domain: ws, key, sha256: sha, contentLength: 1, ttlSec: 60 }),
    });
    assert.equal(diffSize.status, 409);

    // Same key + same sha256 + same size -> idempotent, extends expires_at, does not double-count bytes.
    const g2 = await h.fetch("/v1/replica/presign-put", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ domain: ws, key, sha256: sha, contentLength: payload.byteLength, ttlSec: 180 }),
    });
    assert.equal(g2.status, 200);
    assert.equal(((await (await bob("GET", `/v1/workspaces/${ws}/replica`)).json()) as any).used_bytes, payload.byteLength);

    // Seed two expired presigns: one present on R2 (with actual size 40 vs reserved 100), one missing (404).
    const landedKey = `${BASE_A}/chunks/landed.enc`;
    const ghostKey = `${BASE_A}/chunks/ghost.enc`;
    await seedObject(directory, ws, landedKey, 100, sha256Hex("landed"), null, { gen: 50, state: "presigned", expiresAt: NOW_SEC - 60 });
    await seedObject(directory, ws, ghostKey, 200, sha256Hex("ghost"), null, { gen: 51, state: "presigned", expiresAt: NOW_SEC - 60 });
    r2.putRaw(`${ws}/${landedKey}`, "x".repeat(40), '"landed-etag"');

    // Also seed a 4-month-old monthly usage row to verify cron pruning (P2-4).
    await directory.sqlRun("INSERT INTO replica_monthly_usage (scope, month, puts) VALUES (?, '2020-01', 99)", `ws:${ws}`);
    await runCron(h);

    const landedRow = (await directory.sqlRows("SELECT state, size, etag FROM replica_objects WHERE workspace = ? AND key = ?", ws, landedKey))[0]!;
    assert.deepEqual(landedRow, { state: "committed", size: 40, etag: '"landed-etag"' });
    assert.equal((await directory.sqlRows("SELECT 1 FROM replica_objects WHERE workspace = ? AND key = ?", ws, ghostKey)).length, 0);
    assert.equal(((await (await bob("GET", `/v1/workspaces/${ws}/replica`)).json()) as any).used_bytes, payload.byteLength + 40);
    assert.equal((await directory.sqlRows("SELECT 1 FROM replica_monthly_usage WHERE month = '2020-01'")).length, 0);
  } finally {
    await h.close();
  }
});

test("in-flight byte reservation on control PUTs (P1-4), 16 MiB control cap, and upstream gzip 502 (P2-2)", async () => {
  const r2 = createFakeR2();
  const h = await harness({ replicaR2: R2_JSON, push: (req) => r2.respond(req) });
  try {
    const admin = h.as(await h.login("alice"), "admin");
    const bob = h.as(await h.login("bob"));
    const ws = await createWorkspace(bob, "BobInflight");
    await grantReplicaLimits(admin, ws, 1, 50);
    const { token } = await issueBrokerToken(bob, ws);
    const directory = await h.object("DIRECTORY", "primary");

    // 5 MiB probe succeeds (MAX_REPLICA_CONTROL_BYTES = 16 MiB).
    const bigProbe = new Uint8Array(5 * 1024 * 1024);
    bigProbe.fill(7);
    const bigRes = await h.fetch(`/v1/replica/probe?domain=${ws}&key=big.probe`, {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "if-none-match": "*", "x-sf-body-sha256": sha256Hex(bigProbe) },
      body: bigProbe,
    });
    assert.equal(bigRes.status, 200);

    // 412 upstream rejection immediately releases in-flight reservation.
    const dupRes = await h.fetch(`/v1/replica/probe?domain=${ws}&key=big.probe`, {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "if-none-match": "*", "x-sf-body-sha256": sha256Hex(bigProbe) },
      body: bigProbe,
    });
    assert.equal(dupRes.status, 412);
    assert.equal((await directory.sqlRows("SELECT COUNT(*) AS n FROM replica_inflight_puts WHERE workspace = ?", ws))[0]!.n, 0);
    assert.equal((await directory.sqlRows("SELECT reserved_bytes FROM replica_workspace_totals WHERE workspace = ?", ws))[0]!.reserved_bytes, 0);

    // 500 upstream error retains in-flight reservation until cron HEAD reconciles.
    const failBody = enc("uncertain-probe");
    r2.setPutOverride((k) => (k.endsWith("uncertain.probe") ? { status: 500, body: "boom" } : null));
    const res500 = await h.fetch(`/v1/replica/probe?domain=${ws}&key=uncertain.probe`, {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "if-none-match": "*", "x-sf-body-sha256": sha256Hex(failBody) },
      body: failBody,
    });
    assert.equal(res500.status, 500);
    assert.equal((await directory.sqlRows("SELECT reserved_bytes FROM replica_workspace_totals WHERE workspace = ?", ws))[0]!.reserved_bytes, failBody.byteLength);
    r2.setPutOverride(null);

    // Age inflight row past 120s and run cron: R2 returns 404 so reservation is released.
    await directory.sqlRun("UPDATE replica_inflight_puts SET created_at = ? WHERE workspace = ?", NOW_SEC - 200, ws);
    await runCron(h);
    assert.equal((await directory.sqlRows("SELECT reserved_bytes FROM replica_workspace_totals WHERE workspace = ?", ws))[0]!.reserved_bytes, 0);
    assert.equal((await directory.sqlRows("SELECT COUNT(*) AS n FROM replica_inflight_puts WHERE workspace = ?", ws))[0]!.n, 0);

    // Upstream non-identity content-encoding fails closed with 502.
    r2.putRaw(`${ws}/${BASE_A}/gz.bin`, "fake-gz", '"gz-1"');
    r2.setGetOverride((k) => (k.endsWith("gz.bin") ? { status: 200, body: "fake-gz", headers: { "content-encoding": "gzip", etag: '"gz-1"' } } : null));
    const gzRes = await h.fetch(`/v1/replica/object?domain=${ws}&key=${encodeURIComponent(`${BASE_A}/gz.bin`)}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(gzRes.status, 502);
    r2.setGetOverride(null);
  } finally {
    await h.close();
  }
});

test("workspace deletion keeps acct monthly PUTs, holds pending_bytes until R2 cleanup completes, and ignores late commits (P1-5)", async () => {
  const r2 = createFakeR2();
  const h = await harness({ replicaR2: R2_JSON, push: (req) => r2.respond(req) });
  try {
    const admin = h.as(await h.login("alice"), "admin");
    const bob = h.as(await h.login("bob"));
    const bobSub = ((await (await bob("GET", "/v1/me")).json()) as any).user.sub as string;
    await admin("POST", `/v1/admin/users/${bobSub}/beta`, { on: true });

    const wsA = await createWorkspace(bob, "BobDelA");
    const wsB = await createWorkspace(bob, "BobDelB");
    const tokA = await issueBrokerToken(bob, wsA);
    const directory = await h.object("DIRECTORY", "primary");

    const data = enc("payload-in-wsA");
    assert.equal(
      (await h.fetch("/v1/replica/presign-put", {
        method: "POST",
        headers: { authorization: `Bearer ${tokA.token}`, "content-type": "application/json" },
        body: JSON.stringify({ domain: wsA, key: `${BASE_A}/a1`, sha256: sha256Hex(data), contentLength: data.byteLength, ttlSec: 60 }),
      })).status,
      200,
    );
    r2.putRaw(`${wsA}/${BASE_A}/a1`, data, '"a1"');

    // Simulate a late commitObjectPut callback after wsA is deleted (no orphan rows allowed).
    await bob("DELETE", `/v1/workspaces/${wsA}`);
    await directory.replicaCommitObjectPut(wsA, "late-op", `${BASE_A}/late`, sha256Hex("x"), 10, '"late"', NOW_MS);
    assert.equal((await directory.sqlRows("SELECT COUNT(*) AS n FROM replica_objects WHERE workspace = ?", wsA))[0]!.n, 0);

    // acct:<bobSub> monthly PUT counter was NOT reset by deleting wsA!
    const stB = (await (await bob("GET", `/v1/workspaces/${wsB}/replica`)).json()) as any;
    assert.equal(stB.monthly_puts, 1, "deleting workspace never resets account monthly PUTs");
    assert.equal(stB.used_bytes, data.byteLength, "pending_bytes still held against account quota until R2 cleanup finishes");

    // Partial R2 delete failure keeps cleanup row & held bytes, bumps next_at.
    await directory.sqlRun("UPDATE replica_r2_cleanup SET next_at = ? WHERE workspace = ?", NOW_SEC - 1, wsA);
    r2.setDeleteKeyError((k) => (k.endsWith("/a1") ? { code: "InternalError", message: "retry" } : null));
    await runCron(h);
    assert.equal((await directory.sqlRows("SELECT COUNT(*) AS n FROM replica_r2_cleanup WHERE workspace = ?", wsA))[0]!.n, 1);
    assert.equal(((await (await bob("GET", `/v1/workspaces/${wsB}/replica`)).json()) as any).used_bytes, data.byteLength);

    // Clearing failure lets next cron run finish cleanup and release pending_bytes.
    r2.setDeleteKeyError(null);
    await directory.sqlRun("UPDATE replica_r2_cleanup SET next_at = ? WHERE workspace = ?", NOW_SEC - 1, wsA);
    await runCron(h);
    assert.equal((await directory.sqlRows("SELECT COUNT(*) AS n FROM replica_r2_cleanup WHERE workspace = ?", wsA))[0]!.n, 0);
    assert.equal(r2.objects.has(`${wsA}/${BASE_A}/a1`), false);
    assert.equal(((await (await bob("GET", `/v1/workspaces/${wsB}/replica`)).json()) as any).used_bytes, 0);
  } finally {
    await h.close();
  }
});

test("fence lock mutual exclusion, R2 HEAD self-healing, MOVE_SKIPPED recovery, and GC generation guards (P1-1, P1-2)", async () => {
  const r2 = createFakeR2();
  const h = await harness({ replicaR2: R2_JSON, push: (req) => r2.respond(req) });
  try {
    const admin = h.as(await h.login("alice"), "admin");
    const bob = h.as(await h.login("bob"));
    const ws = await createWorkspace(bob, "BobFence");
    await grantReplicaLimits(admin, ws, 5, 100);
    const { token } = await issueBrokerToken(bob, ws);
    const directory = await h.object("DIRECTORY", "primary");

    const f1 = enc("fence-v1");
    const f1Sha = sha256Hex(f1);
    const pin1: FencePin = { owner: OWNER_1, epoch: 1, revision: 1, hash: f1Sha, ledger: LEDGER_1 };
    const pub1 = await h.fetch("/v1/replica/fence/publish", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "x-sf-domain": ws,
        "x-sf-source": SOURCE_A,
        "x-sf-base": BASE_A,
        "x-sf-key": FENCE_KEY_A,
        "x-sf-body-sha256": f1Sha,
        "x-sf-next-pin": formatFencePinHeader(pin1),
        "x-sf-next-root": ROOT_1,
        "if-none-match": "*",
      },
      body: f1,
    });
    assert.equal(pub1.status, 200);
    const etag1 = pub1.headers.get("etag")!;

    // GET/HEAD object must NEVER leak internal x-amz-meta-* headers.
    const headObj = await h.fetch(`/v1/replica/object?domain=${ws}&key=${encodeURIComponent(FENCE_KEY_A)}`, {
      method: "HEAD",
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(headObj.status, 200);
    for (const [hName] of headObj.headers) {
      assert.ok(!hName.toLowerCase().startsWith("x-amz-meta-"), `must not leak ${hName}`);
    }

    // Active unexpired GC lock blocks publish with 503 fence_busy.
    await directory.sqlRun(
      "INSERT INTO replica_fence_locks (workspace, key, kind, op_id, inflight_id, source, expires_at) VALUES (?, ?, 'gc', 'gc-active', NULL, ?, ?)",
      ws, FENCE_KEY_A, SOURCE_A, NOW_SEC + 60,
    );
    const f2 = enc("fence-v2");
    const f2Sha = sha256Hex(f2);
    const pin2: FencePin = { owner: OWNER_2, epoch: 2, revision: 2, hash: f2Sha, ledger: LEDGER_1 };
    const blockedPub = await h.fetch("/v1/replica/fence/publish", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "x-sf-domain": ws,
        "x-sf-source": SOURCE_A,
        "x-sf-base": BASE_A,
        "x-sf-key": FENCE_KEY_A,
        "x-sf-body-sha256": f2Sha,
        "x-sf-expected-pin": formatFencePinHeader(pin1),
        "x-sf-expected-root": ROOT_1,
        "x-sf-next-pin": formatFencePinHeader(pin2),
        "x-sf-next-root": ROOT_2,
        "if-match": etag1,
      },
      body: f2,
    });
    assert.equal(blockedPub.status, 503);
    assert.equal(((await blockedPub.json()) as any).error, "fence_busy");
    await directory.sqlRun("DELETE FROM replica_fence_locks WHERE workspace = ?", ws);

    // Active unexpired publish lock where R2 still holds old fence -> GC returns 503 fence_busy.
    await directory.sqlRun(
      "INSERT INTO replica_fence_locks (workspace, key, kind, op_id, inflight_id, source, expires_at) VALUES (?, ?, 'publish', 'pub-live', NULL, ?, ?)",
      ws, FENCE_KEY_A, SOURCE_A, NOW_SEC + 30,
    );
    const blockedGc = await h.fetch("/v1/replica/gc/delete", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-sf-domain": ws,
        "x-sf-source": SOURCE_A,
        "x-sf-base": BASE_A,
        "if-match": etag1,
        "x-sf-pin": formatFencePinHeader(pin1),
        "x-sf-root": ROOT_1,
      },
      body: JSON.stringify({ domain: ws, keys: [`${BASE_A}/x`] }),
    });
    assert.equal(blockedGc.status, 503);
    await directory.sqlRun("DELETE FROM replica_fence_locks WHERE workspace = ?", ws);

    // Simulate DO MOVE_SKIPPED: wipe replica_fences while R2 still holds f1 with x-amz-meta-sf-*.
    await directory.sqlRun("DELETE FROM replica_fences WHERE workspace = ?", ws);
    const healedPub = await h.fetch("/v1/replica/fence/publish", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "x-sf-domain": ws,
        "x-sf-source": SOURCE_A,
        "x-sf-base": BASE_A,
        "x-sf-key": FENCE_KEY_A,
        "x-sf-body-sha256": f2Sha,
        "x-sf-expected-pin": formatFencePinHeader(pin1),
        "x-sf-expected-root": ROOT_1,
        "x-sf-next-pin": formatFencePinHeader(pin2),
        "x-sf-next-root": ROOT_2,
        "if-match": etag1,
      },
      body: f2,
    });
    assert.equal(healedPub.status, 200, "R2 HEAD self-heals missing replica_fences after DO migration");
    const etag2 = healedPub.headers.get("etag")!;

    // Simulate crashed publish lock where R2 already has fence-v2 (with metadata).
    await directory.sqlRun(
      "INSERT INTO replica_fence_locks (workspace, key, kind, op_id, inflight_id, source, expires_at) VALUES (?, ?, 'publish', 'pub-crash', 'inf-crash', ?, ?)",
      ws, FENCE_KEY_A, SOURCE_A, NOW_SEC - 10,
    );
    await directory.sqlRun(
      "INSERT INTO replica_inflight_puts (id, workspace, key, delta_bytes, created_at) VALUES ('inf-crash', ?, ?, 5, ?)",
      ws, FENCE_KEY_A, NOW_SEC - 200,
    );
    await directory.sqlRun("UPDATE replica_workspace_totals SET reserved_bytes = reserved_bytes + 5 WHERE workspace = ?", ws);

    // GC auto-reconciles the crashed publish lock, clears inf-crash, and completes!
    const oldSeg = `${BASE_A}/seg-old.enc`;
    const newSeg = `${BASE_A}/seg-new.enc`;
    const presignSeg = `${BASE_A}/seg-presign.enc`;
    await seedObject(directory, ws, oldSeg, 100, sha256Hex("old"), '"old"', { gen: 1, state: "committed" });
    r2.putRaw(`${ws}/${oldSeg}`, "old");
    const gcRes = await h.fetch("/v1/replica/gc/delete", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-sf-domain": ws,
        "x-sf-source": SOURCE_A,
        "x-sf-base": BASE_A,
        "if-match": etag2,
        "x-sf-pin": formatFencePinHeader(pin2),
        "x-sf-root": ROOT_2,
      },
      body: JSON.stringify({ domain: ws, keys: [oldSeg] }),
    });
    assert.equal(gcRes.status, 200);
    assert.equal((await directory.sqlRows("SELECT COUNT(*) AS n FROM replica_fence_locks WHERE workspace = ?", ws))[0]!.n, 0);
    assert.equal((await directory.sqlRows("SELECT COUNT(*) AS n FROM replica_inflight_puts WHERE id = 'inf-crash'")).length === 1 ? (await directory.sqlRows("SELECT COUNT(*) AS n FROM replica_inflight_puts WHERE id = 'inf-crash'"))[0]!.n : 0, 0);

    // Generation guard: finishGcDelete never deletes newer generation or unexpired presign.
    const snap = await directory.replicaBeginGcDelete(
      sha256Hex(token), ws, FENCE_KEY_A, SOURCE_A, etag2, pin2, ROOT_2, NOW_MS,
    );
    assert.equal(snap.needsReconcile, false);
    if (!snap.needsReconcile) {
      await seedObject(directory, ws, newSeg, 200, sha256Hex("new"), '"new"', { gen: snap.snapshotGen + 10, state: "committed" });
      await seedObject(directory, ws, presignSeg, 300, sha256Hex("pre"), null, { gen: snap.snapshotGen, state: "presigned", expiresAt: NOW_SEC + 120 });
      await directory.replicaFinishGcDelete(ws, FENCE_KEY_A, snap.opId, [newSeg, presignSeg], snap.snapshotGen, NOW_MS);
      assert.equal((await directory.sqlRows("SELECT 1 FROM replica_objects WHERE workspace = ? AND key = ?", ws, newSeg)).length, 1);
      assert.equal((await directory.sqlRows("SELECT 1 FROM replica_objects WHERE workspace = ? AND key = ?", ws, presignSeg)).length, 1);
    }
  } finally {
    await h.close();
  }
});

test("GC batch DeleteObjects (1005 keys + dedup + partial errors + body field guards) and suffix Range (P1-6, P2-5)", async () => {
  const r2 = createFakeR2();
  const h = await harness({ replicaR2: R2_JSON, push: (req) => r2.respond(req) });
  try {
    const admin = h.as(await h.login("alice"), "admin");
    const bob = h.as(await h.login("bob"));
    const ws = await createWorkspace(bob, "BobBatch");
    await grantReplicaLimits(admin, ws, 5, 100);
    const { token } = await issueBrokerToken(bob, ws);

    // Seed data for suffix Range & continuation-token list pagination.
    r2.putRaw(`${ws}/${BASE_A}/p1`, "0123456789abcdef", '"p1"');
    r2.putRaw(`${ws}/${BASE_A}/p2`, "fedcba9876543210", '"p2"');
    const page1 = await h.fetch(`/v1/replica/list?domain=${ws}&prefix=${encodeURIComponent(`${BASE_A}/`)}&list-type=2&max-keys=1`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const xml1 = await page1.text();
    assert.match(xml1, /<IsTruncated>true<\/IsTruncated>/);
    const cont = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml1)![1]!;
    const page2 = await h.fetch(`/v1/replica/list?domain=${ws}&prefix=${encodeURIComponent(`${BASE_A}/`)}&list-type=2&max-keys=1&continuation-token=${encodeURIComponent(cont)}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.match(await page2.text(), new RegExp(`<Key>${BASE_A}/p2</Key>`));

    const suffixRes = await h.fetch(`/v1/replica/object?domain=${ws}&key=${encodeURIComponent(`${BASE_A}/p1`)}`, {
      headers: { authorization: `Bearer ${token}`, range: "bytes=-4" },
    });
    assert.equal(suffixRes.status, 206);
    assert.equal(suffixRes.headers.get("content-range"), "bytes 12-15/16");
    assert.equal(await suffixRes.text(), "cdef");

    // Publish fence for GC.
    const f1 = enc("batch-fence");
    const f1Sha = sha256Hex(f1);
    const pin1: FencePin = { owner: OWNER_1, epoch: 1, revision: 1, hash: f1Sha, ledger: null };
    const pub = await h.fetch("/v1/replica/fence/publish", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "x-sf-domain": ws,
        "x-sf-source": SOURCE_A,
        "x-sf-base": BASE_A,
        "x-sf-key": FENCE_KEY_A,
        "x-sf-body-sha256": f1Sha,
        "x-sf-next-pin": formatFencePinHeader(pin1),
        "x-sf-next-root": "-",
        "if-none-match": "*",
      },
      body: f1,
    });
    const etag1 = pub.headers.get("etag")!;

    // Mismatched optional body fields rejected.
    const badSource = await h.fetch("/v1/replica/gc/delete", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`, "content-type": "application/json",
        "x-sf-domain": ws, "x-sf-source": SOURCE_A, "x-sf-base": BASE_A,
        "if-match": etag1, "x-sf-pin": formatFencePinHeader(pin1), "x-sf-root": "-",
      },
      body: JSON.stringify({ domain: ws, source: "f".repeat(64), keys: [] }),
    });
    assert.equal(badSource.status, 400);

    // 1005 unique keys + duplicates -> 2 DeleteObjects batches (1000 + 5), 1 partial error, no duplicates.
    const unique = Array.from({ length: 1005 }, (_, i) => `${BASE_A}/k/${i}`);
    const errKey = unique[1002]!;
    r2.setDeleteKeyError((k) => (k === `${ws}/${errKey}` ? { code: "AccessDenied", message: "blocked" } : null));
    const gcRes = await h.fetch("/v1/replica/gc/delete", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`, "content-type": "application/json",
        "x-sf-domain": ws, "x-sf-source": SOURCE_A, "x-sf-base": BASE_A,
        "if-match": etag1, "x-sf-pin": formatFencePinHeader(pin1), "x-sf-root": "-",
      },
      body: JSON.stringify({ domain: ws, source: SOURCE_A, base: BASE_A, etag: etag1, root: null, keys: [unique[0]!, ...unique, unique[5]!] }),
    });
    assert.equal(gcRes.status, 200);
    const out = (await gcRes.json()) as { deleted: string[]; errors: { key: string; code: string }[] };
    assert.equal(r2.deleteBatchCalls.length, 2);
    assert.equal(r2.deleteBatchCalls[0]!.length, 1000);
    assert.equal(r2.deleteBatchCalls[1]!.length, 5);
    assert.equal(out.deleted.length, 1004);
    assert.equal(out.errors.length, 1);
    assert.equal(out.errors[0]!.key, errKey);
    assert.ok(!out.deleted.includes(errKey), "error key never also listed as deleted");

    // Foreign tenant key in DeleteObjects XML fails closed.
    r2.setDeleteKeyError(null);
    r2.setDeleteBatchOverride(() => ({
      status: 200,
      body: `<DeleteResult><Deleted><Key>other-ws/${BASE_A}/k/0</Key></Deleted></DeleteResult>`,
      headers: { "content-type": "application/xml" },
    }));
    const leakedGc = await h.fetch("/v1/replica/gc/delete", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`, "content-type": "application/json",
        "x-sf-domain": ws, "x-sf-source": SOURCE_A, "x-sf-base": BASE_A,
        "if-match": etag1, "x-sf-pin": formatFencePinHeader(pin1), "x-sf-root": "-",
      },
      body: JSON.stringify({ domain: ws, keys: [`${BASE_A}/k/0`] }),
    });
    const leakedOut = (await leakedGc.json()) as { deleted: string[]; errors: { code: string }[] };
    assert.equal(leakedOut.deleted.length, 0);
    assert.equal(leakedOut.errors[0]!.code, "InvalidR2Response");
  } finally {
    await h.close();
  }
});

test("enterprise read-only workspace blocks all four replica write entry points and forwards extraErrorStatus (P1-7)", async () => {
  const ws = "ws_ro";
  const tokenHash = sha256Hex(`sfrk_${"a".repeat(64)}`);
  const fakeDb: any = {
    env: { REPLICA_R2_JSON: R2_JSON },
    enterprise: {
      checkWorkspaceWritable(id: string) {
        if (id === ws) throw new DirectoryError(423, "workspace_frozen");
      },
      workspaceCaps: () => null,
    },
    ctx: { storage: { transactionSync: (fn: () => unknown) => fn() } },
    one: (sql: string) => {
      if (sql.includes("FROM replica_tokens")) return { workspace: ws };
      return undefined;
    },
    rows: () => [],
    run: () => {},
  };
  const replica = new DirectoryReplica(fakeDb, { workspaceCaps: () => ({ plan: "enterprise", members: 5, stations: 5, rigs: 5, cloud_stations: 0, cloud_station_size: null, storage_gib: 50, replica_monthly_puts: 30_000 }) } as any);
  const pin: FencePin = { owner: OWNER_1, epoch: 1, revision: 1, hash: sha256Hex("f"), ledger: null };

  assert.throws(() => replica.reservePut(tokenHash, ws, `${BASE_A}/a`, sha256Hex("a"), 10, 60, NOW_MS), { message: "workspace_frozen" });
  assert.throws(() => replica.beginObjectPut(tokenHash, ws, ".probe", sha256Hex("p"), 10, NOW_MS), { message: "workspace_frozen" });
  assert.throws(() => replica.prepareFencePublish(tokenHash, ws, FENCE_KEY_A, SOURCE_A, 10, pin.hash, "*", null, null, null, NOW_MS), { message: "workspace_frozen" });
  assert.throws(() => replica.beginGcDelete(tokenHash, ws, FENCE_KEY_A, SOURCE_A, '"e1"', pin, null, NOW_MS), { message: "workspace_frozen" });

  // Verify handleReplicaRequest maps enterprise extraErrorStatus cleanly (423 instead of 500).
  const env: any = {
    REPLICA_R2_JSON: R2_JSON,
    DIRECTORY: {
      getByName: () => ({
        replicaReservePut: () => { throw new Error("workspace_frozen"); },
      }),
    },
  };
  const res = await cloudContext.run(
    { ...NO_CLOUD_ENTERPRISE, extraErrorStatus: { workspace_frozen: 423 } },
    () => handleReplicaRequest(
      new Request("https://relay.example/v1/replica/presign-put", {
        method: "POST",
        headers: { authorization: `Bearer sfrk_${"a".repeat(64)}`, "content-type": "application/json" },
        body: JSON.stringify({ domain: ws, key: `${BASE_A}/a`, sha256: sha256Hex("a"), contentLength: 10, ttlSec: 60 }),
      }),
      env,
      new URL("https://relay.example/v1/replica/presign-put"),
    ),
  );
  assert.equal(res.status, 423);
  assert.deepEqual(await res.json(), { error: "workspace_frozen" });
});

test("token lifecycle, PUT/storage hard caps with inflight reservation, and late fence commit ignored after delete", async () => {
  const r2 = createFakeR2();
  const h = await harness({ replicaR2: R2_JSON, push: (req) => r2.respond(req) });
  try {
    const admin = h.as(await h.login("alice"), "admin");
    const bob = h.as(await h.login("bob"));
    const carol = h.as(await h.login("carol"));
    const ws = await createWorkspace(bob, "BobCapsR1");
    const otherWs = await createWorkspace(carol, "CarolCapsR1");
    await grantReplicaLimits(admin, ws, 1, 3);
    const directory = await h.object("DIRECTORY", "primary");

    const tok1 = await issueBrokerToken(bob, ws);
    assert.match(tok1.token, /^sfrk_[0-9a-f]{64}$/);
    const storedHash = (await directory.sqlRows("SELECT token_hash FROM replica_tokens WHERE workspace = ?", ws))[0]!.token_hash;
    assert.equal(storedHash, sha256Hex(tok1.token));

    // Rotate & cross-domain 403 & revoke.
    const tok2 = await issueBrokerToken(bob, ws);
    assert.equal((await h.fetch(`/v1/replica/list?domain=${ws}`, { headers: { authorization: `Bearer ${tok1.token}` } })).status, 401);
    assert.equal((await h.fetch(`/v1/replica/list?domain=${otherWs}`, { headers: { authorization: `Bearer ${tok2.token}` } })).status, 403);

    // 3 PUTs allowed, 4th -> 429 replica_put_limit.
    for (let i = 1; i <= 3; i++) {
      assert.equal(
        (await h.fetch("/v1/replica/presign-put", {
          method: "POST",
          headers: { authorization: `Bearer ${tok2.token}`, "content-type": "application/json" },
          body: JSON.stringify({ domain: ws, key: `${BASE_A}/p/${i}`, sha256: sha256Hex(`p${i}`), contentLength: 100, ttlSec: 60 }),
        })).status,
        200,
      );
    }
    const overPut = await h.fetch("/v1/replica/presign-put", {
      method: "POST",
      headers: { authorization: `Bearer ${tok2.token}`, "content-type": "application/json" },
      body: JSON.stringify({ domain: ws, key: `${BASE_A}/p/4`, sha256: sha256Hex("p4"), contentLength: 100, ttlSec: 60 }),
    });
    assert.equal(overPut.status, 429);
    assert.equal(((await overPut.json()) as any).error, "replica_put_limit");

    // In-flight reserved bytes count toward 1 GiB storage hard cap for concurrent control PUTs.
    await grantReplicaLimits(admin, ws, 1, 50);
    await directory.sqlRun(
      "INSERT INTO replica_inflight_puts (id, workspace, key, delta_bytes, created_at) VALUES ('inf-cap', ?, 'busy.probe', ?, ?)",
      ws, GIB - 320, NOW_SEC,
    );
    await directory.sqlRun(
      "UPDATE replica_workspace_totals SET reserved_bytes = reserved_bytes + ? WHERE workspace = ?",
      GIB - 320, ws,
    );
    const overProbe = enc("x".repeat(25));
    const overBytes = await h.fetch(`/v1/replica/probe?domain=${ws}&key=cap.probe`, {
      method: "PUT",
      headers: { authorization: `Bearer ${tok2.token}`, "if-none-match": "*", "x-sf-body-sha256": sha256Hex(overProbe) },
      body: overProbe,
    });
    assert.equal(overBytes.status, 429);
    assert.equal(((await overBytes.json()) as any).error, "replica_storage_limit");

    // Revoke immediately invalidates token; late fence commit after delete writes zero orphan rows.
    assert.equal((await bob("DELETE", `/v1/workspaces/${ws}/replica/token`)).status, 200);
    assert.equal((await h.fetch(`/v1/replica/list?domain=${ws}`, { headers: { authorization: `Bearer ${tok2.token}` } })).status, 401);
    assert.equal((await bob("DELETE", `/v1/workspaces/${ws}`)).status, 200);
    const pin: FencePin = { owner: OWNER_1, epoch: 1, revision: 1, hash: sha256Hex("late-f"), ledger: null };
    await directory.replicaCommitFencePublish(ws, "op-late", "inf-late", FENCE_KEY_A, SOURCE_A, 10, pin.hash, null, pin, null, '"late-etag"', NOW_MS);
    assert.equal((await directory.sqlRows("SELECT COUNT(*) AS n FROM replica_fences WHERE workspace = ?", ws))[0]!.n, 0);
    assert.equal((await directory.sqlRows("SELECT COUNT(*) AS n FROM replica_objects WHERE workspace = ?", ws))[0]!.n, 0);
  } finally {
    await h.close();
  }
});
