import assert from "node:assert/strict";
import test from "node:test";
import { orgOrigin } from "../src/compat.ts";
import type { Env } from "../src/env.ts";
import { forward, guests as parseGuests, requestGeo, served } from "../src/guests.ts";
import { harness, type OutboundRequest } from "./harness.ts";

test("organization origins are canonical HTTPS, including guest consoles", () => {
  const origin = "https://app.example.com";
  const valid = "https://org.example.com";
  const parse = (org: unknown) => parseGuests({ GUESTS: JSON.stringify([{ origin, org }]) });
  assert.equal(orgOrigin({ ORG_ORIGIN: ` ${valid} ` }), valid);
  assert.equal(orgOrigin({}), null);
  assert.equal(parse(valid).length, 1);
  assert.equal(parse(undefined).length, 1);
  for (const org of ["", "https://", "http://org.example.com", valid + "/", valid + "?a", "https://user@org.example.com"]) {
    assert.equal(orgOrigin({ ORG_ORIGIN: org }), null);
    assert.deepEqual(parse(org), []);
  }
  assert.deepEqual(parse(123), []);
});

// One cloud answering as the other product too (src/guests.ts): still.fail's accounts in monoid's cloud, still.fail's
// hosts forwarding to it.
const SECRET = "s".repeat(40);
const GUEST = "https://app.still.fail";
const GUEST_BETA = "https://app.youdid.wtf";
const guests = [{ origin: GUEST, beta: GUEST_BETA, google_client_id: "still-fail-google-client", google_client_secret: "still-fail-google-secret" }];
/** Headers as still.fail's Worker forwards a request made on `origin` from `ip`. */
const forwarded = (origin = GUEST, secret = SECRET, ip = "203.0.113.7") => ({ "x-stillfail-forwarded-origin": origin, "x-stillfail-forward-secret": secret, "x-stillfail-forwarded-for": ip });

test("a request a guest forwarded is answered as made on its origin; a wrong secret or an origin not listed is this cloud's own", async () => {
  const h = await harness({ origin: "https://app.monoid.build", guests, forwardSecret: SECRET });
  try {
    const script = async (headers: Record<string, string>) => (await h.fetch("/install.sh", { headers })).text();
    assert.match(await script(forwarded()), /app\.still\.fail/, "the guest's installer joins the guest's origin");
    assert.doesNotMatch(await script(forwarded()), /app\.monoid\.build/);
    assert.match(await script({}), /app\.monoid\.build/);
    assert.match(await script(forwarded(GUEST, "x".repeat(40))), /app\.monoid\.build/, "a wrong secret: as made here");
    assert.match(await script(forwarded("https://elsewhere.example")), /app\.monoid\.build/, "an origin not a guest's: as made here");
    // The test channel's host of the guest: its installer gives the test channel's release.
    assert.match(await script(forwarded(GUEST_BETA)), /STILLFAIL_CHANNEL:-beta/);
  } finally {
    await h.close();
  }
});

test("signing in on a guest's origin goes by its Google client and calls back there, and its tokens are good on this cloud's", async () => {
  const h = await harness({ origin: "https://app.monoid.build", guests, forwardSecret: SECRET });
  try {
    const start = new URLSearchParams({ state: "s".repeat(43), redirect_uri: "http://127.0.0.1:32145/oauth/callback", code_challenge: "c".repeat(43), code_challenge_method: "S256" });
    const asGuest = await h.fetch(`/v1/auth/google/start?${start}`, { redirect: "manual", headers: forwarded() });
    assert.equal(asGuest.status, 302, "no move to this cloud's own origin");
    const google = new URL(asGuest.headers.get("location")!);
    assert.equal(google.searchParams.get("client_id"), "still-fail-google-client");
    assert.equal(google.searchParams.get("redirect_uri"), `${GUEST}/v1/auth/google/callback`);
    const own = new URL((await h.fetch(`/v1/auth/google/start?${new URLSearchParams({ ...Object.fromEntries(start), state: "t".repeat(43) })}`, { redirect: "manual" })).headers.get("location")!);
    assert.equal(own.searchParams.get("client_id"), "test-google-client");
    assert.equal(own.searchParams.get("redirect_uri"), "https://app.monoid.build/v1/auth/google/callback");

    // A device's sign-in started on the guest's origin is finished on it.
    const device = await h.fetch("/v1/auth/device", { method: "POST", headers: { "content-type": "application/json", ...forwarded() }, body: JSON.stringify({ id: "d".repeat(43), code_challenge: "e".repeat(43), name: "a laptop" }) });
    assert.equal(((await device.json()) as { verification_uri: string }).verification_uri, `${GUEST}/v1/auth/device/${"d".repeat(43)}`);

    // Signed in here, the account's token is good with the guest's origin too (one cloud's accounts).
    const tokens = await h.login();
    const me = await h.fetch("/v1/me", { headers: { authorization: `Bearer ${tokens.access_token}`, ...forwarded() } });
    assert.equal(me.status, 200);
  } finally {
    await h.close();
  }
});

test("an enrollment's command is its product's: monoid's on monoid's cloud, still.fail's on a guest's origin", async () => {
  const h = await harness({ origin: "https://app.monoid.build", guests, forwardSecret: SECRET });
  try {
    const tokens = await h.login("alice");
    const auth = { "content-type": "application/json", authorization: `Bearer ${tokens.access_token}` };
    const made = async (path: string, headers: Record<string, string> = {}) => (await (await h.fetch(path, { method: "POST", headers: { ...auth, ...headers }, body: JSON.stringify({ name: "tokyo" }) })).json()) as { token: string; command: string };
    const own = (await (await h.fetch("/v1/workspaces", { method: "POST", headers: auth, body: JSON.stringify({ name: "Own" }) })).json()) as { id: string };
    for (const path of [`/v1/workspaces/${own.id}/enrollments`, `/v1/workspaces/${own.id}/rigs/enrollments`]) {
      const enrollment = await made(path);
      assert.equal(enrollment.command, `monoid station enroll https://app.monoid.build ${enrollment.token}`, path);
    }
    const theirs = (await (await h.fetch("/v1/workspaces", { method: "POST", headers: { ...auth, ...forwarded() }, body: JSON.stringify({ name: "Theirs" }) })).json()) as { id: string };
    const enrollment = await made(`/v1/workspaces/${theirs.id}/enrollments`, forwarded());
    assert.equal(enrollment.command, `stillfail station enroll ${GUEST} ${enrollment.token}`);
  } finally {
    await h.close();
  }
});

test("devices and stations asking on a guest's origin are handed this cloud's own relay, matching the stations' state frames", async () => {
  const HOST = "https://app.monoid.build";
  const HK = "https://47.76.247.168";
  const h = await harness({
    origin: HOST,
    guests,
    forwardSecret: SECRET,
    relayUrls: HK,
    relayNames: { [HOST]: "Cloudflare", [HK]: "香港" },
  });
  try {
    const tokens = await h.login("alice");
    await (await h.object("DIRECTORY", "primary")).setBeta(tokens.subject, true);
    const auth = { authorization: `Bearer ${tokens.access_token}` };
    const created = (await (await h.fetch("/v1/workspaces", { method: "POST", headers: { "content-type": "application/json", ...auth, ...forwarded() }, body: JSON.stringify({ name: "Exampleorg" }) })).json()) as { id: string };

    // Both the guest's stable and beta origins hand devices this cloud's Cloudflare relay (not the guest's unforwarded one).
    for (const guestOrigin of [GUEST, GUEST_BETA]) {
      const me = (await (await h.fetch("/v1/me", { headers: { ...auth, ...forwarded(guestOrigin) } })).json()) as any;
      assert.equal(me.relay_url, HOST);
      assert.deepEqual(me.relay_urls, [HOST, HK]);
      assert.deepEqual(me.relay_names, { [HOST]: "Cloudflare", [HK]: "香港" });
    }

    // A station enrolling and connecting through the guest's origin keeps its guest origin, while its relay matches devices'.
    const enrollment = (await (await h.fetch(`/v1/workspaces/${created.id}/enrollments`, { method: "POST", headers: { "content-type": "application/json", ...auth, ...forwarded() }, body: JSON.stringify({ name: "tokyo" }) })).json()) as { token: string; command: string };
    assert.match(enrollment.command, /https:\/\/app\.still\.fail/, "enrollment command stays on the guest's origin");

    const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");
    const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const stationId = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
    const sign = async (msg: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(msg)));

    const enrolled = (await (
      await h.fetch("/v1/stations/enroll", {
        method: "POST",
        headers: { "content-type": "application/json", ...forwarded() },
        body: JSON.stringify({ token: enrollment.token, station: stationId, signature: await sign(`stillfail-station-enroll-v1:${GUEST}:${enrollment.token}:${stationId}`), version: "0.1.9230" }),
      })
    ).json()) as any;
    assert.equal(enrolled.relay_url, HOST);
    assert.deepEqual(enrolled.relay_urls, [HOST, HK]);

    const ts = h.now();
    const presence = await h.fetch("/v1/stations/connect", {
      headers: {
        upgrade: "websocket",
        "x-stillfail-station": stationId,
        "x-stillfail-ts": String(ts),
        "x-stillfail-signature": await sign(`stillfail-station-connect-v1:${GUEST}:${stationId}:${ts}`),
        ...forwarded(),
      },
    });
    assert.equal(presence.status, 101);
    const frames: any[] = [];
    presence.webSocket!.accept();
    presence.webSocket!.addEventListener("message", (ev) => {
      if (typeof ev.data === "string" && ev.data !== "pong") frames.push(JSON.parse(ev.data));
    });
    await h.heard(presence.webSocket!);
    assert.equal(frames[0]?.origin, GUEST, "station stays on the guest's origin");
    assert.equal(frames[0]?.relay_url, HOST);
    assert.deepEqual(frames[0]?.relay_urls, [HOST, HK]);
    assert.deepEqual(frames[0]?.stillfail_relays, [HOST, HK]);

    // A member's workspace credential request on the guest's origin also names the same relay.
    const devPair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const devId = hex((await crypto.subtle.exportKey("raw", devPair.publicKey)) as ArrayBuffer);
    const cred = (await (
      await h.fetch(`/v1/workspaces/${created.id}/credential`, {
        method: "POST",
        headers: { "content-type": "application/json", ...auth, ...forwarded() },
        body: JSON.stringify({ device: devId }),
      })
    ).json()) as any;
    assert.equal(cred.relay_url, HOST);
    assert.deepEqual(cred.relay_urls, [HOST, HK]);
  } finally {
    await h.close();
  }
});

test("a cloud that moved forwards what reaches it, saying its origin and client, but keeps answering its releases", async () => {
  const got: OutboundRequest[] = [];
  const h = await harness({
    forwardTo: "https://app.monoid.build",
    forwardSecret: SECRET,
    push: (request) => {
      got.push(request);
      return { status: 200, body: JSON.stringify({ there: true }) };
    },
  });
  try {
    const answer = await h.fetch("/v1/me?x=1", { headers: { authorization: "Bearer abc", "cf-connecting-ip": "198.51.100.4" } });
    assert.deepEqual(await answer.json(), { there: true });
    assert.equal(got.length, 1);
    assert.equal(got[0]!.url, "https://app.monoid.build/v1/me?x=1");
    assert.equal(got[0]!.headers["x-stillfail-forwarded-origin"], h.origin);
    assert.equal(got[0]!.headers["x-stillfail-forward-secret"], SECRET);
    assert.equal(got[0]!.headers["x-stillfail-forwarded-for"], "198.51.100.4");
    assert.equal(got[0]!.headers.authorization, "Bearer abc");
    // Its releases are its own bucket's: asked here, not there.
    assert.equal((await h.fetch("/releases/android/latest.json")).status, 404);
    assert.equal(got.length, 1);
  } finally {
    await h.close();
  }
});

test("the API says HSTS to a request that came over HTTPS, forwarded or answered here, but never over HTTP nor on a socket's opening", async () => {
  const hsts = (answer: { headers: { get(name: string): string | null } }) => answer.headers.get("strict-transport-security");
  const moved = await harness({ forwardTo: "https://app.monoid.build", forwardSecret: SECRET, push: () => ({ status: 200, body: "{}" }) });
  try {
    const there = await moved.fetch("/v1/me");
    assert.equal(there.status, 200);
    assert.equal(hsts(there), "max-age=31536000");
    await there.body?.cancel();
    const plain = await moved.mf.dispatchFetch(moved.origin.replace("https:", "http:") + "/v1/me");
    assert.equal(hsts(plain), null);
    await plain.body?.cancel();
  } finally {
    await moved.close();
  }
  // What it was forwarded to said HSTS already: kept as it said it over HTTPS, never said over HTTP (RFC 6797 §7.2).
  const pinned = await harness({ forwardTo: "https://app.monoid.build", forwardSecret: SECRET, push: () => ({ status: 200, body: "{}", headers: { "strict-transport-security": "max-age=60" } }) });
  try {
    const there = await pinned.fetch("/v1/me");
    assert.equal(hsts(there), "max-age=60");
    await there.body?.cancel();
    const plain = await pinned.mf.dispatchFetch(pinned.origin.replace("https:", "http:") + "/v1/me");
    assert.equal(plain.status, 200);
    assert.equal(hsts(plain), null);
    await plain.body?.cancel();
  } finally {
    await pinned.close();
  }
  const h = await harness();
  try {
    const own = await h.fetch("/v1/me");
    assert.equal(own.status, 401);
    assert.equal(hsts(own), "max-age=31536000");
    await own.body?.cancel();
    // (answered here too: an origin this cloud is not served on)
    const plain = await h.mf.dispatchFetch(h.origin.replace("https:", "http:") + "/v1/me");
    assert.equal(plain.status, 421);
    assert.equal(hsts(plain), null);
    await plain.body?.cancel();
    const tokens = await h.login("alice");
    const socket = await h.fetch("/v1/events", { headers: { upgrade: "websocket", "sec-websocket-protocol": `stillfail-events, stillfail-token.${tokens.access_token}` } });
    assert.equal(socket.status, 101);
    assert.equal(hsts(socket), null);
    socket.webSocket!.accept();
    socket.webSocket!.close();
  } finally {
    await h.close();
  }
});

test("a forwarded organization origin is rejected without the enterprise plugin while public sign-in stays on the guest host", async () => {
  const org = "https://org.still.fail";
  const h = await harness({ origin: "https://app.monoid.build", guests: guests.map((g) => ({ ...g, org })), forwardSecret: SECRET });
  try {
    const start = new URLSearchParams({ state: "o".repeat(43), redirect_uri: org + "/auth/callback", code_challenge: "c".repeat(43), code_challenge_method: "S256" });
    const path = "/v1/auth/google/start?" + start;
    const begin = await h.fetch(path, { redirect: "manual", headers: forwarded(org) });
    assert.equal(begin.status, 421);
    assert.deepEqual(await begin.json(), { error: "invalid_origin" });
    const google = await h.fetch(path, { redirect: "manual", headers: forwarded() });
    assert.equal(google.status, 302);
    assert.equal(new URL(google.headers.get("location")!).searchParams.get("redirect_uri"), GUEST + "/v1/auth/google/callback");
  } finally {
    await h.close();
  }
});

test("a forwarded request's location is the client's it says under the secret, else the receiving edge's; the headers never pass on", async () => {
  const secret = "s".repeat(32);
  const env = { FORWARD_SECRET: secret, GUESTS: JSON.stringify([{ origin: "https://guest.example" }]) } as Env;
  const from = (headers: Record<string, string>, cf?: { country?: string; regionCode?: string }) =>
    Object.assign(new Request("https://cloud.example/v1/me", { headers }), { cf });
  const said = { "x-stillfail-forwarded-origin": "https://guest.example", "x-stillfail-forwarded-country": "NZ", "x-stillfail-forwarded-region": "AUK" };
  const trusted = served(from({ ...said, "x-stillfail-forward-secret": secret }, { country: "US", regionCode: "CA" }), env);
  assert.deepEqual(requestGeo(trusted), { country: "NZ", regionCode: "AUK" });
  const untrusted = served(from({ ...said, "x-stillfail-forward-secret": "wrong" }, { country: "US", regionCode: "CA" }), env);
  assert.deepEqual(requestGeo(untrusted), { country: "US", regionCode: "CA" });
  for (const request of [trusted, untrusted]) {
    for (const name of [...Object.keys(said), "x-stillfail-forward-secret"]) assert.equal(request.headers.has(name), false, name);
  }
  // No edge metadata: the edge's headers, else unknown.
  assert.deepEqual(requestGeo(from({ "cf-ipcountry": "DE", "cf-region-code": "BE" })), { country: "DE", regionCode: "BE" });
  assert.deepEqual(requestGeo(from({})), { country: null, regionCode: null });
  // A request with no forwarding header is passed on as it is.
  const plain = from({});
  assert.equal(served(plain, env), plain);
  // Forwarding says no location unless asked, and then the one the edge gave this request: never one the client sent.
  const sent: Request[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (request: Request) => (sent.push(request), new Response("{}"))) as typeof fetch;
  const to = { FORWARD_TO: "https://host.example", FORWARD_SECRET: secret };
  const spoofed = { "x-stillfail-forwarded-country": "CN", "x-stillfail-forwarded-region": "09" };
  try {
    await forward(from(spoofed, { country: "FR", regionCode: "IDF" }), to);
    await forward(from(spoofed, { country: "FR", regionCode: "IDF" }), to, { geo: true });
    await forward(from(spoofed), to, { geo: true });
  } finally {
    globalThis.fetch = realFetch;
  }
  const located = (i: number) => [sent[i]!.headers.get("x-stillfail-forwarded-country"), sent[i]!.headers.get("x-stillfail-forwarded-region")];
  assert.deepEqual(located(0), [null, null]);
  assert.deepEqual(located(1), ["FR", "IDF"]);
  assert.deepEqual(located(2), [null, null]);
});
