import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import test from "node:test";
import { verifyMember, verifyMembership } from "../src/mesh/credential.ts";

const b64url = (value: string | Buffer) => Buffer.from(value).toString("base64url");

test("verifyMember and verifyMembership reject monoid-identity+jwt signed with the grant key", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = { ...(publicKey.export({ format: "jwk" }) as { kty: string; crv: string; x: string }), kid: "grant-1", alg: "EdDSA", use: "sig" };
  const keys = { keys: [jwk] };
  const now = Math.floor(Date.now() / 1000);
  const device = "a".repeat(64);
  const head = b64url(JSON.stringify({ alg: "EdDSA", typ: "monoid-identity+jwt", kid: "grant-1" }));
  const body = b64url(
    JSON.stringify({
      iss: "stillfail-cloud",
      aud: "monoid.link",
      sub: "lin",
      name: "Lin",
      picture: "https://example.test/p.png",
      nonce: b64url(randomBytes(32)),
      iat: now,
      exp: now + 120,
      jti: b64url(randomBytes(32)),
    }),
  );
  const sig = sign(null, Buffer.from(`${head}.${body}`), privateKey).toString("base64url");
  const identityJwt = `${head}.${body}.${sig}`;

  assert.throws(() => verifyMember(identityJwt, keys, "ws1", device, []), /not a member's credential/);
  assert.throws(() => verifyMembership(identityJwt, keys, "https://app.monoid.build", device, "ws1"), /not a membership token/);
});
