// Encrypted cloud replica broker (`/v1/replica/*` + workspace management APIs + R2 config parsing + quota caps).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { AwsClient } from "aws4fetch";
import { formatFencePinHeader, parseReplicaR2, type FencePin } from "../src/directory/replica.ts";
import { PLANS } from "../src/directory/types.ts";
import { harness, type OutboundRequest } from "./harness.ts";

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

const sha256Hex = (data: Uint8Array | string) =>
  createHash("sha256").update(data).digest("hex");
const sha256Base64 = (hex: string) =>
  Buffer.from(hex, "hex").toString("base64");
const enc = (s: string) => new TextEncoder().encode(s);

interface StoredObj {
  bytes: Uint8Array;
  etag: string;
  contentType: string;
}

function createFakeR2(bucketName = R2_CFG.bucket, endpoint = R2_CFG.endpoint) {
  const objects = new Map<string, StoredObj>();
  const requests: OutboundRequest[] = [];
  let seq = 0;
  let listOverride: ((prefix: string) => { status: number; body?: string; headers?: Record<string, string> } | null) | null = null;
  let forceDeleteStatus: number | null = null;

  const escXml = (s: string) =>
    s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");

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
      const maxKeys = Number(url.searchParams.get("max-keys") ?? "1000");
      const allKeys = [...objects.keys()]
        .filter((k) => k.startsWith(listPrefix) && (!startAfter || k > startAfter))
        .sort();
      const truncated = allKeys.length > maxKeys;
      const page = allKeys.slice(0, maxKeys);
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
        `<IsTruncated>${truncated ? "true" : "false"}</IsTruncated>${contents}</ListBucketResult>`;
      return { status: 200, body: xml, headers: { "content-type": "application/xml" } };
    }

    if (req.method === "PUT") {
      const existing = objects.get(key);
      if (req.headers["if-none-match"] === "*" && existing) {
        return { status: 412, body: "PreconditionFailed" };
      }
      if (req.headers["if-match"] && (!existing || existing.etag !== req.headers["if-match"])) {
        return { status: 412, body: "PreconditionFailed" };
      }
      seq += 1;
      const etag = `"etag-${seq}"`;
      objects.set(key, {
        bytes: new Uint8Array(req.body),
        etag,
        contentType: req.headers["content-type"] ?? "application/octet-stream",
      });
      return { status: 200, headers: { etag } };
    }

    if (req.method === "GET" || req.method === "HEAD") {
      const obj = objects.get(key);
      if (!obj) return { status: 404, body: req.method === "HEAD" ? undefined : "NoSuchKey" };
      if (req.headers["if-match"] && obj.etag !== req.headers["if-match"]) {
        return { status: 412, body: req.method === "HEAD" ? undefined : "PreconditionFailed" };
      }
      const range = req.headers["range"];
      if (req.method === "GET" && range) {
        const m = /^bytes=(\d+)-(\d+)$/.exec(range);
        if (m) {
          const start = Number(m[1]);
          const end = Math.min(Number(m[2]), obj.bytes.byteLength - 1);
          const slice = obj.bytes.slice(start, end + 1);
          return {
            status: 206,
            body: Buffer.from(slice).toString("utf8"),
            headers: {
              etag: obj.etag,
              "content-type": obj.contentType,
              "content-length": String(slice.byteLength),
              "content-range": `bytes ${start}-${end}/${obj.bytes.byteLength}`,
            },
          };
        }
      }
      return {
        status: 200,
        body: req.method === "HEAD" ? undefined : Buffer.from(obj.bytes).toString("utf8"),
        headers: {
          etag: obj.etag,
          "content-type": obj.contentType,
          "content-length": String(obj.bytes.byteLength),
        },
      };
    }

    if (req.method === "DELETE") {
      if (forceDeleteStatus !== null) return { status: forceDeleteStatus, body: "DeleteError" };
      if (!objects.has(key)) return { status: 404 };
      objects.delete(key);
      return { status: 204 };
    }

    return { status: 405, body: "MethodNotAllowed" };
  };

  return {
    objects,
    requests,
    respond,
    setListOverride: (fn: typeof listOverride) => { listOverride = fn; },
    setForceDeleteStatus: (status: number | null) => { forceDeleteStatus = status; },
    putRaw: (fullKey: string, text: string, etag = '"seed"') => {
      objects.set(fullKey, { bytes: enc(text), etag, contentType: "application/octet-stream" });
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
  return (await res.json()) as {
    endpoint: string;
    domain: string;
    token: string;
    storage_gib: number;
    monthly_puts_limit: number;
  };
}

async function grantReplicaLimits(admin: As, ws: string, storage_gib: number, replica_monthly_puts: number) {
  const res = await admin("POST", `/v1/admin/workspaces/${ws}/limits`, { storage_gib, replica_monthly_puts });
  assert.equal(res.status, 200, `set limits for ${ws}`);
  return res.json();
}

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

  assert.deepEqual(
    parseReplicaR2({
      REPLICA_R2_JSON: JSON.stringify({
        endpoint: "https://r2.example.test:8443/",
        bucket: "abc",
        access_key_id: "key123",
        secret_access_key: "sec456",
        region: "enam",
      }),
    }),
    {
      endpoint: "https://r2.example.test:8443",
      bucket: "abc",
      access_key_id: "key123",
      secret_access_key: "sec456",
      region: "enam",
    },
  );

  assert.equal(
    parseReplicaR2({
      REPLICA_R2_JSON: JSON.stringify({
        ...R2_CFG,
        bucket: "b".repeat(63),
        region: null,
      }),
    })?.region,
    "auto",
  );

  const valid = {
    endpoint: "https://acct.r2.cloudflarestorage.com",
    bucket: "monoid-replica-prod",
    access_key_id: "key123",
    secret_access_key: "sec456",
  };
  const invalids = [
    "{",
    "[]",
    "{}",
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
    JSON.stringify({ ...valid, endpoint: "https://acct.r2.cloudflarestorage.com:abc" }),
    JSON.stringify({ ...valid, endpoint: "https://acct.r2.cloudflarestorage.com:0" }),
    JSON.stringify({ ...valid, endpoint: "https://acct.r2.cloudflarestorage.com:99999" }),
    JSON.stringify({ ...valid, endpoint: "https://acct.r2.cloudflarestorage.com:" }),
    JSON.stringify({ ...valid, endpoint: "https://192.0.2.999" }),
    JSON.stringify({ ...valid, endpoint: "https://1.2.3" }),
    JSON.stringify({ ...valid, endpoint: "https://01.2.3.4" }),
    JSON.stringify({ ...valid, endpoint: "https://[::1" }),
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
    JSON.stringify({ ...valid, access_key_id: 42 }),
    JSON.stringify({ ...valid, secret_access_key: "" }),
    JSON.stringify({ ...valid, secret_access_key: "   " }),
    JSON.stringify({ ...valid, secret_access_key: "sec with space" }),
    JSON.stringify({ ...valid, secret_access_key: "sec\t" }),
    JSON.stringify({ ...valid, secret_access_key: 42 }),
    JSON.stringify({ ...valid, region: "" }),
    JSON.stringify({ ...valid, region: "auto 1" }),
    JSON.stringify({ ...valid, region: 123 }),
  ];
  for (const invalid of invalids) {
    assert.equal(parseReplicaR2({ REPLICA_R2_JSON: invalid }), null, `expected invalid: ${invalid}`);
  }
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

    const brokerRes = await h.fetch("/v1/replica/list?domain=" + ws, {
      headers: { authorization: `Bearer sfrk_${"1".repeat(64)}` },
    });
    assert.equal(brokerRes.status, 503);
    assert.equal(((await brokerRes.json()) as { error: string }).error, "replica_not_configured");

    // Console/org origins do not expose /v1/replica/*.
    const adminHostRes = await h.fetch(`${h.adminOrigin}/v1/replica/list?domain=${ws}`, {
      headers: { authorization: `Bearer sfrk_${"1".repeat(64)}` },
    });
    assert.equal(adminHostRes.status, 404);
  } finally {
    await h.close();
  }
});

test("plan quotas, free plan refusal, admin workspace overrides, and account-level shared quota aggregation", async () => {
  const r2 = createFakeR2();
  const h = await harness({ replicaR2: R2_JSON, push: (req) => r2.respond(req) });
  try {
    assert.deepEqual(
      { free: [PLANS.free.storage_gib, PLANS.free.replica_monthly_puts], standard: [PLANS.standard.storage_gib, PLANS.standard.replica_monthly_puts], pro: [PLANS.pro.storage_gib, PLANS.pro.replica_monthly_puts], team: [PLANS.team.storage_gib, PLANS.team.replica_monthly_puts], beta: [PLANS.beta.storage_gib, PLANS.beta.replica_monthly_puts], admin: [PLANS.admin.storage_gib, PLANS.admin.replica_monthly_puts] },
      { free: [0, 0], standard: [0, 0], pro: [50, 30_000], team: [500, 150_000], beta: [500, 150_000], admin: [500, 150_000] },
    );

    const aliceTokens = await h.login("alice");
    const admin = h.as(aliceTokens, "admin");
    const alice = h.as(aliceTokens);
    const bobTokens = await h.login("bob");
    const bob = h.as(bobTokens);
    const carol = h.as(await h.login("carol"));

    // Free workspace refused with 403 storage_not_available.
    const freeWs = await createWorkspace(bob, "BobFree");
    const refused = await bob("POST", `/v1/workspaces/${freeWs}/replica/token`, {});
    assert.equal(refused.status, 403);
    assert.equal(((await refused.json()) as { error: string }).error, "storage_not_available");

    // Admin workspace override sets custom storage_gib and replica_monthly_puts; reset clears them.
    const setRes = await grantReplicaLimits(admin, freeWs, 10, 500);
    assert.deepEqual(setRes, { members: 2, stations: 3, storage_gib: 10, replica_monthly_puts: 500 });
    const listed = ((await (await admin("GET", "/v1/admin/workspaces")).json()) as { workspaces: any[] }).workspaces.find((w) => w.id === freeWs);
    assert.equal(listed.storage_gib, 10);
    assert.equal(listed.replica_monthly_puts, 500);

    const freeTok = await issueBrokerToken(bob, freeWs);
    assert.equal(freeTok.storage_gib, 10);
    assert.equal(freeTok.monthly_puts_limit, 500);

    const resetRes = await (await admin("POST", `/v1/admin/workspaces/${freeWs}/limits`, { reset: true })).json();
    assert.equal((resetRes as any).reset, true);
    const afterReset = await (await bob("GET", `/v1/workspaces/${freeWs}/replica`)).json();
    assert.equal((afterReset as any).storage_gib, 0);
    assert.equal((afterReset as any).monthly_puts_limit, 0);

    // Carol (member on beta plan = 500 GiB / 150k PUT) shares quota across two un-overridden workspaces.
    await admin("POST", `/v1/admin/users/${(await (await carol("GET", "/v1/me")).json() as any).user.sub}/beta`, { on: true });
    const ws1 = await createWorkspace(carol, "Carol1");
    const ws2 = await createWorkspace(carol, "Carol2");
    const tok1 = await issueBrokerToken(carol, ws1);
    const tok2 = await issueBrokerToken(carol, ws2);

    const sha1 = sha256Hex("chunk-1");
    const put1 = await h.fetch("/v1/replica/presign-put", {
      method: "POST",
      headers: { authorization: `Bearer ${tok1.token}`, "content-type": "application/json" },
      body: JSON.stringify({ domain: ws1, key: `${BASE_A}/obj/c1`, sha256: sha1, contentLength: 1024, ttlSec: 120 }),
    });
    assert.equal(put1.status, 200);

    const st2 = (await (await carol("GET", `/v1/workspaces/${ws2}/replica`)).json()) as any;
    assert.equal(st2.used_bytes, 1024, "sibling workspace sees shared account bytes");
    assert.equal(st2.monthly_puts, 1, "sibling workspace sees shared account puts");

    // Overriding ws2 isolates its quota from ws1.
    await grantReplicaLimits(admin, ws2, 1, 2);
    const st2Iso = (await (await carol("GET", `/v1/workspaces/${ws2}/replica`)).json()) as any;
    assert.equal(st2Iso.used_bytes, 0);
    assert.equal(st2Iso.monthly_puts, 0);
    assert.equal(st2Iso.storage_gib, 1);
    assert.equal(st2Iso.monthly_puts_limit, 2);
    // ws1 still sees its own usage.
    const st1Still = (await (await carol("GET", `/v1/workspaces/${ws1}/replica`)).json()) as any;
    assert.equal(st1Still.used_bytes, 1024);
    assert.equal(st1Still.monthly_puts, 1);
    assert.ok(tok2.token.startsWith("sfrk_"));

    // Admin plan defaults to 500 GiB / 150k PUTs.
    const aliceWs = await createWorkspace(alice, "AliceAdmin");
    const aliceStatus = (await (await alice("GET", `/v1/workspaces/${aliceWs}/replica`)).json()) as any;
    assert.equal(aliceStatus.storage_gib, 500);
    assert.equal(aliceStatus.monthly_puts_limit, 150_000);
  } finally {
    await h.close();
  }
});

test("token lifecycle: hash-only storage, rotate, revoke, cross-domain 403, bad keys, and workspace delete cleanup", async () => {
  const r2 = createFakeR2();
  const h = await harness({ replicaR2: R2_JSON, push: (req) => r2.respond(req) });
  try {
    const admin = h.as(await h.login("alice"), "admin");
    const bob = h.as(await h.login("bob"));
    const carol = h.as(await h.login("carol"));
    const ws = await createWorkspace(bob, "BobTok");
    const otherWs = await createWorkspace(carol, "CarolTok");
    await grantReplicaLimits(admin, ws, 5, 100);
    await grantReplicaLimits(admin, otherWs, 5, 100);

    // Non-member cannot read status; member can read status but cannot issue token.
    assert.equal((await carol("GET", `/v1/workspaces/${ws}/replica`)).status, 404);
    assert.equal((await bob("POST", `/v1/workspaces/${ws}/members`, { role: "member", emails: ["carol@example.test"] })).status, 200);
    assert.equal((await carol("GET", `/v1/workspaces/${ws}/replica`)).status, 200);
    assert.equal((await carol("POST", `/v1/workspaces/${ws}/replica/token`, {})).status, 403);

    const issued = await issueBrokerToken(bob, ws);
    assert.match(issued.token, /^sfrk_[0-9a-f]{64}$/);
    assert.equal(issued.endpoint, h.origin);
    assert.equal(issued.domain, ws);

    const directory = await h.object("DIRECTORY", "primary");
    const rows = await directory.sqlRows("SELECT workspace, token_hash FROM replica_tokens WHERE workspace = ?", ws);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].token_hash, sha256Hex(issued.token), "only SHA-256 hash stored");
    assert.notEqual(rows[0].token_hash, issued.token);

    // Cross-domain rejected 403.
    const wrongDom = await h.fetch(`/v1/replica/list?domain=${otherWs}`, {
      headers: { authorization: `Bearer ${issued.token}` },
    });
    assert.equal(wrongDom.status, 403);
    assert.equal(((await wrongDom.json()) as { error: string }).error, "wrong_domain");

    // Path traversal / invalid keys rejected 400.
    for (const badKey of ["../secret", "/leading/slash", "a//b", "a/./b", ""]) {
      const res = await h.fetch(`/v1/replica/object?domain=${ws}&key=${encodeURIComponent(badKey)}`, {
        headers: { authorization: `Bearer ${issued.token}` },
      });
      assert.equal(res.status, 400, `expected 400 for key ${JSON.stringify(badKey)}`);
    }

    // Rotate invalidates old token immediately.
    const rotated = await issueBrokerToken(bob, ws);
    assert.notEqual(rotated.token, issued.token);
    assert.equal((await h.fetch(`/v1/replica/list?domain=${ws}`, { headers: { authorization: `Bearer ${issued.token}` } })).status, 401);
    assert.equal((await h.fetch(`/v1/replica/list?domain=${ws}`, { headers: { authorization: `Bearer ${rotated.token}` } })).status, 200);

    // Populate replica tables before deleting workspace.
    const body = enc("probe");
    const sha = sha256Hex(body);
    assert.equal(
      (await h.fetch(`/v1/replica/probe?domain=${ws}&key=.probe`, {
        method: "PUT",
        headers: { authorization: `Bearer ${rotated.token}`, "if-none-match": "*", "x-sf-body-sha256": sha },
        body,
      })).status,
      200,
    );
    const fenceBody = enc("fence-v1");
    const fenceSha = sha256Hex(fenceBody);
    const pin: FencePin = { owner: OWNER_1, epoch: 1, revision: 1, hash: fenceSha, ledger: null };
    assert.equal(
      (await h.fetch("/v1/replica/fence/publish", {
        method: "POST",
        headers: {
          authorization: `Bearer ${rotated.token}`,
          "x-sf-domain": ws,
          "x-sf-source": SOURCE_A,
          "x-sf-base": BASE_A,
          "x-sf-key": FENCE_KEY_A,
          "x-sf-body-sha256": fenceSha,
          "x-sf-next-pin": formatFencePinHeader(pin),
          "x-sf-next-root": "-",
          "if-none-match": "*",
        },
        body: fenceBody,
      })).status,
      200,
    );

    // Revoke immediately invalidates token.
    assert.equal((await bob("DELETE", `/v1/workspaces/${ws}/replica/token`)).status, 200);
    assert.equal((await h.fetch(`/v1/replica/list?domain=${ws}`, { headers: { authorization: `Bearer ${rotated.token}` } })).status, 401);
    assert.equal(((await (await bob("GET", `/v1/workspaces/${ws}/replica`)).json()) as any).has_token, false);

    // Issue again, then delete workspace and confirm all 4 replica_* tables are cleaned.
    const finalTok = await issueBrokerToken(bob, ws);
    assert.equal((await bob("DELETE", `/v1/workspaces/${ws}`)).status, 200);
    assert.equal((await h.fetch(`/v1/replica/list?domain=${ws}`, { headers: { authorization: `Bearer ${finalTok.token}` } })).status, 401);
    for (const table of ["replica_tokens", "replica_fences", "replica_objects", "replica_monthly_usage"]) {
      const count = (await directory.sqlRows(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace = ?`, ws))[0]!.n;
      assert.equal(count, 0, `${table} cleaned on workspace delete`);
    }
  } finally {
    await h.close();
  }
});

test("presign-put grant schema, SigV4 signature verification, protected keys, and idempotent byte counting", async () => {
  const r2 = createFakeR2();
  const h = await harness({ replicaR2: R2_JSON, push: (req) => r2.respond(req) });
  try {
    const admin = h.as(await h.login("alice"), "admin");
    const bob = h.as(await h.login("bob"));
    const ws = await createWorkspace(bob, "BobPresign");
    await grantReplicaLimits(admin, ws, 1, 10);
    const { token } = await issueBrokerToken(bob, ws);

    // Protected keys refused 403.
    for (const protKey of [`${BASE_A}/fence.enc`, `${BASE_A}/tombstones.enc`, `${BASE_A}/origin.enc`, ".probe", `${BASE_A}/.probe`]) {
      const res = await h.fetch("/v1/replica/presign-put", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ domain: ws, key: protKey, sha256: sha256Hex("x"), contentLength: 1, ttlSec: 120 }),
      });
      assert.equal(res.status, 403, `protected key refused: ${protKey}`);
      assert.equal(((await res.json()) as { error: string }).error, "protected_key");
    }

    const payload = enc("encrypted-ciphertext-segment");
    const sha = sha256Hex(payload);
    const key = `${BASE_A}/chunks/seg-001.enc`;

    const grantRes = await h.fetch("/v1/replica/presign-put", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ domain: ws, key, sha256: sha, contentLength: payload.byteLength, ttlSec: 180 }),
    });
    assert.equal(grantRes.status, 200);
    const grant = (await grantRes.json()) as {
      url: string;
      method: string;
      key: string;
      sha256: string;
      maxBytes: number;
      issuedAtMs: number;
      expiresAtMs: number;
      headers: Record<string, string>;
    };
    assert.equal(grant.method, "PUT");
    assert.equal(grant.key, key);
    assert.equal(grant.sha256, sha);
    assert.equal(grant.maxBytes, payload.byteLength);
    assert.equal(grant.expiresAtMs - grant.issuedAtMs, 180_000);
    assert.deepEqual(grant.headers, {
      "if-none-match": "*",
      "x-amz-checksum-sha256": sha256Base64(sha),
    });

    // Verify SigV4 query parameters and exact signature equivalence with AwsClient.
    const signedUrl = new URL(grant.url);
    assert.equal(signedUrl.origin, R2_CFG.endpoint);
    assert.equal(signedUrl.pathname, `/${R2_CFG.bucket}/${ws}/${key}`);
    assert.equal(signedUrl.searchParams.get("X-Amz-Expires"), "180");
    assert.ok(signedUrl.searchParams.get("X-Amz-Signature"), "signature present");
    const signedHeaders = signedUrl.searchParams.get("X-Amz-SignedHeaders") ?? "";
    for (const hName of ["content-length", "host", "if-none-match", "x-amz-checksum-sha256"]) {
      assert.ok(signedHeaders.split(";").includes(hName), `signed headers include ${hName}: ${signedHeaders}`);
    }

    const expectedClient = new AwsClient({
      accessKeyId: R2_CFG.access_key_id,
      secretAccessKey: R2_CFG.secret_access_key,
      service: "s3",
      region: R2_CFG.region,
    });
    const baseTarget = new URL(`${R2_CFG.endpoint}/${R2_CFG.bucket}/${ws}/${key}`);
    baseTarget.searchParams.set("X-Amz-Expires", "180");
    const reSigned = await expectedClient.sign(baseTarget.href, {
      method: "PUT",
      headers: {
        "content-length": String(payload.byteLength),
        "if-none-match": "*",
        "x-amz-checksum-sha256": sha256Base64(sha),
      },
      aws: { signQuery: true, allHeaders: true, datetime: signedUrl.searchParams.get("X-Amz-Date")! },
    });
    assert.equal(grant.url, reSigned.url, "presigned URL matches deterministic SigV4 signature");

    // Re-presigning same key + same sha256 charges 1 PUT but does not double-count bytes.
    const grant2 = await h.fetch("/v1/replica/presign-put", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ domain: ws, key, sha256: sha, contentLength: payload.byteLength, ttlSec: 180 }),
    });
    assert.equal(grant2.status, 200);
    const st = (await (await bob("GET", `/v1/workspaces/${ws}/replica`)).json()) as any;
    assert.equal(st.used_bytes, payload.byteLength, "idempotent same-sha256 does not double count bytes");
    assert.equal(st.monthly_puts, 2, "each presign increments monthly PUTs");

    // Simulated direct client PUT to fake R2 succeeds once and rejects overwrite.
    const put1 = r2.respond({
      url: grant.url,
      method: "PUT",
      headers: {
        "content-length": String(payload.byteLength),
        "if-none-match": "*",
        "x-amz-checksum-sha256": sha256Base64(sha),
      },
      body: payload,
    });
    assert.equal(put1.status, 200);
    const put2 = r2.respond({
      url: grant.url,
      method: "PUT",
      headers: {
        "content-length": String(payload.byteLength),
        "if-none-match": "*",
        "x-amz-checksum-sha256": sha256Base64(sha),
      },
      body: payload,
    });
    assert.equal(put2.status, 412);
  } finally {
    await h.close();
  }
});

test("hard caps: monthly PUT limit 429, storage byte limit 429, and gc/delete frees bytes", async () => {
  const r2 = createFakeR2();
  const h = await harness({ replicaR2: R2_JSON, push: (req) => r2.respond(req) });
  try {
    const admin = h.as(await h.login("alice"), "admin");
    const bob = h.as(await h.login("bob"));
    const ws = await createWorkspace(bob, "BobCaps");
    await grantReplicaLimits(admin, ws, 1, 3);
    const { token } = await issueBrokerToken(bob, ws);
    const directory = await h.object("DIRECTORY", "primary");

    // Test PUT limit (3 allowed, 4th -> 429 replica_put_limit).
    for (let i = 1; i <= 3; i++) {
      const res = await h.fetch("/v1/replica/presign-put", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ domain: ws, key: `${BASE_A}/p/${i}`, sha256: sha256Hex(`p${i}`), contentLength: 100, ttlSec: 60 }),
      });
      assert.equal(res.status, 200);
    }
    const overPut = await h.fetch("/v1/replica/presign-put", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ domain: ws, key: `${BASE_A}/p/4`, sha256: sha256Hex("p4"), contentLength: 100, ttlSec: 60 }),
    });
    assert.equal(overPut.status, 429);
    assert.equal(((await overPut.json()) as { error: string }).error, "replica_put_limit");

    // Raise PUT limit and seed an object filling 1 GiB - 50 bytes to test storage byte limit.
    await grantReplicaLimits(admin, ws, 1, 50);
    const retiredKey = `${BASE_A}/segments/old-big.enc`;
    r2.putRaw(`${ws}/${retiredKey}`, "big-ciphertext", '"big-etag"');
    await directory.sqlRun(
      "INSERT INTO replica_objects (workspace, key, size, sha256, etag, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      ws,
      retiredKey,
      GIB - 350,
      sha256Hex("big"),
      '"big-etag"',
      1,
    );
    // Current bytes: 300 (p/1..3) + (GIB - 350) = GIB - 50. Requesting 51 bytes overflows 1 GiB.
    const overBytes = await h.fetch("/v1/replica/presign-put", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ domain: ws, key: `${BASE_A}/segments/new.enc`, sha256: sha256Hex("new"), contentLength: 51, ttlSec: 60 }),
    });
    assert.equal(overBytes.status, 429);
    assert.equal(((await overBytes.json()) as { error: string }).error, "replica_storage_limit");

    // Publish fence, then delete retiredKey via /v1/replica/gc/delete to reclaim bytes.
    const fenceBody = enc("f1");
    const fenceSha = sha256Hex(fenceBody);
    const pin: FencePin = { owner: OWNER_1, epoch: 1, revision: 1, hash: fenceSha, ledger: null };
    const pubRes = await h.fetch("/v1/replica/fence/publish", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "x-sf-domain": ws,
        "x-sf-source": SOURCE_A,
        "x-sf-base": BASE_A,
        "x-sf-key": FENCE_KEY_A,
        "x-sf-body-sha256": fenceSha,
        "x-sf-next-pin": formatFencePinHeader(pin),
        "x-sf-next-root": "-",
        "if-none-match": "*",
      },
      body: fenceBody,
    });
    assert.equal(pubRes.status, 200);
    const fenceEtag = pubRes.headers.get("etag")!;

    const gcRes = await h.fetch("/v1/replica/gc/delete", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-sf-domain": ws,
        "x-sf-source": SOURCE_A,
        "x-sf-base": BASE_A,
        "if-match": fenceEtag,
        "x-sf-pin": formatFencePinHeader(pin),
        "x-sf-root": "-",
      },
      body: JSON.stringify({ domain: ws, keys: [retiredKey] }),
    });
    assert.equal(gcRes.status, 200);
    assert.deepEqual(await gcRes.json(), { deleted: [retiredKey], errors: [] });

    // Now the 51-byte presign succeeds.
    const retryBytes = await h.fetch("/v1/replica/presign-put", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ domain: ws, key: `${BASE_A}/segments/new.enc`, sha256: sha256Hex("new"), contentLength: 51, ttlSec: 60 }),
    });
    assert.equal(retryBytes.status, 200);
  } finally {
    await h.close();
  }
});

test("list prefix stripping, foreign-key fail-closed, object GET/HEAD Range & If-Match, control PUTs, fence CAS, and gc guards", async () => {
  const r2 = createFakeR2();
  const h = await harness({ replicaR2: R2_JSON, push: (req) => r2.respond(req) });
  try {
    const admin = h.as(await h.login("alice"), "admin");
    const bob = h.as(await h.login("bob"));
    const carol = h.as(await h.login("carol"));
    const ws = await createWorkspace(bob, "BobOps");
    const otherWs = await createWorkspace(carol, "CarolOps");
    await grantReplicaLimits(admin, ws, 5, 100);
    const { token } = await issueBrokerToken(bob, ws);

    // Seed tenant and foreign objects directly in fake R2.
    r2.putRaw(`${ws}/${BASE_A}/data.bin`, "0123456789abcdef", '"data-1"');
    r2.putRaw(`${otherWs}/${BASE_A}/secret.bin`, "OTHER_TENANT", '"other-1"');

    // LIST strips `${ws}/`, masks bucket name, and hides foreign tenant objects.
    const listRes = await h.fetch(`/v1/replica/list?domain=${ws}&prefix=${encodeURIComponent(`${BASE_A}/`)}&list-type=2&max-keys=10`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.headers.get("content-type"), "application/xml");
    const xml = await listRes.text();
    assert.match(xml, new RegExp(`<Name>${ws}</Name>`));
    assert.match(xml, /<IsTruncated>false<\/IsTruncated>/);
    assert.match(xml, new RegExp(`<Key>${BASE_A}/data\\.bin</Key>`));
    assert.ok(!xml.includes(`${ws}/`), "tenant prefix stripped");
    assert.ok(!xml.includes(R2_CFG.bucket), "bucket name masked");
    assert.ok(!xml.includes(otherWs), "other tenant never leaked");

    // Empty <StartAfter></StartAfter> succeeds; foreign <Key> fails closed with 502.
    r2.setListOverride(() => ({
      status: 200,
      body: `<ListBucketResult><Name>${R2_CFG.bucket}</Name><Prefix>${ws}/</Prefix><StartAfter></StartAfter><IsTruncated>false</IsTruncated><Contents><Key>${ws}/${BASE_A}/data.bin</Key></Contents></ListBucketResult>`,
      headers: { "content-type": "application/xml" },
    }));
    assert.equal((await h.fetch(`/v1/replica/list?domain=${ws}`, { headers: { authorization: `Bearer ${token}` } })).status, 200);

    r2.setListOverride(() => ({
      status: 200,
      body: `<ListBucketResult><Name>${R2_CFG.bucket}</Name><Prefix>${ws}/</Prefix><IsTruncated>false</IsTruncated><Contents><Key>${otherWs}/${BASE_A}/secret.bin</Key></Contents></ListBucketResult>`,
      headers: { "content-type": "application/xml" },
    }));
    const leakedList = await h.fetch(`/v1/replica/list?domain=${ws}`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(leakedList.status, 502);
    r2.setListOverride(null);

    // GET/HEAD object: 200, Range 206, If-Match 412, content-encoding: identity.
    const headRes = await h.fetch(`/v1/replica/object?domain=${ws}&key=${encodeURIComponent(`${BASE_A}/data.bin`)}`, {
      method: "HEAD",
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get("etag"), '"data-1"');
    assert.equal(headRes.headers.get("content-length"), "16");
    assert.ok(
      headRes.headers.get("content-encoding") === null || headRes.headers.get("content-encoding") === "identity",
      `unexpected HEAD content-encoding: ${headRes.headers.get("content-encoding")}`,
    );

    const rangeRes = await h.fetch(`/v1/replica/object?domain=${ws}&key=${encodeURIComponent(`${BASE_A}/data.bin`)}`, {
      method: "GET",
      headers: { authorization: `Bearer ${token}`, range: "bytes=4-7", "if-match": '"data-1"' },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get("content-range"), "bytes 4-7/16");
    assert.ok(
      rangeRes.headers.get("content-encoding") === null || rangeRes.headers.get("content-encoding") === "identity",
      `unexpected GET content-encoding: ${rangeRes.headers.get("content-encoding")}`,
    );
    assert.equal(await rangeRes.text(), "4567");

    const mismatchRes = await h.fetch(`/v1/replica/object?domain=${ws}&key=${encodeURIComponent(`${BASE_A}/data.bin`)}`, {
      method: "GET",
      headers: { authorization: `Bearer ${token}`, "if-match": '"wrong"' },
    });
    assert.equal(mismatchRes.status, 412);

    // Control PUTs: probe allows If-None-Match then If-Match; tombstone/origin reject If-Match.
    const probe1 = enc("probe-1");
    const probePut1 = await h.fetch(`/v1/replica/probe?domain=${ws}&key=.probe`, {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "if-none-match": "*", "x-sf-body-sha256": sha256Hex(probe1) },
      body: probe1,
    });
    assert.equal(probePut1.status, 200);
    const probeEtag = probePut1.headers.get("etag")!;

    const probe2 = enc("probe-2");
    assert.equal(
      (await h.fetch(`/v1/replica/probe?domain=${ws}&key=.probe`, {
        method: "PUT",
        headers: { authorization: `Bearer ${token}`, "if-match": probeEtag, "x-sf-body-sha256": sha256Hex(probe2) },
        body: probe2,
      })).status,
      200,
    );

    const tomb = enc("tomb-body");
    assert.equal(
      (await h.fetch(`/v1/replica/fence/tombstone?domain=${ws}&key=${encodeURIComponent(`${BASE_A}/tombstones.enc`)}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${token}`, "if-match": '"nope"', "x-sf-body-sha256": sha256Hex(tomb) },
        body: tomb,
      })).status,
      400,
    );
    assert.equal(
      (await h.fetch(`/v1/replica/fence/tombstone?domain=${ws}&key=${encodeURIComponent(`${BASE_A}/tombstones.enc`)}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${token}`, "if-none-match": "*", "x-sf-body-sha256": sha256Hex(tomb) },
        body: tomb,
      })).status,
      200,
    );
    assert.equal(
      (await h.fetch(`/v1/replica/fence/tombstone?domain=${ws}&key=${encodeURIComponent(`${BASE_A}/tombstones.enc`)}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${token}`, "if-none-match": "*", "x-sf-body-sha256": sha256Hex(tomb) },
        body: tomb,
      })).status,
      412,
    );

    const originBody = enc("origin-body");
    assert.equal(
      (await h.fetch(`/v1/replica/fence/origin?domain=${ws}&key=${encodeURIComponent(`${BASE_A}/origin.enc`)}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${token}`, "if-none-match": "*", "x-sf-body-sha256": sha256Hex(originBody) },
        body: originBody,
      })).status,
      200,
    );

    // Fence CAS: initial create -> advance -> stale ETag/pin/root 412.
    const f1 = enc("fence-body-1");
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

    const f2 = enc("fence-body-2");
    const f2Sha = sha256Hex(f2);
    const pin2: FencePin = { owner: OWNER_2, epoch: 2, revision: 2, hash: f2Sha, ledger: LEDGER_1 };
    // Wrong expected root -> 412.
    assert.equal(
      (await h.fetch("/v1/replica/fence/publish", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "x-sf-domain": ws,
          "x-sf-source": SOURCE_A,
          "x-sf-base": BASE_A,
          "x-sf-key": FENCE_KEY_A,
          "x-sf-body-sha256": f2Sha,
          "x-sf-expected-pin": formatFencePinHeader(pin1),
          "x-sf-expected-root": ROOT_2,
          "x-sf-next-pin": formatFencePinHeader(pin2),
          "x-sf-next-root": ROOT_2,
          "if-match": etag1,
        },
        body: f2,
      })).status,
      412,
    );
    // Valid advance -> 200.
    const pub2 = await h.fetch("/v1/replica/fence/publish", {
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
    assert.equal(pub2.status, 200);
    assert.equal(pub2.headers.get("x-sf-fence-hash"), f2Sha);
    const etag2 = pub2.headers.get("etag")!;

    // Replay with stale etag1 -> 412.
    assert.equal(
      (await h.fetch("/v1/replica/fence/publish", {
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
      })).status,
      412,
    );

    // GC delete guards: protected key 403, stale fence 412, 404 treated as deleted.
    assert.equal(
      (await h.fetch("/v1/replica/gc/delete", {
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
        body: JSON.stringify({ domain: ws, keys: [FENCE_KEY_A] }),
      })).status,
      403,
    );

    assert.equal(
      (await h.fetch("/v1/replica/gc/delete", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "x-sf-domain": ws,
          "x-sf-source": SOURCE_A,
          "x-sf-base": BASE_A,
          "if-match": etag1,
          "x-sf-pin": formatFencePinHeader(pin2),
          "x-sf-root": ROOT_2,
        },
        body: JSON.stringify({ domain: ws, keys: [`${BASE_A}/missing.bin`] }),
      })).status,
      412,
    );

    const gc404 = await h.fetch("/v1/replica/gc/delete", {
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
      body: JSON.stringify({ domain: ws, keys: [`${BASE_A}/missing.bin`] }),
    });
    assert.equal(gc404.status, 200);
    assert.deepEqual(await gc404.json(), { deleted: [`${BASE_A}/missing.bin`], errors: [] });
  } finally {
    await h.close();
  }
});
