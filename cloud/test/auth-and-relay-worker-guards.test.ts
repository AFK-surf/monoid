// Regression tests for auth.ts stream cancellation, large b64url encoding, RFC 9110 JSON Content-Type matching,
// and relay-worker.ts non-101 upstream body cleanup.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { b64url, googleIdentity, provider, readJsonSized, readTextSized } from "../src/auth.ts";
import type { Env } from "../src/env.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { shortCircuit: true, url: "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }" };
    }
    if (specifier === "@cloudflare/containers") {
      return { shortCircuit: true, url: "data:text/javascript,export class Container { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }" };
    }
    return nextResolve(specifier, context);
  },
});

const { default: relayWorker } = await import("../src/relay-worker.ts");

test("b64url encodes buffers larger than V8 call-stack argument limits without RangeError", () => {
  const size = 200_000;
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 31 + 7) & 0xff;
  const encoded = b64url(bytes);
  assert.equal(/^[A-Za-z0-9_-]+$/.test(encoded), true);
  const decoded = Buffer.from(encoded, "base64url");
  assert.equal(decoded.length, size);
  assert.equal(Buffer.compare(decoded, Buffer.from(bytes)), 0);
});

test("readJsonSized accepts RFC 9110 case-insensitive and OWS-padded application/json headers, and readTextSized ignores cancel errors on oversized bodies", async () => {
  for (const contentType of [
    "Application/JSON",
    "APPLICATION/JSON; charset=utf-8",
    "application/json ; charset=utf-8",
  ]) {
    const req = new Request("https://relay.example/v1/workspaces", {
      method: "POST",
      headers: { "content-type": contentType },
      body: JSON.stringify({ name: "Home" }),
    });
    const parsed = await readJsonSized(req);
    assert.deepEqual(parsed.data, { name: "Home" });
  }

  let cancelCalled = false;
  const oversized = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        controller.enqueue(new Uint8Array(1024).fill(65));
      },
      cancel() {
        cancelCalled = true;
        return Promise.reject(new Error("stream_transport_reset"));
      },
    },
    { highWaterMark: 0 },
  );
  const req = new Request("https://relay.example/v1/upload", {
    method: "POST",
    body: oversized,
    duplex: "half",
  } as RequestInit);
  await assert.rejects(() => readTextSized(req, 512), /body_too_large/);
  assert.equal(cancelCalled, true);
});

test("provider discovery and googleIdentity cancel unread response bodies when upstream returns non-2xx", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let discoveryCancelled = false;
  let tokenCancelled = false;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === "https://idp-cancel.example.test/.well-known/openid-configuration") {
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode("upstream error"));
          },
          cancel() {
            discoveryCancelled = true;
          },
        }),
        { status: 503 },
      );
    }
    if (url === "https://oauth2.googleapis.com/token") {
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('{"error":"invalid_grant"}'));
          },
          cancel() {
            tokenCancelled = true;
          },
        }),
        { status: 400 },
      );
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  await assert.rejects(
    () => provider({ OIDC_ISSUER: "https://idp-cancel.example.test" } as Env),
    /oidc_discovery_failed/,
  );
  assert.equal(discoveryCancelled, true);

  await assert.rejects(
    () =>
      googleIdentity(
        { GOOGLE_CLIENT_ID: "cid", GOOGLE_CLIENT_SECRET: "sec", PUBLIC_ORIGIN: "https://relay.example" } as Env,
        "bad-code",
        "verifier",
        "nonce",
      ),
    /google_exchange_failed/,
  );
  assert.equal(tokenCancelled, true);
});

test("relay-worker cancels unread container response body when /relay returns non-101 status", async () => {
  let relayBodyCancelled = false;
  const env = {
    PUBLIC_ORIGIN: "https://relay.example",
    RELAY_BUDGET: {
      getByName() {
        return {
          async admit() {
            return null;
          },
        };
      },
    },
    RELAY: {
      getByName() {
        return {
          async fetch() {
            return new Response(
              new ReadableStream({
                start(c) {
                  c.enqueue(new TextEncoder().encode("unauthorized relay token"));
                },
                cancel() {
                  relayBodyCancelled = true;
                },
              }),
              { status: 401 },
            );
          },
        };
      },
    },
  };

  const res = await relayWorker.fetch(
    new Request("https://relay.example/relay", {
      headers: { upgrade: "websocket", "sec-websocket-protocol": "iroh-relay" },
    }),
    env as never,
  );
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { error: "relay_unavailable" });
  assert.equal(relayBodyCancelled, true);
});
