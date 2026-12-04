import test from "node:test";
import assert from "node:assert/strict";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { HUB_JWT_TYPE, hubPublicKey, signHubJwt } from "../src/grants.ts";
import type { Env } from "../src/env.ts";

function b64urlDecode(s: string): Uint8Array {
  const padded = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  return new Uint8Array(Buffer.from(padded, "base64"));
}

test("signHubJwt: signs pure post-quantum ML-DSA-87 monoid-hub+jwt verifiable by hubPublicKey", () => {
  const seed = Buffer.alloc(32, 0x5a).toString("base64url");
  const env = { HUB_SIGNING_MLDSA87_SEED: seed } as unknown as Env;

  const pubB64 = hubPublicKey(env);
  assert.ok(pubB64, "derived public key");
  const pubBytes = b64urlDecode(pubB64!);
  assert.equal(pubBytes.length, 2592, "FIPS 204 ML-DSA-87 raw public key is 2592 bytes");

  const pkSha256 = "a".repeat(64);
  const signed = signHubJwt(env, {
    role: "client",
    sub: "usr_1",
    account: "lin@example.com",
    readOnly: true,
    workspaces: ["ws-1", "ws-2"],
    pk_sha256: pkSha256,
  });
  assert.ok(signed, "signed JWT");
  const parts = signed!.token.split(".");
  assert.equal(parts.length, 3);

  const header = JSON.parse(Buffer.from(b64urlDecode(parts[0]!)).toString("utf8"));
  const payload = JSON.parse(Buffer.from(b64urlDecode(parts[1]!)).toString("utf8"));
  const sigBytes = b64urlDecode(parts[2]!);

  assert.equal(header.alg, "ML-DSA-87");
  assert.equal(header.typ, HUB_JWT_TYPE);
  assert.equal(payload.role, "client");
  assert.equal(payload.sub, "usr_1");
  assert.equal(payload.account, "lin@example.com");
  assert.equal(payload.readOnly, true);
  assert.deepEqual(payload.workspaces, ["ws-1", "ws-2"]);
  assert.equal(payload.pk_sha256, pkSha256);
  assert.equal(payload.exp, signed!.expires_at);
  assert.equal(sigBytes.length, 4627, "FIPS 204 ML-DSA-87 signature is 4627 bytes");

  const verified = ml_dsa87.verify(sigBytes, new TextEncoder().encode(`${parts[0]}.${parts[1]}`), pubBytes);
  assert.equal(verified, true, "ML-DSA-87 signature verifies cleanly");

  // Unset seed returns null cleanly.
  assert.equal(hubPublicKey({} as Env), null);
  assert.equal(
    signHubJwt({} as Env, { role: "client", sub: "u", workspaces: ["w"], pk_sha256: pkSha256 }),
    null,
  );
});
