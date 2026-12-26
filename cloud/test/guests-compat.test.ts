import assert from "node:assert/strict";
import test from "node:test";
import { originList, publicOrigins, shownVersion } from "../src/compat.ts";
import type { Env } from "../src/env.ts";
import { asOrigin, forward, guestOf, guestOrigins, guests, served } from "../src/guests.ts";

test("guests() requires canonical HTTPS origins for origin and beta and rejects malformed or non-string entries", () => {
  const validOrigin = "https://guest.example";
  const validBeta = "https://beta.example";
  const validOrg = "https://org.example";

  const badOrigins: unknown[] = [
    "",
    "https://",
    "http://guest.example",
    `${validOrigin}/`,
    `${validOrigin}?a=1`,
    `${validOrigin}#top`,
    "https://user@guest.example",
    "https://GUEST.EXAMPLE",
    `${validOrigin}:443`,
    123,
  ];
  for (const origin of badOrigins) {
    assert.deepEqual(guests({ GUESTS: JSON.stringify([{ origin }]) }), [], `origin=${String(origin)}`);
  }

  for (const beta of badOrigins) {
    assert.deepEqual(guests({ GUESTS: JSON.stringify([{ origin: validOrigin, beta }]) }), [], `beta=${String(beta)}`);
  }

  const parsed = guests({
    GUESTS: JSON.stringify([
      null,
      "not-an-object",
      { origin: validOrigin },
      { origin: validOrigin, beta: validBeta, org: validOrg },
    ]),
  });
  assert.equal(parsed.length, 2);
  assert.deepEqual(guestOrigins({ GUESTS: JSON.stringify(parsed) }), [validOrigin, validBeta]);
});

test("guestOf() rejects empty origins and served() does not throw on malformed guest config", () => {
  const secret = "s".repeat(40);
  const env = {
    PUBLIC_ORIGIN: "https://app.monoid.build",
    FORWARD_SECRET: secret,
    GUESTS: JSON.stringify([
      { origin: "https://guest.example", beta: "" },
      { origin: "https://" },
    ]),
  } as Env;

  assert.equal(guestOf(env, ""), null);
  assert.equal(guestOf(env, "https://"), null);

  for (const forwardedOrigin of ["", "https://"]) {
    const req = new Request("https://app.monoid.build/v1/me?ok=1", {
      headers: {
        "x-stillfail-forwarded-origin": forwardedOrigin,
        "x-stillfail-forward-secret": secret,
        "x-stillfail-forwarded-for": "198.51.100.4",
      },
    });
    const out = served(req, env);
    assert.equal(out.url, "https://app.monoid.build/v1/me?ok=1");
    assert.equal(out.headers.get("x-stillfail-forwarded-origin"), null);
    assert.equal(out.headers.get("x-stillfail-forward-secret"), null);
    assert.equal(out.headers.get("x-stillfail-forwarded-for"), null);
    assert.equal(out.headers.get("cf-connecting-ip"), null);
  }
});

test("asOrigin() deduplicates aliases, trims RELAY_URL fallback, and ignores blank or non-string Google client fields", () => {
  const guest = "https://app.still.fail";
  const baseEnv = {
    PUBLIC_ORIGIN: "https://app.monoid.build",
    PUBLIC_ORIGIN_ALIASES: "https://app.monoid.build, https://old.example, https://old.example",
    RELAY_URL: "   ",
    GOOGLE_CLIENT_ID: "host-google-id",
    GOOGLE_CLIENT_SECRET: "host-google-secret",
    GUESTS: JSON.stringify([
      { origin: guest, google_client_id: "   ", google_client_secret: "   " },
    ]),
  } as Env;

  const blankClient = asOrigin(baseEnv, guest);
  assert.equal(blankClient.PUBLIC_ORIGIN, guest);
  assert.equal(blankClient.PUBLIC_ORIGIN_ALIASES, "https://app.monoid.build,https://old.example");
  assert.equal(blankClient.RELAY_URL, "https://app.monoid.build");
  assert.equal(blankClient.GOOGLE_CLIENT_ID, "host-google-id");
  assert.equal(blankClient.GOOGLE_CLIENT_SECRET, "host-google-secret");

  const nonStringClient = asOrigin(
    {
      ...baseEnv,
      GUESTS: JSON.stringify([{ origin: guest, google_client_id: 123, google_client_secret: "secret" }]),
    } as Env,
    guest,
  );
  assert.equal(nonStringClient.GOOGLE_CLIENT_ID, "host-google-id");
  assert.equal(nonStringClient.GOOGLE_CLIENT_SECRET, "host-google-secret");

  const paddedClient = asOrigin(
    {
      ...baseEnv,
      RELAY_URL: "  https://relay.example  ",
      GUESTS: JSON.stringify([{ origin: guest, google_client_id: " guest-id ", google_client_secret: " guest-secret " }]),
    } as Env,
    guest,
  );
  assert.equal(paddedClient.RELAY_URL, "https://relay.example");
  assert.equal(paddedClient.GOOGLE_CLIENT_ID, "guest-id");
  assert.equal(paddedClient.GOOGLE_CLIENT_SECRET, "guest-secret");
});

test("forward() trims FORWARD_TO before stripping trailing slashes", async () => {
  const originalFetch = globalThis.fetch;
  let captured: Request | null = null;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    captured = input instanceof Request ? input : new Request(input);
    return new Response("ok", { status: 200 });
  }) as typeof fetch;

  try {
    const res = await forward(
      new Request("https://app.still.fail/v1/me?x=1", {
        headers: { "cf-connecting-ip": "198.51.100.4" },
      }),
      {
        FORWARD_TO: "  https://app.monoid.build///  ",
        FORWARD_SECRET: "s".repeat(40),
      },
    );
    assert.equal(res.status, 200);
    assert.ok(captured);
    assert.equal((captured as Request).url, "https://app.monoid.build/v1/me?x=1");
    assert.equal((captured as Request).headers.get("x-stillfail-forwarded-origin"), "https://app.still.fail");
    assert.equal((captured as Request).headers.get("x-stillfail-forwarded-for"), "198.51.100.4");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("originList() trims primary and deduplicates aliases", () => {
  assert.deepEqual(
    originList(" https://app.example ", "https://app.example, https://old.example"),
    ["https://app.example", "https://old.example"],
  );
  assert.deepEqual(originList("   "), []);
  assert.deepEqual(originList("   ", "https://alias.example"), ["https://alias.example"]);
  assert.deepEqual(
    publicOrigins({ PUBLIC_ORIGIN: " https://app.example ", PUBLIC_ORIGIN_ALIASES: "https://app.example" }),
    ["https://app.example"],
  );
});

test("shownVersion() trims leading spaces before capping length", () => {
  assert.equal(shownVersion(`${" ".repeat(40)}0.1.9230`), "0.1.9230");
  assert.equal(shownVersion(`   ${"a".repeat(40)}bbb`), "a".repeat(40));
  assert.equal(shownVersion(`   ${"a".repeat(39)}   b`), "a".repeat(39));
  assert.equal(shownVersion("  \t\r\n  "), null);
});
