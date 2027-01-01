// Tests for `garden_social` push notifications: formatting, preview hiding, kind filtering,
// deep-link URL validation, fallback URL, and `activePresence` suppression over `/v1/stations/notify`.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { harness, type OutboundRequest } from "./harness.ts";
import { stationKey } from "./fixture.ts";
import { noticeBody, noticeBodyFor, shown, showsOf } from "../src/noticeText.ts";
import { fromB64url, toB64url } from "../src/webpush.ts";

const encoder = new TextEncoder();

async function browser() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  return {
    privateKey: pair.privateKey,
    p256dh: toB64url(new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer)),
    auth: toB64url(crypto.getRandomValues(new Uint8Array(16))),
  };
}

async function hkdf(salt: Uint8Array, ikm: BufferSource, info: string | Uint8Array, bytes: number) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: typeof info === "string" ? encoder.encode(info) : info }, key, bytes * 8));
}

async function decrypt(body: Uint8Array, ua: { privateKey: CryptoKey; p256dh: string; auth: string }): Promise<string> {
  const salt = body.slice(0, 16);
  const idLength = body[20]!;
  const asPublic = body.slice(21, 21 + idLength);
  const sealed = body.slice(21 + idLength);
  const asKey = await crypto.subtle.importKey("raw", asPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = { name: "ECDH", public: asKey };
  const secret = await crypto.subtle.deriveBits(ecdh, ua.privateKey, 256);
  const info = new Uint8Array([...encoder.encode("WebPush: info\0"), ...fromB64url(ua.p256dh), ...asPublic]);
  const ikm = await hkdf(fromB64url(ua.auth), secret, info, 32);
  const cek = await crypto.subtle.importKey("raw", await hkdf(salt, ikm, "Content-Encoding: aes128gcm\0", 16), "AES-GCM", false, ["decrypt"]);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: await hkdf(salt, ikm, "Content-Encoding: nonce\0", 12) }, cek, sealed));
  let end = plain.length - 1;
  while (end >= 0 && plain[end] === 0) end--;
  return new TextDecoder().decode(plain.slice(0, end));
}

async function vapidKeys() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
  return {
    publicKey: toB64url(new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer)),
    privateKey: jwk.d!,
  };
}

test("garden_social respects message preference and preview hiding", () => {
  assert.equal(noticeBody("garden_social", "can you review?", "@lin", "en"), "@lin: can you review?");
  const withPreview = showsOf({ preview: true, kinds: { message: true } });
  const noMessage = showsOf({ preview: true, kinds: { message: false } });
  const noPreview = showsOf({ preview: false, kinds: { message: true } });
  assert.equal(shown(withPreview, "garden_social", "ws1"), true);
  assert.equal(shown(noMessage, "garden_social", "ws1"), false);
  assert.equal(noticeBodyFor(noPreview, "garden_social", "secret text", "@lin", "en"), "New Garden Social mention");
  assert.equal(noticeBodyFor(noPreview, "garden_social", "secret text", "@lin", "zh"), "新的 Garden Social 提及");
});

test("POST /v1/stations/notify delivers garden_social with deep-link URL, fallback, and activePresence suppression", async (t) => {
  const vapid = await vapidKeys();
  const pushes: OutboundRequest[] = [];
  const h = await harness({
    vapid,
    push: (req) => {
      pushes.push(req);
      return { status: 201 };
    },
  });
  t.after(() => h.close());

  const aliceTokens = await h.login("alice");
  const alice = h.as(aliceTokens);
  const ws = ((await (await alice("POST", "/v1/workspaces", { name: "Acme" })).json()) as { id: string }).id;
  const enrollRes = (await (await alice("POST", `/v1/workspaces/${ws}/enrollments`, { name: "Station 1" })).json()) as { token: string };
  const station = await stationKey();
  assert.equal(
    (
      await h.fetch("/v1/stations/enroll", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          token: enrollRes.token,
          station: station.id,
          signature: await station.sign(`stillfail-station-enroll-v1:${h.origin}:${enrollRes.token}:${station.id}`),
        }),
      })
    ).status,
    200,
  );

  const ua = await browser();
  const endpoint = "https://push.example/send/alice-social";
  assert.equal(
    (
      await h.fetch("/v1/push", {
        method: "POST",
        headers: { authorization: `Bearer ${aliceTokens.access_token}`, "content-type": "application/json" },
        body: JSON.stringify({ kind: "web", endpoint, keys: { p256dh: ua.p256dh, auth: ua.auth }, lang: "en" }),
      })
    ).status,
    204,
  );

  const send = async (notices: unknown[]) => {
    const body = JSON.stringify({ notices, workspace: ws });
    const ts = h.now();
    const digest = createHash("sha256").update(body).digest("hex");
    return h.fetch("/v1/stations/notify", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-stillfail-station": station.id,
        "x-stillfail-ts": String(ts),
        "x-stillfail-signature": await station.sign(`stillfail-station-notify-v1:${h.origin}:${station.id}:${ts}:${digest}`),
      },
      body,
    });
  };

  // Valid HTTPS deep-link URL is preserved.
  const r1 = await send([
    {
      to: ["alice@example.test"],
      kind: "garden_social",
      session: "garden-social:notif-1",
      title: "Mention in #eng",
      by: "@maya",
      text: "Check the deploy plan",
      url: "https://monoid.garden/acme/social/posts/p1",
      at: 1790000000000,
    },
  ]);
  assert.equal(r1.status, 200);
  assert.deepEqual(await r1.json(), { sent: 1 });
  const msg1 = JSON.parse(await decrypt(new Uint8Array(pushes[0]!.body), ua)) as Record<string, string>;
  assert.equal(msg1.kind, "garden_social");
  assert.equal(msg1.title, "Mention in #eng");
  assert.equal(msg1.body, "@maya: Check the deploy plan");
  assert.equal(msg1.url, "https://monoid.garden/acme/social/posts/p1");
  assert.equal(msg1.tag, `${ws}/${station.id}/garden-social:notif-1`);

  // Unsafe URL schemes fall back to workspace root.
  const r2 = await send([
    {
      to: ["alice@example.test"],
      kind: "garden_social",
      session: "garden-social:notif-2",
      title: "Ask from @lin",
      by: "@lin",
      text: "Need sign-off",
      url: "javascript:alert(1)",
      at: 1790000001000,
    },
  ]);
  assert.equal(r2.status, 200);
  assert.deepEqual(await r2.json(), { sent: 1 });
  const msg2 = JSON.parse(await decrypt(new Uint8Array(pushes[1]!.body), ua)) as Record<string, string>;
  assert.equal(msg2.url, `/w/${ws}`);

  // Bare relative paths are rejected so they never resolve against Monoid's origin (404).
  const rRel = await send([
    {
      to: ["alice@example.test"],
      kind: "garden_social",
      session: "garden-social:notif-rel",
      title: "Ask from @lin",
      by: "@lin",
      text: "Relative link",
      url: "/acme/social/post/p2",
      at: 1790000001500,
    },
  ]);
  assert.equal(rRel.status, 200);
  assert.deepEqual(await rRel.json(), { sent: 1 });
  const msgRel = JSON.parse(await decrypt(new Uint8Array(pushes[2]!.body), ua)) as Record<string, string>;
  assert.equal(msgRel.url, `/w/${ws}`);

  // Active desktop presence suppresses garden_social push (unless suppressWhenActive is false).
  const desktop = await h.login("alice");
  assert.equal(
    (
      await h.fetch("/v1/presence", {
        method: "POST",
        headers: { authorization: `Bearer ${desktop.access_token}`, "content-type": "application/json" },
        body: JSON.stringify({ focused: true, app: "desktop", workspace: ws, chat: null }),
      })
    ).status,
    204,
  );
  const r3 = await send([
    {
      to: ["alice@example.test"],
      kind: "garden_social",
      session: "garden-social:notif-3",
      title: "Mention in #eng",
      by: "@maya",
      text: "Suppressed while active",
      url: "https://monoid.garden/acme/social/posts/p3",
      at: 1790000002000,
    },
  ]);
  assert.equal(r3.status, 200);
  assert.deepEqual(await r3.json(), { sent: 0 });
});
