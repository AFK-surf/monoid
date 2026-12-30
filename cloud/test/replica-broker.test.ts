// Encrypted cloud replica broker (`/v1/replica/*` + workspace management APIs + R2 config parsing +
// O(1) quota totals, in-flight reservations, fence locks/self-healing, batch DeleteObjects GC, durable cleanup).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { AwsClient } from "aws4fetch";
import { clock } from "../src/auth.ts";
import {
  DirectoryReplica,
  FENCE_GC_LOCK_SEC,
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
  let deleteBatchOverride: ((keys: string[]) => Promise<{ status: number; body?: string; headers?: Record<string, string> } | null> | { status: number; body?: string; headers?: Record<string, string> } | null) | null = null;

  const respond = async (req: OutboundRequest): Promise<{ status: number; body?: string; headers?: Record<string, string> }> => {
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
      const override = await deleteBatchOverride?.(reqKeys);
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
    JSON.stringify({ ...valid, endpoint: "https://r2.0x1" }),
    JSON.stringify({ ...valid, endpoint: "https://r2.0x" }),
    JSON.stringify({ ...valid, endpoint: "https://r2.0Xdeadbeef" }),
    '{"endpoint":"https://acct.r2.cloudflarestorage.com","bucket":"monoid-replica-prod","access_key_id":"k","secret_access_key":"s","extra":NaN}',
    '{"endpoint":"https://acct.r2.cloudflarestorage.com","bucket":"monoid-replica-prod","access_key_id":"k","secret_access_key":"s","extra":Infinity}',
    '{"endpoint":"https://acct.r2.cloudflarestorage.com","bucket":"monoid-replica-prod","access_key_id":"k","secret_access_key":"s","extra":-Infinity}',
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
  for (const outerWs of ["\u0085", "\u001c", "\ufeff"]) {
    assert.equal(parseReplicaR2({ REPLICA_R2_JSON: `${outerWs}${JSON.stringify(valid)}` }), null, `expected outer ws rejected: ${JSON.stringify(outerWs)}`);
  }
  assert.ok(parseReplicaR2({ REPLICA_R2_JSON: ` \t\r\n${JSON.stringify(valid)} \r\n` }) !== null);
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
    assert.deepEqual(Object.keys(grant).sort(), ["expiresAtMs", "headers", "issuedAtMs", "key", "maxBytes", "method", "sha256", "url"]);
    assert.equal(grant.method, "PUT");
    assert.equal(grant.key, key);
    assert.equal(grant.sha256, sha);
    assert.equal(grant.maxBytes, payload.byteLength);
    assert.equal(grant.expiresAtMs - grant.issuedAtMs, 60_000);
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

    const landedRow = (await directory.sqlRows("SELECT state, size, etag, expires_at FROM replica_objects WHERE workspace = ? AND key = ?", ws, landedKey))[0]!;
    assert.deepEqual(landedRow, { state: "committed", size: 40, etag: '"landed-etag"', expires_at: NOW_SEC - 60 });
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
    await directory.sqlRun("UPDATE replica_cleanup SET next_at = ? WHERE workspace = ?", NOW_SEC - 1, wsA);
    r2.setDeleteKeyError((k) => (k.endsWith("/a1") ? { code: "InternalError", message: "retry" } : null));
    await runCron(h);
    assert.equal((await directory.sqlRows("SELECT COUNT(*) AS n FROM replica_cleanup WHERE workspace = ?", wsA))[0]!.n, 1);
    assert.equal(((await (await bob("GET", `/v1/workspaces/${wsB}/replica`)).json()) as any).used_bytes, data.byteLength);

    // Clearing failure lets next cron run finish cleanup and release pending_bytes.
    r2.setDeleteKeyError(null);
    await directory.sqlRun("UPDATE replica_cleanup SET next_at = ? WHERE workspace = ?", NOW_SEC - 1, wsA);
    await runCron(h);
    assert.equal((await directory.sqlRows("SELECT COUNT(*) AS n FROM replica_cleanup WHERE workspace = ?", wsA))[0]!.n, 0);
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
    assert.equal(pub1.headers.get("x-sf-fence-hash"), f1Sha);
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
      await directory.replicaFinishGcDelete(ws, FENCE_KEY_A, snap.opId, [newSeg, presignSeg], snap.snapshotGen, snap.startedAtSec);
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

    // Seed data for suffix/closed Range, If-Match, foreign/truncated XML, and control PUTs.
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

    // Foreign key leak & truncated list XML both fail closed with 502.
    r2.setListOverride(() => ({
      status: 200,
      body: `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>other-ws/${BASE_A}/secret</Key></Contents></ListBucketResult>`,
      headers: { "content-type": "application/xml" },
    }));
    assert.equal((await h.fetch(`/v1/replica/list?domain=${ws}&prefix=`, { headers: { authorization: `Bearer ${token}` } })).status, 502);
    r2.setListOverride(() => ({
      status: 200,
      body: `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>${ws}/${BASE_A}/p1</Key>`,
      headers: { "content-type": "application/xml" },
    }));
    assert.equal((await h.fetch(`/v1/replica/list?domain=${ws}&prefix=`, { headers: { authorization: `Bearer ${token}` } })).status, 502);
    r2.setListOverride(null);

    const closedRange = await h.fetch(`/v1/replica/object?domain=${ws}&key=${encodeURIComponent(`${BASE_A}/p1`)}`, {
      headers: { authorization: `Bearer ${token}`, range: "bytes=0-3", "if-match": '"p1"' },
    });
    assert.equal(closedRange.status, 206);
    assert.equal(closedRange.headers.get("content-range"), "bytes 0-3/16");
    assert.ok(
      closedRange.headers.get("content-encoding") === null || closedRange.headers.get("content-encoding") === "identity",
      `unexpected GET content-encoding: ${closedRange.headers.get("content-encoding")}`,
    );
    assert.equal(await closedRange.text(), "0123");

    const mismatchIfMatch = await h.fetch(`/v1/replica/object?domain=${ws}&key=${encodeURIComponent(`${BASE_A}/p1`)}`, {
      headers: { authorization: `Bearer ${token}`, "if-match": '"wrong-etag"' },
    });
    assert.equal(mismatchIfMatch.status, 412);

    const suffixRes = await h.fetch(`/v1/replica/object?domain=${ws}&key=${encodeURIComponent(`${BASE_A}/p1`)}`, {
      headers: { authorization: `Bearer ${token}`, range: "bytes=-4" },
    });
    assert.equal(suffixRes.status, 206);
    assert.equal(suffixRes.headers.get("content-range"), "bytes 12-15/16");
    assert.equal(await suffixRes.text(), "cdef");

    // Immutable tombstone & origin control PUTs allow If-None-Match: * and reject If-Match.
    const tombBody = enc("tombstone-page");
    assert.equal(
      (await h.fetch(`/v1/replica/fence/tombstone?domain=${ws}&key=${encodeURIComponent(`${BASE_A}/tombstones.enc`)}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${token}`, "if-match": '"x"', "x-sf-body-sha256": sha256Hex(tombBody) },
        body: tombBody,
      })).status,
      400,
    );
    assert.equal(
      (await h.fetch(`/v1/replica/fence/tombstone?domain=${ws}&key=${encodeURIComponent(`${BASE_A}/tombstones.enc`)}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${token}`, "if-none-match": "*", "x-sf-body-sha256": sha256Hex(tombBody) },
        body: tombBody,
      })).status,
      200,
    );
    const originBody = enc("origin-hint");
    assert.equal(
      (await h.fetch(`/v1/replica/fence/origin?domain=${ws}&key=${encodeURIComponent(`${BASE_A}/origin.enc`)}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${token}`, "if-none-match": "*", "x-sf-body-sha256": sha256Hex(originBody) },
        body: originBody,
      })).status,
      200,
    );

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

test("R2 P1-1/P1-2: guarded reconcileFence, monotonicity, idempotent commitFencePublish, empty-fence 412, and no 503 retry", async () => {
  const r2 = createFakeR2();
  const h = await harness({ replicaR2: R2_JSON, push: (req) => r2.respond(req) });
  try {
    const admin = h.as(await h.login("alice"), "admin");
    const bob = h.as(await h.login("bob"));
    const ws = await createWorkspace(bob, "BobR2Fence");
    await grantReplicaLimits(admin, ws, 5, 100);
    const { token } = await issueBrokerToken(bob, ws);
    const directory = await h.object("DIRECTORY", "primary");

    // 1. Empty fence (R2 HEAD 404) -> If-Match publish and GC return 412, NEVER 503.
    const f1 = enc("fence-r2-v1");
    const f1Sha = sha256Hex(f1);
    const pin1: FencePin = { owner: OWNER_1, epoch: 1, revision: 1, hash: f1Sha, ledger: LEDGER_1 };
    const f2 = enc("fence-r2-v2");
    const f2Sha = sha256Hex(f2);
    const pin2: FencePin = { owner: OWNER_2, epoch: 2, revision: 2, hash: f2Sha, ledger: LEDGER_1 };

    const emptyPub = await h.fetch("/v1/replica/fence/publish", {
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
        "if-match": '"missing-etag"',
      },
      body: f2,
    });
    assert.equal(emptyPub.status, 412);

    const emptyGc = await h.fetch("/v1/replica/gc/delete", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-sf-domain": ws,
        "x-sf-source": SOURCE_A,
        "x-sf-base": BASE_A,
        "if-match": '"missing-etag"',
        "x-sf-pin": formatFencePinHeader(pin1),
        "x-sf-root": ROOT_1,
      },
      body: JSON.stringify({ domain: ws, keys: [`${BASE_A}/x`] }),
    });
    assert.equal(emptyGc.status, 412);

    // 2. Publish v1 normally.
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

    // 3. R2 PUT returning 503 is sent EXACTLY ONCE (aws4fetch retries=0) and retains lock + inflight.
    let put503Count = 0;
    r2.setPutOverride((k) => {
      if (k.endsWith("/fence.enc")) {
        put503Count += 1;
        return { status: 503, body: "unavailable" };
      }
      return null;
    });
    const res503 = await h.fetch("/v1/replica/fence/publish", {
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
    assert.equal(res503.status, 503);
    assert.equal(put503Count, 1, "aws4fetch must NOT retry conditional PUT on 503");
    assert.equal((await directory.sqlRows("SELECT COUNT(*) AS n FROM replica_fence_locks WHERE workspace = ?", ws))[0]!.n, 1);
    r2.setPutOverride(null);
    await directory.sqlRun("DELETE FROM replica_fence_locks WHERE workspace = ?", ws);
    await directory.sqlRun("DELETE FROM replica_inflight_puts WHERE workspace = ?", ws);
    await directory.sqlRun("UPDATE replica_workspace_totals SET reserved_bytes = 0 WHERE workspace = ?", ws);

    // 4. prepareFencePublish + concurrent reconcile writes F2 -> original commitFencePublish succeeds idempotently (no 412).
    const prep = await directory.replicaPrepareFencePublish(
      sha256Hex(token), ws, FENCE_KEY_A, SOURCE_A, f2.byteLength, f2Sha, null, etag1, pin1, ROOT_1, NOW_MS,
    );
    assert.equal(prep.needsReconcile, false);
    if (!prep.needsReconcile) {
      await directory.replicaReconcileFence(
        ws, FENCE_KEY_A, prep.opId, etag1,
        { etag: '"etag-2-rec"', source: SOURCE_A, pin: pin2, root: ROOT_2, size: f2.byteLength, sha256: f2Sha },
        NOW_MS,
      );
      await directory.replicaCommitFencePublish(
        ws, prep.opId, prep.inflightId, FENCE_KEY_A, SOURCE_A, f2.byteLength, f2Sha, prep.old, pin2, ROOT_2, '"etag-2-rec"', NOW_MS,
      );
      assert.equal((await directory.sqlRows("SELECT etag FROM replica_fences WHERE workspace = ?", ws))[0]!.etag, '"etag-2-rec"');
      assert.equal((await directory.sqlRows("SELECT COUNT(*) AS n FROM replica_inflight_puts WHERE id = ?", prep.inflightId))[0]!.n, 0);
    }

    // 5. Late reconcileFence with stale expectedCurEtag or older (epoch, revision) is a NO-OP and never rolls back F2.
    await directory.replicaReconcileFence(
      ws, FENCE_KEY_A, null, etag1,
      { etag: etag1, source: SOURCE_A, pin: pin1, root: ROOT_1, size: f1.byteLength, sha256: f1Sha },
      NOW_MS,
    );
    await directory.replicaReconcileFence(
      ws, FENCE_KEY_A, null, '"etag-2-rec"',
      { etag: '"etag-old-rev"', source: SOURCE_A, pin: pin1, root: ROOT_1, size: f1.byteLength, sha256: f1Sha },
      NOW_MS,
    );
    assert.equal((await directory.sqlRows("SELECT etag, pin_revision FROM replica_fences WHERE workspace = ?", ws))[0]!.etag, '"etag-2-rec"');
    assert.equal((await directory.sqlRows("SELECT etag, pin_revision FROM replica_fences WHERE workspace = ?", ws))[0]!.pin_revision, 2);

    // 6. commitFencePublish with lock removed while cur still equals expectedOld commits F2 directly (prevents R2=F2/DO=F1 split-brain).
    const f3 = enc("fence-r2-v3");
    const f3Sha = sha256Hex(f3);
    const pin3: FencePin = { owner: OWNER_2, epoch: 2, revision: 3, hash: f3Sha, ledger: LEDGER_1 };
    const prep3 = await directory.replicaPrepareFencePublish(
      sha256Hex(token), ws, FENCE_KEY_A, SOURCE_A, f3.byteLength, f3Sha, null, '"etag-2-rec"', pin2, ROOT_2, NOW_MS,
    );
    assert.equal(prep3.needsReconcile, false);
    if (!prep3.needsReconcile) {
      await directory.sqlRun("DELETE FROM replica_fence_locks WHERE workspace = ? AND op_id = ?", ws, prep3.opId);
      await directory.replicaCommitFencePublish(
        ws, prep3.opId, prep3.inflightId, FENCE_KEY_A, SOURCE_A, f3.byteLength, f3Sha, prep3.old, pin3, ROOT_2, '"etag-3-split"', NOW_MS,
      );
      assert.equal((await directory.sqlRows("SELECT etag, pin_revision FROM replica_fences WHERE workspace = ?", ws))[0]!.etag, '"etag-3-split"');
      assert.equal((await directory.sqlRows("SELECT COUNT(*) AS n FROM replica_inflight_puts WHERE id = ?", prep3.inflightId))[0]!.n, 0);
    }
  } finally {
    await h.close();
  }
});

test("R2 P1-3/P1-4/P1-5/P2-2/P2-3: GC batch lease loss, presign block, gen CAS + grace, control lock/opId, NoSuchKey, body.pin, backoff", async () => {
  const r2 = createFakeR2();
  const h = await harness({ replicaR2: R2_JSON, push: (req) => r2.respond(req) });
  try {
    const admin = h.as(await h.login("alice"), "admin");
    const bob = h.as(await h.login("bob"));
    const ws = await createWorkspace(bob, "BobR2Gc");
    await grantReplicaLimits(admin, ws, 5, 200);
    const { token } = await issueBrokerToken(bob, ws);
    const directory = await h.object("DIRECTORY", "primary");

    const f1 = enc("gc-fence-r2");
    const f1Sha = sha256Hex(f1);
    const pin1: FencePin = { owner: OWNER_1, epoch: 1, revision: 1, hash: f1Sha, ledger: LEDGER_1 };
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
        "x-sf-next-root": ROOT_1,
        "if-none-match": "*",
      },
      body: f1,
    });
    const etag1 = pub.headers.get("etag")!;

    // P2-2: body.pin mismatch rejected with 412.
    const badBodyPin = await h.fetch("/v1/replica/gc/delete", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`, "content-type": "application/json",
        "x-sf-domain": ws, "x-sf-source": SOURCE_A, "x-sf-base": BASE_A,
        "if-match": etag1, "x-sf-pin": formatFencePinHeader(pin1), "x-sf-root": ROOT_1,
      },
      body: JSON.stringify({ domain: ws, pin: { ...pin1, revision: 99 }, keys: [] }),
    });
    assert.equal(badBodyPin.status, 412);

    // P2-2: NoSuchKey in DeleteObjects XML treated as deleted.
    r2.setDeleteKeyError((k) => (k.endsWith("/gone") ? { code: "NoSuchKey", message: "missing" } : null));
    const nskRes = await h.fetch("/v1/replica/gc/delete", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`, "content-type": "application/json",
        "x-sf-domain": ws, "x-sf-source": SOURCE_A, "x-sf-base": BASE_A,
        "if-match": etag1, "x-sf-pin": formatFencePinHeader(pin1), "x-sf-root": ROOT_1,
      },
      body: JSON.stringify({ domain: ws, pin: pin1, keys: [`${BASE_A}/gone`] }),
    });
    const nskJson = (await nskRes.json()) as { deleted: string[]; errors: unknown[] };
    assert.deepEqual(nskJson, { deleted: [`${BASE_A}/gone`], errors: [] });
    r2.setDeleteKeyError(null);

    // P1-3: Active GC lock blocks presign under same base (503) while allowing another base (200).
    await directory.sqlRun(
      "INSERT INTO replica_fence_locks (workspace, key, kind, op_id, inflight_id, source, expires_at) VALUES (?, ?, 'gc', 'gc-live', NULL, ?, ?)",
      ws, FENCE_KEY_A, SOURCE_A, NOW_SEC + 60,
    );
    const sameBasePre = await h.fetch("/v1/replica/presign-put", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ domain: ws, key: `${BASE_A}/seg/1`, sha256: sha256Hex("s1"), contentLength: 10, ttlSec: 60 }),
    });
    assert.equal(sameBasePre.status, 503);
    const otherBasePre = await h.fetch("/v1/replica/presign-put", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ domain: ws, key: `v1/${"b".repeat(64)}/seg/1`, sha256: sha256Hex("s1"), contentLength: 10, ttlSec: 60 }),
    });
    assert.equal(otherBasePre.status, 200);
    await directory.sqlRun("DELETE FROM replica_fence_locks WHERE workspace = ?", ws);

    // P1-3: GC stops before batch 2 if its lock is lost after batch 1.
    const batchKeys = Array.from({ length: 1005 }, (_, i) => `${BASE_A}/lost/${i}`);
    const origRespond = r2.deleteBatchCalls.length;
    let wiped = false;
    r2.setDeleteBatchOverride(async () => {
      if (!wiped) {
        wiped = true;
        await directory.sqlRun("DELETE FROM replica_fence_locks WHERE workspace = ? AND kind = 'gc'", ws);
      }
      return null;
    });
    const gcLostRes = await h.fetch("/v1/replica/gc/delete", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`, "content-type": "application/json",
        "x-sf-domain": ws, "x-sf-source": SOURCE_A, "x-sf-base": BASE_A,
        "if-match": etag1, "x-sf-pin": formatFencePinHeader(pin1), "x-sf-root": ROOT_1,
      },
      body: JSON.stringify({ domain: ws, keys: batchKeys }),
    });
    const gcLostJson = (await gcLostRes.json()) as { deleted: string[]; errors: { key: string; code: string }[] };
    assert.equal(r2.deleteBatchCalls.length - origRespond, 1, "must NOT send batch 2 after losing GC lock");
    assert.equal(gcLostJson.deleted.length, 1000);
    assert.equal(gcLostJson.errors.length, 5);
    assert.ok(gcLostJson.errors.every((e) => e.code === "LockLost"));
    r2.setDeleteBatchOverride(null);

    // P1-4: Re-presigning committed row advances gen & expires_at; GC within grace downgrades to presigned and retains bytes.
    const reKey = `${BASE_A}/represign.enc`;
    const reBody = enc("re-presign-data");
    const reSha = sha256Hex(reBody);
    await seedObject(directory, ws, reKey, reBody.byteLength, reSha, '"re-1"', { gen: 10, state: "committed", expiresAt: NOW_SEC - 50 });
    const oldRow = (await directory.sqlRows("SELECT generation, expires_at FROM replica_objects WHERE workspace = ? AND key = ?", ws, reKey))[0]!;
    assert.equal(
      (await h.fetch("/v1/replica/presign-put", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ domain: ws, key: reKey, sha256: reSha, contentLength: reBody.byteLength, ttlSec: 120 }),
      })).status,
      200,
    );
    const newRow = (await directory.sqlRows("SELECT generation, expires_at FROM replica_objects WHERE workspace = ? AND key = ?", ws, reKey))[0]!;
    assert.ok((newRow.generation as number) > (oldRow.generation as number));
    assert.ok((newRow.expires_at as number) >= NOW_SEC + 120);

    // Stale expirePresign with old gen/expires_at is a NO-OP.
    await directory.replicaExpirePresign(ws, reKey, oldRow.generation as number, oldRow.expires_at as number);
    assert.equal((await directory.sqlRows("SELECT 1 FROM replica_objects WHERE workspace = ? AND key = ?", ws, reKey)).length, 1);

    // GC finishing while committed re-presign is still inside grace window downgrades to 'presigned' (retaining bytes).
    const gcSnap = await directory.replicaBeginGcDelete(sha256Hex(token), ws, FENCE_KEY_A, SOURCE_A, etag1, pin1, ROOT_1, NOW_MS);
    assert.equal(gcSnap.needsReconcile, false);
    if (!gcSnap.needsReconcile) {
      await directory.replicaFinishGcDelete(ws, FENCE_KEY_A, gcSnap.opId, [reKey], gcSnap.snapshotGen, gcSnap.startedAtSec);
      const afterGc = (await directory.sqlRows("SELECT state, etag, size FROM replica_objects WHERE workspace = ? AND key = ?", ws, reKey))[0]!;
      assert.deepEqual(afterGc, { state: "presigned", etag: null, size: reBody.byteLength });
    }

    // P1-5: Concurrent control PUT on same key returns 503; late commitObjectPut with missing opId is NO-OP; null sha256 preserves digest.
    const cKey = "ctrl.probe";
    const cSha = sha256Hex("ctrl-body-99");
    const c1 = await directory.replicaBeginObjectPut(sha256Hex(token), ws, cKey, cSha, 99, NOW_MS);
    const otherProbe = enc("x");
    const busyCtrl = await h.fetch(`/v1/replica/probe?domain=${ws}&key=${cKey}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "if-none-match": "*", "x-sf-body-sha256": sha256Hex(otherProbe) },
      body: otherProbe,
    });
    assert.equal(busyCtrl.status, 503);
    assert.deepEqual(await busyCtrl.json(), { error: "fence_busy" });
    await directory.replicaCommitObjectPut(ws, c1.opId, cKey, cSha, 99, '"c99"', NOW_MS);
    // Late stale opId cannot overwrite 99 B back to 1 B.
    await directory.replicaCommitObjectPut(ws, "missing-op-id", cKey, sha256Hex("x"), 1, '"c1"', NOW_MS);
    const cRow = (await directory.sqlRows("SELECT size, sha256 FROM replica_objects WHERE workspace = ? AND key = ?", ws, cKey))[0]!;
    assert.deepEqual(cRow, { size: 99, sha256: cSha });
    // Committing with sha256=null preserves existing sha256.
    const c2 = await directory.replicaBeginObjectPut(sha256Hex(token), ws, cKey, cSha, 99, NOW_MS);
    await directory.replicaCommitObjectPut(ws, c2.opId, cKey, null, 99, '"c99-b"', NOW_MS);
    assert.equal((await directory.sqlRows("SELECT sha256 FROM replica_objects WHERE workspace = ? AND key = ?", ws, cKey))[0]!.sha256, cSha);

    // P2-3: Failing HEAD 500 during reconcileReplicaState backs off next_check_at by 300s.
    const flakyKey = `${BASE_A}/flaky-pre.enc`;
    await seedObject(directory, ws, flakyKey, 50, sha256Hex("flaky"), null, { gen: 999, state: "presigned", expiresAt: NOW_SEC - 60 });
    r2.setGetOverride((k) => (k.endsWith("flaky-pre.enc") ? { status: 500, body: "err" } : null));
    await runCron(h);
    const flakyRow = (await directory.sqlRows("SELECT next_check_at FROM replica_objects WHERE workspace = ? AND key = ?", ws, flakyKey))[0]!;
    assert.equal(flakyRow.next_check_at, NOW_SEC + 300);
    r2.setGetOverride(null);
  } finally {
    await h.close();
  }
});

test("R2 P1-6/P1-7: cleanup delays on inflight & committed re-presign, truncated XML + confirm list, and DO moveExport/moveImport", async () => {
  const r2 = createFakeR2();
  const h = await harness({ replicaR2: R2_JSON, push: (req) => r2.respond(req) });
  try {
    const admin = h.as(await h.login("alice"), "admin");
    const bob = h.as(await h.login("bob"));
    const ws = await createWorkspace(bob, "BobR2Move");
    await grantReplicaLimits(admin, ws, 2, 100);
    const { token } = await issueBrokerToken(bob, ws);
    const directory = await h.object("DIRECTORY", "primary");

    const f1 = enc("move-fence");
    const f1Sha = sha256Hex(f1);
    const pin1: FencePin = { owner: OWNER_1, epoch: 1, revision: 1, hash: f1Sha, ledger: LEDGER_1 };
    assert.equal(
      (await h.fetch("/v1/replica/fence/publish", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "x-sf-domain": ws, "x-sf-source": SOURCE_A, "x-sf-base": BASE_A, "x-sf-key": FENCE_KEY_A,
          "x-sf-body-sha256": f1Sha, "x-sf-next-pin": formatFencePinHeader(pin1), "x-sf-next-root": ROOT_1,
          "if-none-match": "*",
        },
        body: f1,
      })).status,
      200,
    );
    await seedObject(directory, ws, `${BASE_A}/m1`, 123, sha256Hex("m1"), '"m1"', { gen: 77, state: "committed", expiresAt: NOW_SEC + 150 });
    await directory.sqlRun(
      "INSERT INTO replica_cleanup (workspace, created_by, explicit_storage, pending_bytes, created_at, next_at, attempts) VALUES ('ws-old-clean', 'u1', 0, 50, ?, ?, 0)",
      NOW_SEC, NOW_SEC + 10,
    );
    await directory.sqlRun(
      "INSERT INTO replica_inflight_puts (id, workspace, key, delta_bytes, created_at) VALUES ('skip-inf', ?, 'k', 1, ?)",
      ws, NOW_SEC,
    );

    // Real moveExport -> moveImport preserves all persistent tables + inflight/locks and skips ONLY replica_tokens.
    const exported = await directory.moveExport();
    for (const kept of ["replica_fences", "replica_objects", "replica_monthly_usage", "replica_workspace_totals", "replica_seq", "replica_cleanup", "replica_inflight_puts", "replica_fence_locks"]) {
      assert.ok(kept in exported, `expected ${kept} in moveExport`);
    }
    assert.ok(!("replica_tokens" in exported), "expected replica_tokens skipped in moveExport");
    const target = await h.object("DIRECTORY", "moved-target");
    await target.moveImport(exported);
    assert.equal((await target.sqlRows("SELECT COUNT(*) AS n FROM replica_fences WHERE workspace = ?", ws))[0]!.n, 1);
    assert.equal((await target.sqlRows("SELECT COUNT(*) AS n FROM replica_objects WHERE workspace = ?", ws))[0]!.n, 2);
    assert.equal((await target.sqlRows("SELECT COUNT(*) AS n FROM replica_cleanup WHERE workspace = 'ws-old-clean'"))[0]!.n, 1);
    assert.equal((await target.sqlRows("SELECT COUNT(*) AS n FROM replica_tokens WHERE workspace = ?", ws))[0]!.n, 0);
    assert.equal((await target.sqlRows("SELECT COUNT(*) AS n FROM replica_inflight_puts WHERE workspace = ?", ws))[0]!.n, 1);

    // removeWorkspaceTx delays cleanup for both committed expires_at (+30s) and inflight writes (+210s).
    await bob("DELETE", `/v1/workspaces/${ws}`);
    const cleanRow = (await directory.sqlRows("SELECT next_at FROM replica_cleanup WHERE workspace = ?", ws))[0]!;
    assert.ok((cleanRow.next_at as number) >= NOW_SEC + 210, "cleanup must wait for in-flight write + stale margin");

    // Truncated list XML during cleanup refuses to mark done.
    await directory.sqlRun("UPDATE replica_cleanup SET next_at = ? WHERE workspace = ?", NOW_SEC - 1, ws);
    r2.setListOverride((p) => (p === `${ws}/` ? { status: 200, body: `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>${ws}/x</Key>`, headers: { "content-type": "application/xml" } } : null));
    await runCron(h);
    assert.equal((await directory.sqlRows("SELECT COUNT(*) AS n FROM replica_cleanup WHERE workspace = ?", ws))[0]!.n, 1);

    // Confirmation ListObjectsV2 (max-keys=1) non-empty after deleting refuses to mark done.
    let listCalls = 0;
    r2.setListOverride((p) => {
      if (p !== `${ws}/`) return null;
      listCalls += 1;
      if (listCalls === 1) return null; // real list + delete
      return {
        status: 200,
        body: `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>${ws}/late-arrival</Key></Contents></ListBucketResult>`,
        headers: { "content-type": "application/xml" },
      };
    });
    await directory.sqlRun("UPDATE replica_cleanup SET next_at = ? WHERE workspace = ?", NOW_SEC - 1, ws);
    await runCron(h);
    assert.equal((await directory.sqlRows("SELECT COUNT(*) AS n FROM replica_cleanup WHERE workspace = ?", ws))[0]!.n, 1);

    // Clean empty confirmation finishes cleanup.
    r2.setListOverride(null);
    await directory.sqlRun("UPDATE replica_cleanup SET next_at = ? WHERE workspace = ?", NOW_SEC - 1, ws);
    await runCron(h);
    assert.equal((await directory.sqlRows("SELECT COUNT(*) AS n FROM replica_cleanup WHERE workspace = ?", ws))[0]!.n, 0);
  } finally {
    await h.close();
  }
});

test("R3: GC grace uses startedAtSec, pending-503 publish survives DO move, control reconcile restores sha256, malformed KeyCount/Contents rejected", async () => {
  const r2 = createFakeR2();
  const h = await harness({ replicaR2: R2_JSON, push: (req) => r2.respond(req) });
  try {
    const admin = h.as(await h.login("alice"), "admin");
    const bob = h.as(await h.login("bob"));
    const ws = await createWorkspace(bob, "BobR3");
    await grantReplicaLimits(admin, ws, 5, 200);
    const { token } = await issueBrokerToken(bob, ws);
    const directory = await h.object("DIRECTORY", "primary");

    const f1 = enc("r3-fence-v1");
    const f1Sha = sha256Hex(f1);
    const pin1: FencePin = { owner: OWNER_1, epoch: 1, revision: 1, hash: f1Sha, ledger: LEDGER_1 };
    const pub1 = await h.fetch("/v1/replica/fence/publish", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "x-sf-domain": ws, "x-sf-source": SOURCE_A, "x-sf-base": BASE_A, "x-sf-key": FENCE_KEY_A,
        "x-sf-body-sha256": f1Sha, "x-sf-next-pin": formatFencePinHeader(pin1), "x-sf-next-root": ROOT_1,
        "if-none-match": "*",
      },
      body: f1,
    });
    assert.equal(pub1.status, 200);
    const etag1 = pub1.headers.get("etag")!;

    // 1. finishGcDelete evaluates presign grace against beginGcDelete startedAtSec (178), not completion time (211).
    const lateKey = `${BASE_A}/late-gc-77.enc`;
    const lateBytes = "7".repeat(77);
    const lateSha = sha256Hex(lateBytes);
    await seedObject(directory, ws, lateKey, 77, lateSha, '"late-77"', { gen: 5, state: "committed", expiresAt: 150 });
    const startSnap = await directory.replicaBeginGcDelete(sha256Hex(token), ws, FENCE_KEY_A, SOURCE_A, etag1, pin1, ROOT_1, 178_000);
    assert.equal(startSnap.needsReconcile, false);
    if (!startSnap.needsReconcile) {
      assert.equal(startSnap.startedAtSec, 178);
      // Completing late (simulated t=211 > 150+30=180) still downgrades to 'presigned' retaining 77 B.
      await directory.replicaFinishGcDelete(ws, FENCE_KEY_A, startSnap.opId, [lateKey], startSnap.snapshotGen, startSnap.startedAtSec);
      const afterLateGc = (await directory.sqlRows("SELECT state, size, etag FROM replica_objects WHERE workspace = ? AND key = ?", ws, lateKey))[0]!;
      assert.deepEqual(afterLateGc, { state: "presigned", size: 77, etag: null });
      // Cron HEAD 200 after expiry + grace converts back to 'committed' with 77 B (never 0 B).
      r2.putRaw(`${ws}/${lateKey}`, lateBytes, '"late-77-back"');
      await runCron(h);
      const afterCron = (await directory.sqlRows("SELECT state, size, etag FROM replica_objects WHERE workspace = ? AND key = ?", ws, lateKey))[0]!;
      assert.deepEqual(afterCron, { state: "committed", size: 77, etag: '"late-77-back"' });
    }

    // 2. Control PUT 503 reconcile restores target_sha256 when HEAD 200 matches target_size.
    const ctrlKey = "r3-sha.probe";
    const ctrlBody = enc("control-payload-with-sha");
    const ctrlSha = sha256Hex(ctrlBody);
    r2.setPutOverride((k) => {
      if (k.endsWith(ctrlKey)) {
        r2.putRaw(k, ctrlBody, '"ctrl-etag-sha"');
        return { status: 503, body: "post-commit-503" };
      }
      return null;
    });
    const ctrl503 = await h.fetch(`/v1/replica/probe?domain=${ws}&key=${ctrlKey}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "if-none-match": "*", "x-sf-body-sha256": ctrlSha },
      body: ctrlBody,
    });
    assert.equal(ctrl503.status, 503);
    r2.setPutOverride(null);
    await directory.sqlRun("UPDATE replica_inflight_puts SET created_at = ? WHERE workspace = ? AND key = ?", NOW_SEC - 200, ws, ctrlKey);
    await runCron(h);
    const ctrlRow = (await directory.sqlRows("SELECT size, sha256, etag FROM replica_objects WHERE workspace = ? AND key = ?", ws, ctrlKey))[0]!;
    assert.deepEqual(ctrlRow, { size: ctrlBody.byteLength, sha256: ctrlSha, etag: '"ctrl-etag-sha"' });

    // 3. Malformed XML (<KeyCount>1</KeyCount> with 0 keys, or <Contents> count mismatch) rejected everywhere.
    const badXmls = [
      `<ListBucketResult><IsTruncated>false</IsTruncated><KeyCount>1</KeyCount></ListBucketResult>`,
      `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Size>5</Size></Contents></ListBucketResult>`,
      `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>${ws}/a</Key></Contents></ListBucketResult><junk/>`,
    ];
    for (const badXml of badXmls) {
      r2.setListOverride(() => ({ status: 200, body: badXml, headers: { "content-type": "application/xml" } }));
      assert.equal((await h.fetch(`/v1/replica/list?domain=${ws}&prefix=`, { headers: { authorization: `Bearer ${token}` } })).status, 502);
    }
    r2.setListOverride(null);

    // 4. Pending 503 publish survives DO moveExport -> moveImport: F3 succeeds (200), old F1 GC returns 412, reserved_bytes -> 0.
    const f2 = enc("r3-fence-v2-longer-body");
    const f2Sha = sha256Hex(f2);
    const pin2: FencePin = { owner: OWNER_2, epoch: 2, revision: 2, hash: f2Sha, ledger: LEDGER_1 };
    const f3 = enc("r3-fence-v3-after-move");
    const f3Sha = sha256Hex(f3);
    const pin3: FencePin = { owner: OWNER_2, epoch: 2, revision: 3, hash: f3Sha, ledger: LEDGER_1 };
    r2.setPutOverride((k) => {
      if (k.endsWith("/fence.enc")) {
        r2.putRaw(k, f2, '"etag-r3-f2"', {
          "x-amz-meta-sf-source": SOURCE_A,
          "x-amz-meta-sf-pin": formatFencePinHeader(pin2),
          "x-amz-meta-sf-root": ROOT_2,
          "x-amz-meta-sf-sha256": f2Sha,
        });
        return { status: 503, body: "503-after-commit" };
      }
      return null;
    });
    const pub2 = await h.fetch("/v1/replica/fence/publish", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "x-sf-domain": ws, "x-sf-source": SOURCE_A, "x-sf-base": BASE_A, "x-sf-key": FENCE_KEY_A,
        "x-sf-body-sha256": f2Sha, "x-sf-expected-pin": formatFencePinHeader(pin1), "x-sf-expected-root": ROOT_1,
        "x-sf-next-pin": formatFencePinHeader(pin2), "x-sf-next-root": ROOT_2,
        "if-match": etag1,
      },
      body: f2,
    });
    assert.equal(pub2.status, 503);
    r2.setPutOverride(null);
    assert.ok(((await directory.sqlRows("SELECT reserved_bytes FROM replica_workspace_totals WHERE workspace = ?", ws))[0]!.reserved_bytes as number) > 0);

    const exportedMove = JSON.parse(JSON.stringify(await directory.moveExport()));
    const h2 = await harness({ replicaR2: R2_JSON, push: (req) => r2.respond(req) });
    try {
      const dir2 = await h2.object("DIRECTORY", "primary");
      await dir2.moveImport(exportedMove);
      // Tokens are intentionally skipped across DO moves; seed token row for the migrated workspace.
      await dir2.sqlRun("INSERT INTO replica_tokens (workspace, token_hash, created_by, created_at) VALUES (?, ?, 'mover', ?)", ws, sha256Hex(token), NOW_SEC);

      // Old F1 GC strictly rejected with 412 after reconciling F2 from R2.
      const staleGc = await h2.fetch("/v1/replica/gc/delete", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`, "content-type": "application/json",
          "x-sf-domain": ws, "x-sf-source": SOURCE_A, "x-sf-base": BASE_A,
          "if-match": etag1, "x-sf-pin": formatFencePinHeader(pin1), "x-sf-root": ROOT_1,
        },
        body: JSON.stringify({ domain: ws, keys: [`${BASE_A}/x`] }),
      });
      assert.equal(staleGc.status, 412);
      assert.equal((await dir2.sqlRows("SELECT reserved_bytes FROM replica_workspace_totals WHERE workspace = ?", ws))[0]!.reserved_bytes, 0);

      // Publishing F3 on top of reconciled F2 succeeds (200) and keeps reserved_bytes at 0.
      const pub3 = await h2.fetch("/v1/replica/fence/publish", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "x-sf-domain": ws, "x-sf-source": SOURCE_A, "x-sf-base": BASE_A, "x-sf-key": FENCE_KEY_A,
          "x-sf-body-sha256": f3Sha, "x-sf-expected-pin": formatFencePinHeader(pin2), "x-sf-expected-root": ROOT_2,
          "x-sf-next-pin": formatFencePinHeader(pin3), "x-sf-next-root": ROOT_2,
          "if-match": '"etag-r3-f2"',
        },
        body: f3,
      });
      assert.equal(pub3.status, 200);
      assert.equal((await dir2.sqlRows("SELECT reserved_bytes FROM replica_workspace_totals WHERE workspace = ?", ws))[0]!.reserved_bytes, 0);
    } finally {
      await h2.close();
    }
  } finally {
    await h.close();
  }
});

test("R4: fresh clock after reconcile, 30s GC lease margin, downgrade bumps generation, unchanged-ETag keeps sha256, strict XML tags", async () => {
  const r2 = createFakeR2();
  const h = await harness({ replicaR2: R2_JSON, push: (req) => r2.respond(req) });
  try {
    const admin = h.as(await h.login("alice"), "admin");
    const bob = h.as(await h.login("bob"));
    const ws = await createWorkspace(bob, "BobR4");
    await grantReplicaLimits(admin, ws, 5, 200);
    const { token } = await issueBrokerToken(bob, ws);
    const directory = await h.object("DIRECTORY", "primary");

    const f1 = enc("r4-fence");
    const f1Sha = sha256Hex(f1);
    const pin1: FencePin = { owner: OWNER_1, epoch: 1, revision: 1, hash: f1Sha, ledger: LEDGER_1 };
    const pub1 = await h.fetch("/v1/replica/fence/publish", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "x-sf-domain": ws, "x-sf-source": SOURCE_A, "x-sf-base": BASE_A, "x-sf-key": FENCE_KEY_A,
        "x-sf-body-sha256": f1Sha, "x-sf-next-pin": formatFencePinHeader(pin1), "x-sf-next-root": ROOT_1,
        "if-none-match": "*",
      },
      body: f1,
    });
    assert.equal(pub1.status, 200);
    const etag1 = pub1.headers.get("etag")!;

    // 1. finishGcDelete downgrade to 'presigned' bumps generation so stale cron HEAD 200 CAS fails.
    const genKey = `${BASE_A}/gen-bump.enc`;
    const genSha = sha256Hex("gen-data");
    await seedObject(directory, ws, genKey, 64, genSha, '"g-1"', { gen: 10, state: "committed", expiresAt: NOW_SEC + 100 });
    const gSnap = await directory.replicaBeginGcDelete(sha256Hex(token), ws, FENCE_KEY_A, SOURCE_A, etag1, pin1, ROOT_1, NOW_MS);
    assert.equal(gSnap.needsReconcile, false);
    if (!gSnap.needsReconcile) {
      await directory.replicaFinishGcDelete(ws, FENCE_KEY_A, gSnap.opId, [genKey], gSnap.snapshotGen, gSnap.startedAtSec);
      const afterDown = (await directory.sqlRows("SELECT state, etag, generation FROM replica_objects WHERE workspace = ? AND key = ?", ws, genKey))[0]!;
      assert.equal(afterDown.state, "presigned");
      assert.equal(afterDown.etag, null);
      assert.ok((afterDown.generation as number) > 10, "downgrade must bump generation");
      // Stale cron HEAD 200 carrying old generation=10 must be ignored.
      await directory.replicaConfirmPresign(ws, genKey, 10, NOW_SEC + 100, 64, '"stale-head"', NOW_SEC);
      const afterStale = (await directory.sqlRows("SELECT state, etag FROM replica_objects WHERE workspace = ? AND key = ?", ws, genKey))[0]!;
      assert.deepEqual(afterStale, { state: "presigned", etag: null });
    }

    // 2. Equal-length overwrite AAAA -> BBBB returning 503 with unchanged ETag keeps sha256("AAAA").
    const eqKey = "eq-overwrite.probe";
    const bodyA = enc("AAAA");
    const shaA = sha256Hex(bodyA);
    const bodyB = enc("BBBB");
    const shaB = sha256Hex(bodyB);
    const putA = await h.fetch(`/v1/replica/probe?domain=${ws}&key=${eqKey}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "if-none-match": "*", "x-sf-body-sha256": shaA },
      body: bodyA,
    });
    assert.equal(putA.status, 200);
    const etagA = putA.headers.get("etag")!;
    r2.setPutOverride((k) => (k.endsWith(eqKey) ? { status: 503, body: "pre-commit-503" } : null));
    const putB = await h.fetch(`/v1/replica/probe?domain=${ws}&key=${eqKey}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "if-match": etagA, "x-sf-body-sha256": shaB },
      body: bodyB,
    });
    assert.equal(putB.status, 503);
    r2.setPutOverride(null);
    await directory.sqlRun("UPDATE replica_inflight_puts SET created_at = ? WHERE workspace = ? AND key = ?", NOW_SEC - 200, ws, eqKey);
    await runCron(h);
    const eqRow = (await directory.sqlRows("SELECT size, etag, sha256 FROM replica_objects WHERE workspace = ? AND key = ?", ws, eqKey))[0]!;
    assert.deepEqual(eqRow, { size: 4, etag: etagA, sha256: shaA });

    // 3. Strict XML tags: unclosed </KeyCount>, unclosed </Contents>, and <Key attr="1"> consistency.
    for (const badXml of [
      `<ListBucketResult><IsTruncated>false</IsTruncated><KeyCount>1</ListBucketResult>`,
      `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>${ws}/a</Key></ListBucketResult>`,
      `<ListBucketResult><IsTruncated>false</IsTruncated><IsTruncated>false</IsTruncated></ListBucketResult>`,
    ]) {
      r2.setListOverride(() => ({ status: 200, body: badXml, headers: { "content-type": "application/xml" } }));
      assert.equal((await h.fetch(`/v1/replica/list?domain=${ws}&prefix=`, { headers: { authorization: `Bearer ${token}` } })).status, 502);
    }
    r2.setListOverride(() => ({
      status: 200,
      body: `<ListBucketResult><IsTruncated>false</IsTruncated><KeyCount>1</KeyCount><Contents><Key attr="1">${ws}/${BASE_A}/p1</Key></Contents></ListBucketResult>`,
      headers: { "content-type": "application/xml" },
    }));
    const attrRes = await h.fetch(`/v1/replica/list?domain=${ws}&prefix=`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(attrRes.status, 200);
    assert.match(await attrRes.text(), new RegExp(`<Key>${BASE_A}/p1</Key>`));
    r2.setListOverride(null);

    // 4. Fresh clock.now() after reconcileFenceFromR2 & 30s lease margin guard on GC batch 0.
    const origClock = clock.now;
    const origFetch = globalThis.fetch;
    try {
      const seenNowMs: number[] = [];
      let tick = 1_700_000_000_000;
      let batchCalls = 0;
      (clock as { now: () => number }).now = () => tick;
      globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? (input instanceof Request ? input.method : "GET");
        if (method === "HEAD") {
          tick += 40_000; // slow HEAD advances clock by 40s
          return new Response(null, { status: 404 });
        }
        batchCalls += 1;
        return new Response("<DeleteResult/>", { status: 200, headers: { "content-type": "application/xml" } });
      };
      const fakeEnv: any = {
        REPLICA_R2_JSON: R2_JSON,
        DIRECTORY: {
          getByName: () => ({
            replicaBeginGcDelete: (_t: string, _d: string, _k: string, _s: string, _im: string, _p: FencePin, _r: string | null, ms: number, reconciled?: boolean) => {
              seenNowMs.push(ms);
              if (!reconciled) {
                return { needsReconcile: true, workspace: ws, expectedLockOpId: null, expectedCurEtag: null };
              }
              // Return a lock whose remaining lease is only 29s (< 30s DELETE_BATCH_TIMEOUT_MS).
              return {
                needsReconcile: false,
                workspace: ws,
                opId: "op-short-lease",
                snapshotGen: 1,
                startedAtSec: Math.floor(ms / 1000) - (FENCE_GC_LOCK_SEC - 29),
              };
            },
            replicaReconcileFence: () => {},
            replicaFinishGcDelete: () => {},
          }),
        },
      };
      const gcRes = await handleReplicaRequest(
        new Request("https://relay.example/v1/replica/gc/delete", {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`, "content-type": "application/json",
            "x-sf-domain": ws, "x-sf-source": SOURCE_A, "x-sf-base": BASE_A,
            "if-match": etag1, "x-sf-pin": formatFencePinHeader(pin1), "x-sf-root": ROOT_1,
          },
          body: JSON.stringify({ domain: ws, keys: [`${BASE_A}/margin-key`] }),
        }),
        fakeEnv,
        new URL("https://relay.example/v1/replica/gc/delete"),
      );
      assert.equal(gcRes.status, 200);
      assert.deepEqual(seenNowMs, [1_700_000_000_000, 1_700_000_040_000], "retry must pass fresh clock.now() after slow HEAD");
      assert.equal(batchCalls, 0, "must NOT send batch 0 when remaining lease < 30s");
      const gcJson = (await gcRes.json()) as { deleted: string[]; errors: { key: string; code: string }[] };
      assert.equal(gcJson.deleted.length, 0);
      assert.equal(gcJson.errors[0]!.code, "LockLost");

      // Also verify handleFencePublish passes fresh clock.now() on retry after slow HEAD.
      const pubSeenNowMs: number[] = [];
      tick = 1_700_000_100_000;
      const pubEnv: any = {
        REPLICA_R2_JSON: R2_JSON,
        DIRECTORY: {
          getByName: () => ({
            replicaPrepareFencePublish: (_t: string, _d: string, _k: string, _s: string, _sz: number, _sh: string, _inm: string | null, _im: string | null, _ep: FencePin | null, _er: string | null, ms: number, reconciled?: boolean) => {
              pubSeenNowMs.push(ms);
              if (!reconciled) return { needsReconcile: true, workspace: ws, expectedLockOpId: null, expectedCurEtag: null };
              throw new DirectoryError(412, "fence_conflict");
            },
            replicaReconcileFence: () => {},
          }),
        },
      };
      const f2 = enc("r4-f2");
      const f2Sha = sha256Hex(f2);
      const pin2: FencePin = { owner: OWNER_2, epoch: 2, revision: 2, hash: f2Sha, ledger: LEDGER_1 };
      const pubRetry = await handleReplicaRequest(
        new Request("https://relay.example/v1/replica/fence/publish", {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "x-sf-domain": ws, "x-sf-source": SOURCE_A, "x-sf-base": BASE_A, "x-sf-key": FENCE_KEY_A,
            "x-sf-body-sha256": f2Sha, "x-sf-expected-pin": formatFencePinHeader(pin1), "x-sf-expected-root": ROOT_1,
            "x-sf-next-pin": formatFencePinHeader(pin2), "x-sf-next-root": ROOT_2,
            "if-match": etag1,
          },
          body: f2,
        }),
        pubEnv,
        new URL("https://relay.example/v1/replica/fence/publish"),
      );
      assert.equal(pubRetry.status, 412);
      assert.deepEqual(pubSeenNowMs, [1_700_000_100_000, 1_700_000_140_000]);
    } finally {
      (clock as { now: () => number }).now = origClock;
      globalThis.fetch = origFetch;
    }
  } finally {
    await h.close();
  }
});
