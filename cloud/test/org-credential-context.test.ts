// Enterprise credential device-context passthrough, trusted cf-connecting-ip, no_dl/no_download claim,
// and NO_ENTERPRISE zero-leak verification on POST /v1/workspaces/:id/credential.
import assert from "node:assert/strict";
import test from "node:test";
import { decodeJwt, importJWK, jwtVerify } from "jose";
import type { Tokens } from "../src/auth.ts";
import { harness } from "./harness.ts";

type Cloud = Awaited<ReturnType<typeof harness>>;

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function ed25519Key() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (message: string) => hex(await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, new TextEncoder().encode(message)));
  return { id, sign };
}

async function signIn(h: Cloud, sub: string, email: string, name: string): Promise<Tokens> {
  const flow = await h.begin(sub);
  Object.assign(h.codes.get(flow.googleCode)!, { claims: { email, name } });
  const answer = await h.exchange(flow, (await h.complete(flow)).code);
  assert.equal(answer.status, 200);
  return (await answer.json()) as Tokens;
}

test("NO_ENTERPRISE /credential returns zero extra keys and JWT omits no_dl", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const lin = await signIn(h, "lin", "lin@example.com", "Lin");
  const ws = ((await (await h.as(lin)("POST", "/v1/workspaces", { name: "Example" })).json()) as { id: string }).id;
  const device = "ab".repeat(32);

  const res = await h.as(lin)("POST", `/v1/workspaces/${ws}/credential`, { device, kind: "app", label: "Lin Mac" });
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal("no_download" in body, false, "NO_ENTERPRISE response must not contain no_download");
  assert.deepEqual(
    Object.keys(body).sort(),
    ["credential", "expires_at", "issued_at", "relay_entries", "relay_entry_targets", "relay_names", "relay_token", "relay_token_expires_at", "relay_url", "relay_urls"],
  );
  const claims = decodeJwt(body.credential as string) as Record<string, unknown>;
  assert.equal("no_dl" in claims, false, "NO_ENTERPRISE JWT must not contain no_dl");
  assert.deepEqual(
    Object.keys(claims).sort(),
    ["device", "email", "exp", "iat", "iss", "name", "role", "sid", "sub", "ws"],
  );
});

test("enterprise checkCredentialAllowed receives verified base, kind, label, and cf-connecting-ip (never x-forwarded-for)", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const lin = await signIn(h, "lin", "lin@example.com", "Lin");
  const ws = ((await (await h.as(lin)("POST", "/v1/workspaces", { name: "Org WS" })).json()) as { id: string }).id;
  const dir = await h.object("DIRECTORY", "primary");

  // 1. Verified base + kind + label + cf-connecting-ip (trimmed; spoofed x-forwarded-for ignored).
  const baseKey = await ed25519Key();
  const device1 = (await ed25519Key()).id;
  const proof1 = await baseKey.sign(`stillfail-lock-endpoint/1\0${ws}\0${device1}`);
  await dir.takeCredentialChecks();
  const res1 = await h.fetch(`/v1/workspaces/${ws}/credential`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${lin.access_token}`,
      "content-type": "application/json",
      "cf-connecting-ip": "  203.0.113.42  ",
      "x-forwarded-for": "198.51.100.99",
    },
    body: JSON.stringify({ device: device1, base: baseKey.id, proof: proof1, kind: "app", label: "Lin Laptop" }),
  });
  assert.equal(res1.status, 200);
  const checks1 = await dir.takeCredentialChecks();
  assert.equal(checks1.length, 1);
  assert.equal(checks1[0]!.sub, lin.subject);
  assert.equal(checks1[0]!.workspace, ws);
  assert.deepEqual(checks1[0]!.ctx, {
    device: device1,
    base: baseKey.id,
    kind: "app",
    label: "Lin Laptop",
    ip: "203.0.113.42",
  });

  // 2. Without base and without explicit cf-connecting-ip (spoofed x-forwarded-for only):
  // base is undefined and x-forwarded-for is never trusted (Miniflare sets cf-connecting-ip to 127.0.0.1).
  const device2 = (await ed25519Key()).id;
  const res2 = await h.fetch(`/v1/workspaces/${ws}/credential`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${lin.access_token}`,
      "content-type": "application/json",
      "x-forwarded-for": "198.51.100.99",
    },
    body: JSON.stringify({ device: device2, kind: "web", label: "Browser" }),
  });
  assert.equal(res2.status, 200);
  const checks2 = await dir.takeCredentialChecks();
  assert.equal(checks2.length, 1);
  assert.equal(checks2[0]!.ctx?.device, device2);
  assert.equal(checks2[0]!.ctx?.base, undefined);
  assert.equal(checks2[0]!.ctx?.kind, "web");
  assert.equal(checks2[0]!.ctx?.label, "Browser");
  assert.notEqual(checks2[0]!.ctx?.ip, "198.51.100.99");

  // 2b. Blank/whitespace-only cf-connecting-ip normalizes to undefined (bypass Miniflare HTTP proxy default).
  const device2b = (await ed25519Key()).id;
  const res2b = await h.fetchWorker("api", `${h.origin}/v1/workspaces/${ws}/credential`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${lin.access_token}`,
      "content-type": "application/json",
      "cf-connecting-ip": "   ",
      "x-forwarded-for": "198.51.100.99",
    },
    body: JSON.stringify({ device: device2b, kind: "web", label: "Blank IP" }),
  });
  assert.equal(res2b.status, 200);
  const checks2b = await dir.takeCredentialChecks();
  assert.equal(checks2b.length, 1);
  assert.equal(checks2b[0]!.ctx?.ip, undefined);

  // 3. Invalid proof is rejected 400 before calling checkCredentialAllowed.
  const device3 = (await ed25519Key()).id;
  const res3 = await h.fetch(`/v1/workspaces/${ws}/credential`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${lin.access_token}`,
      "content-type": "application/json",
      "cf-connecting-ip": "203.0.113.42",
    },
    body: JSON.stringify({ device: device3, base: baseKey.id, proof: await baseKey.sign("wrong-message"), kind: "app" }),
  });
  assert.equal(res3.status, 400);
  assert.deepEqual(await dir.takeCredentialChecks(), []);
});

test("enterprise checkCredentialAllowed DirectoryError(403) denies credential issuance", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const lin = await signIn(h, "lin", "lin@example.com", "Lin");
  const ws = ((await (await h.as(lin)("POST", "/v1/workspaces", { name: "Org WS" })).json()) as { id: string }).id;
  const dir = await h.object("DIRECTORY", "primary");

  await dir.setCredentialPolicy({ error: "forbidden" });
  const res = await h.as(lin)("POST", `/v1/workspaces/${ws}/credential`, { device: "cd".repeat(32), kind: "app" });
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: "forbidden" });
});

test("enterprise checkCredentialAllowed expiresAt and noDownload=true emit JWT no_dl and response no_download", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const lin = await signIn(h, "lin", "lin@example.com", "Lin");
  const ws = ((await (await h.as(lin)("POST", "/v1/workspaces", { name: "Org WS" })).json()) as { id: string }).id;
  const dir = await h.object("DIRECTORY", "primary");
  const baselineRes = await h.as(lin)("POST", `/v1/workspaces/${ws}/credential`, { device: "ef".repeat(32), kind: "app" });
  assert.equal(baselineRes.status, 200);
  const baseline = (await baselineRes.json()) as { issued_at: number };
  const customExp = baseline.issued_at + 3600;

  await dir.setCredentialPolicy({ role: "member", expiresAt: customExp, noDownload: true });
  const res = await h.as(lin)("POST", `/v1/workspaces/${ws}/credential`, { device: "ef".repeat(32), kind: "app" });
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.deepEqual(
    Object.keys(body).sort(),
    ["credential", "expires_at", "issued_at", "no_download", "relay_entries", "relay_entry_targets", "relay_names", "relay_token", "relay_token_expires_at", "relay_url", "relay_urls"],
  );
  assert.equal(body.no_download, true);
  assert.equal(body.expires_at, customExp);

  const pub = await importJWK(h.grantPublicJwk, "EdDSA");
  const { payload } = await jwtVerify(body.credential as string, pub, { issuer: "stillfail-cloud" });
  assert.equal(payload.no_dl, true);
  assert.equal(payload.role, "member");
  assert.equal(payload.exp, customExp);

  // When noDownload is false, neither no_download nor no_dl is emitted and response keys match NO_ENTERPRISE.
  await dir.setCredentialPolicy({ role: "member", expiresAt: customExp, noDownload: false });
  const res2 = await h.as(lin)("POST", `/v1/workspaces/${ws}/credential`, { device: "ef".repeat(32), kind: "app" });
  assert.equal(res2.status, 200);
  const body2 = (await res2.json()) as Record<string, unknown>;
  assert.deepEqual(
    Object.keys(body2).sort(),
    ["credential", "expires_at", "issued_at", "relay_entries", "relay_entry_targets", "relay_names", "relay_token", "relay_token_expires_at", "relay_url", "relay_urls"],
  );
  assert.equal("no_download" in body2, false);
  const claims2 = decodeJwt(body2.credential as string) as Record<string, unknown>;
  assert.equal("no_dl" in claims2, false);
  assert.equal(claims2.exp, customExp);
});
