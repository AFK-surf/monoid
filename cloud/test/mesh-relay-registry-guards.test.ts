// Mesh relay registration parser guards: canonical decimal IPv4 and port validation,
// IPv6 canonicalization, normalized address deduplication, and printable token checks.
import assert from "node:assert/strict";
import test from "node:test";
import { meshRegistration } from "../src/mesh-relay-registry.ts";

const NODE = "ab".repeat(32);
const TOKEN = "tok_0123456789abcdef";

function reg(overrides: Record<string, unknown> = {}, enroll = true, insecure = false) {
  const base = enroll
    ? { node: NODE, revision: 1, token: TOKEN, address: { id: NODE, addrs: [{ Ip: "127.0.0.1:4567" }] } }
    : { node: NODE, revision: 1, generation: 1, address: { id: NODE, addrs: [{ Ip: "127.0.0.1:4567" }] } };
  return meshRegistration(JSON.stringify({ ...base, ...overrides }), enroll, insecure);
}

test("meshRegistration rejects octal/leading-zero IPv4 addresses and leading-zero ports", () => {
  for (const badIp of [
    "010.0.0.1:4567",
    "00.0.0.1:4567",
    "127.0.0.01:4567",
    "127.0.0.1:00456",
    "127.0.0.1:080",
    "[::1]:01234",
    "[::1]:00080",
  ]) {
    assert.equal(reg({ address: { id: NODE, addrs: [{ Ip: badIp }] } }), null, `expected rejection for ${badIp}`);
  }

  for (const goodIp of ["127.0.0.1:80", "10.0.0.1:4567", "[::1]:80", "[2001:db8::1]:65535"]) {
    const parsed = reg({ address: { id: NODE, addrs: [{ Ip: goodIp }] } });
    assert.deepEqual(parsed?.address.addrs, [{ Ip: goodIp }], `expected acceptance for ${goodIp}`);
  }
});

test("meshRegistration canonicalizes IPv6 socket addresses and deduplicates normalized entries", () => {
  const parsed = reg({
    address: {
      id: NODE,
      addrs: [
        { Ip: "[2001:0DB8::1]:4567" },
        { Ip: "[2001:db8::1]:4567" },
        { Ip: "[0:0:0:0:0:0:0:1]:80" },
        { Relay: "https://relay.example" },
        { Relay: "https://relay.example/" },
        { Ip: "127.0.0.1:4567" },
        { Ip: "127.0.0.1:4567" },
      ],
    },
  });
  assert.ok(parsed);
  assert.deepEqual(parsed.address.addrs, [
    { Ip: "[2001:db8::1]:4567" },
    { Ip: "[::1]:80" },
    { Relay: "https://relay.example" },
    { Ip: "127.0.0.1:4567" },
  ]);
});

test("meshRegistration rejects whitespace or control-character enrollment tokens", () => {
  for (const badToken of [" ".repeat(16), `${"x".repeat(16)}\n`, "token with space!!", `${"x".repeat(15)}\t`, `${"x".repeat(16)}\x00`]) {
    assert.equal(reg({ token: badToken }, true), null, `expected rejection for ${JSON.stringify(badToken)}`);
  }
  assert.equal(reg({ token: "abcDEF0123_-=+/." }, true)?.token, "abcDEF0123_-=+/.");
});

test("meshRegistration rejects non-plain-object JSON values and out-of-range IPv4 octets", () => {
  for (const raw of ["[]", "123", "null", "true", '"str"']) {
    assert.equal(meshRegistration(raw, true, false), null, `expected rejection for ${raw}`);
  }
  assert.equal(reg({ address: [] }), null);
  assert.equal(reg({ address: { id: NODE, addrs: [[]] } }), null);
  assert.equal(reg({ address: { id: NODE, addrs: [{ Ip: "256.0.0.1:4567" }] } }), null);
  assert.equal(reg({ address: { id: NODE, addrs: [{ Ip: "127.0.0.999:4567" }] } }), null);
});
