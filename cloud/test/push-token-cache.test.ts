import assert from "node:assert/strict";
import test from "node:test";
import { exportPKCS8, generateKeyPair, jwtVerify } from "jose";
import { apnsActivity, apnsPush, type ApnsKey } from "../src/apns.ts";
import { fcmPush, fcmPushAny } from "../src/fcm.ts";
import { accessToken, dropToken } from "../src/google.ts";
import { fromB64url, toB64url, vapidAuthorization, webPush, type Vapid } from "../src/webpush.ts";

const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";

async function makeVapid(subject = "mailto:ops@example.test"): Promise<Vapid> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pub = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
  return { publicKey: toB64url(pub), privateKey: jwk.d!, subject };
}

function decodeJwtPayload(authHeader: string): Record<string, unknown> {
  const match = /^vapid t=([^,]+), k=/.exec(authHeader);
  assert.ok(match, `unexpected VAPID header: ${authHeader}`);
  const [, payload] = match[1]!.split(".");
  assert.ok(payload);
  return JSON.parse(new TextDecoder().decode(fromB64url(payload))) as Record<string, unknown>;
}

async function makeWebSubscription() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const pub = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  return {
    endpoint: "https://webpush.example/send/sub-1",
    p256dh: toB64url(pub),
    auth: toB64url(crypto.getRandomValues(new Uint8Array(16))),
  };
}

test("vapidAuthorization evicts rejected importKey promises and isolates cache by subject and privateKey", async (t) => {
  const vapidA = await makeVapid("mailto:one@example.test");
  const vapidB = await makeVapid("mailto:one@example.test");
  const now = 1_700_000_000;

  // 1. A failed importKey must not poison the isolate signingKeys cache forever.
  let failOnce = true;
  const realImportKey = crypto.subtle.importKey.bind(crypto.subtle);
  t.mock.method(crypto.subtle, "importKey", (...args: Parameters<SubtleCrypto["importKey"]>) => {
    if (failOnce && args[0] === "jwk") {
      failOnce = false;
      return Promise.reject(new Error("transient import failure"));
    }
    return realImportKey(...args);
  });

  await assert.rejects(
    () => vapidAuthorization(vapidA, "https://push-evict.example/send/1", now),
    /transient import failure/,
  );
  const recovered = await vapidAuthorization(vapidA, "https://push-evict.example/send/1", now);
  assert.equal(decodeJwtPayload(recovered).sub, "mailto:one@example.test");

  // 2. Changing subject for the same publicKey + origin must produce a JWT with the new sub claim.
  const otherSub = await vapidAuthorization(
    { ...vapidA, subject: "mailto:two@example.test" },
    "https://push-evict.example/send/1",
    now + 10,
  );
  assert.equal(decodeJwtPayload(otherSub).sub, "mailto:two@example.test");

  // 3. A mismatched privateKey under the same publicKey must not reuse the cached key or token.
  const mismatchedPriv: Vapid = { ...vapidA, privateKey: vapidB.privateKey };
  await vapidAuthorization(vapidA, "https://push-priv.example/send/1", now);
  await assert.rejects(
    () => vapidAuthorization(mismatchedPriv, "https://push-priv.example/send/1", now + 10),
    /Invalid keyData/i,
  );
  // And the rejected mismatched import must not disrupt the valid key pair.
  const validAgain = await vapidAuthorization(vapidA, "https://push-priv.example/send/1", now + 20);
  assert.equal(decodeJwtPayload(validAgain).sub, "mailto:one@example.test");
});

test("apnsPush isolates provider tokens by teamId and PEM and evicts the matching full-key entry on InvalidProviderToken", async (t) => {
  const pairA = await generateKeyPair("ES256", { extractable: true });
  const pairB = await generateKeyPair("ES256", { extractable: true });
  const pemA = await exportPKCS8(pairA.privateKey);
  const pemB = await exportPKCS8(pairB.privateKey);

  const auths: string[] = [];
  let rejectNext = false;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    auths.push(new Headers(init.headers).get("authorization") ?? "");
    if (rejectNext) {
      rejectNext = false;
      return Response.json({ reason: "InvalidProviderToken" }, { status: 403 });
    }
    return new Response(null, { status: 200 });
  });

  const token = "aa".repeat(32);
  const keyA: ApnsKey = { keyId: "SHAREDKEY1", teamId: "TEAM_A", key: pemA, topic: "app.a" };
  const keyDiffTeam: ApnsKey = { keyId: "SHAREDKEY1", teamId: "TEAM_B", key: pemA, topic: "app.b" };
  const keyDiffPem: ApnsKey = { keyId: "SHAREDKEY1", teamId: "TEAM_A", key: pemB, topic: "app.c" };

  assert.equal(await apnsPush(keyA, token, false, { title: "1" }), "sent");
  assert.equal(await apnsPush(keyDiffTeam, token, false, { title: "2" }), "sent");
  assert.equal(await apnsPush(keyDiffPem, token, false, { title: "3" }), "sent");
  assert.equal(auths.length, 3);

  const verify = async (header: string, pub: CryptoKey, issuer: string) => {
    const res = await jwtVerify(header.replace(/^bearer /i, ""), pub, { algorithms: ["ES256"], issuer });
    assert.equal(res.protectedHeader.kid, "SHAREDKEY1");
  };
  await verify(auths[0]!, pairA.publicKey, "TEAM_A");
  await verify(auths[1]!, pairA.publicKey, "TEAM_B");
  await verify(auths[2]!, pairB.publicKey, "TEAM_A");

  // Evicting keyDiffPem on InvalidProviderToken retries and refreshes without disturbing keyA.
  rejectNext = true;
  assert.equal(await apnsPush(keyDiffPem, token, false, { title: "4" }), "sent");
  assert.equal(auths.length, 5);
  assert.notEqual(auths[4], auths[2]);
  await verify(auths[4]!, pairB.publicKey, "TEAM_A");

  // Re-sending to keyA reuses its exact cached JWT, proving keyDiffPem eviction left keyA intact.
  assert.equal(await apnsPush(keyA, token, false, { title: "5" }), "sent");
  assert.equal(auths.length, 6);
  assert.equal(auths[5], auths[0]);
});

test("apnsActivity omits apns-expiration when neither dismissal-date nor stale-date is set", async (t) => {
  const privateKey = await exportPKCS8((await generateKeyPair("ES256", { extractable: true })).privateKey);
  const key: ApnsKey = { keyId: "ACTEXP01", teamId: "TEAM_ACT", key: privateKey, topic: "fail.still.iphone" };
  const seenHeaders: Headers[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    seenHeaders.push(new Headers(init.headers));
    return new Response(null, { status: 200 });
  });

  const base = {
    token: "bb".repeat(32),
    app: "fail.still.iphone",
    sandbox: false,
    urgent: false,
  };
  assert.equal(
    await apnsActivity(key, {
      ...base,
      aps: { timestamp: 1_700_000_000, event: "update", "content-state": { rows: [], version: 1 } },
    }),
    "sent",
  );
  assert.equal(seenHeaders[0]!.has("apns-expiration"), false);

  assert.equal(
    await apnsActivity(key, {
      ...base,
      aps: { timestamp: 1_700_000_000, event: "update", "content-state": { rows: [], version: 2 }, "stale-date": 1_700_000_600 },
    }),
    "sent",
  );
  assert.equal(seenHeaders[1]!.get("apns-expiration"), "1700000600");

  assert.equal(
    await apnsActivity(key, {
      ...base,
      aps: {
        timestamp: 1_700_000_000,
        event: "end",
        "content-state": { rows: [], version: 3 },
        "stale-date": 1_700_000_600,
        "dismissal-date": 1_700_000_900,
      },
    }),
    "sent",
  );
  assert.equal(seenHeaders[2]!.get("apns-expiration"), "1700000900");
});

test("google accessToken isolates rotated credentials, prevents stale expiry clobber, and guards expires_in and empty token", async (t) => {
  const keyA = await exportPKCS8((await generateKeyPair("RS256", { extractable: true })).privateKey);
  const keyB = await exportPKCS8((await generateKeyPair("RS256", { extractable: true })).privateKey);
  let nowMs = 1_700_000_000_000;
  t.mock.method(Date, "now", () => nowMs);

  // 1. Slow evicted in-flight fetch must never overwrite a newer cached token's expiry.
  const raceAcct = {
    project_id: "stale-proj",
    client_email: "stale-race@example.test",
    private_key: keyA,
    token_uri: "https://oauth.example/stale-race",
  };
  let markFirstStarted!: () => void;
  const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    const n = calls;
    if (n === 1) {
      markFirstStarted();
      await firstGate;
      return Response.json({ access_token: "stale-1", expires_in: 360 });
    }
    return Response.json({ access_token: `fresh-${n}`, expires_in: 3600 });
  });

  const p1 = accessToken(raceAcct, FCM_SCOPE);
  await firstStarted;
  dropToken(raceAcct, FCM_SCOPE, p1);
  nowMs += 10_000;
  const p2 = accessToken(raceAcct, FCM_SCOPE);
  assert.equal(await p2, "fresh-2");
  releaseFirst();
  assert.equal(await p1, "stale-1");

  nowMs += 500_000;
  assert.equal(await accessToken(raceAcct, FCM_SCOPE), "fresh-2");
  assert.equal(calls, 2, "stale fetch must not shorten fresh-2 cache window");

  // 2. Rotated private_key or changed token_uri under same client_email + scope must not collide.
  let nextBody: Record<string, unknown> = { access_token: "tok-rot", expires_in: 3600 };
  calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    const raw = nextBody.access_token;
    return Response.json({ ...nextBody, access_token: raw === "" ? "" : `${String(raw)}-${calls}` });
  });

  const rotA = { project_id: "p", client_email: "rot@example.test", private_key: keyA, token_uri: "https://oauth.example/a" };
  const rotB = { project_id: "p", client_email: "rot@example.test", private_key: keyB, token_uri: "https://oauth.example/a" };
  const rotUri = { project_id: "p", client_email: "rot@example.test", private_key: keyA, token_uri: "https://oauth.example/b" };
  assert.equal(await accessToken(rotA, FCM_SCOPE), "tok-rot-1");
  assert.equal(await accessToken(rotB, FCM_SCOPE), "tok-rot-2");
  assert.equal(await accessToken(rotUri, FCM_SCOPE), "tok-rot-3");
  assert.equal(calls, 3);
  dropToken(rotB, FCM_SCOPE);
  assert.equal(await accessToken(rotA, FCM_SCOPE), "tok-rot-1");
  assert.equal(await accessToken(rotB, FCM_SCOPE), "tok-rot-4");
  assert.equal(calls, 4);

  // 3. Omitted expires_in applies the 3600s default (cached for 3300s).
  const defaultTtlAcct = { project_id: "p", client_email: "default-ttl@example.test", private_key: keyA, token_uri: "https://oauth.example/default-ttl" };
  calls = 0;
  nextBody = { access_token: "tok-default" };
  assert.equal(await accessToken(defaultTtlAcct, FCM_SCOPE), "tok-default-1");
  nowMs += 3_299_000;
  assert.equal(await accessToken(defaultTtlAcct, FCM_SCOPE), "tok-default-1");
  assert.equal(calls, 1);
  nowMs += 1_000;
  assert.equal(await accessToken(defaultTtlAcct, FCM_SCOPE), "tok-default-2");
  assert.equal(calls, 2);

  // 4. Explicit non-positive expires_in (0 or negative) is rejected and immediately re-fetched.
  const zeroTtlAcct = { project_id: "p", client_email: "zero-ttl@example.test", private_key: keyA, token_uri: "https://oauth.example/zero-ttl" };
  calls = 0;
  nextBody = { access_token: "tok-zero", expires_in: 0 };
  assert.equal(await accessToken(zeroTtlAcct, FCM_SCOPE), null);
  nextBody = { access_token: "tok-neg", expires_in: -10 };
  assert.equal(await accessToken(zeroTtlAcct, FCM_SCOPE), null);
  nextBody = { access_token: "tok-recovered", expires_in: 3600 };
  assert.equal(await accessToken(zeroTtlAcct, FCM_SCOPE), "tok-recovered-3");
  assert.equal(calls, 3);

  // 5. Malformed expires_in ("invalid", "30", null) is never cached across requests and immediately re-fetches.
  const badTtlAcct = { project_id: "p", client_email: "bad-ttl@example.test", private_key: keyA, token_uri: "https://oauth.example/bad-ttl" };
  calls = 0;
  nextBody = { access_token: "tok-bad", expires_in: "invalid" };
  assert.equal(await accessToken(badTtlAcct, FCM_SCOPE), "tok-bad-1");
  nextBody = { access_token: "tok-str-num", expires_in: "30" };
  assert.equal(await accessToken(badTtlAcct, FCM_SCOPE), "tok-str-num-2");
  nextBody = { access_token: "tok-null-ttl", expires_in: null };
  assert.equal(await accessToken(badTtlAcct, FCM_SCOPE), "tok-null-ttl-3");
  nextBody = { access_token: "tok-good", expires_in: 3600 };
  assert.equal(await accessToken(badTtlAcct, FCM_SCOPE), "tok-good-4");
  assert.equal(calls, 4);

  // 6. Short positive expires_in (30s) is never cached past expiry, and sub-2s (1s -> ttl 0) re-fetches immediately.
  const shortAcct = { project_id: "p", client_email: "short-ttl@example.test", private_key: keyA, token_uri: "https://oauth.example/short" };
  calls = 0;
  nextBody = { access_token: "tok-short", expires_in: 30 };
  assert.equal(await accessToken(shortAcct, FCM_SCOPE), "tok-short-1");
  nowMs += 10_000;
  assert.equal(await accessToken(shortAcct, FCM_SCOPE), "tok-short-1");
  assert.equal(calls, 1);
  nowMs += 25_000;
  nextBody = { access_token: "tok-1s", expires_in: 1 };
  assert.equal(await accessToken(shortAcct, FCM_SCOPE), "tok-1s-2");
  nextBody = { access_token: "tok-after-1s", expires_in: 30 };
  assert.equal(await accessToken(shortAcct, FCM_SCOPE), "tok-after-1s-3");
  assert.equal(calls, 3);

  // 7. Empty access_token returns null and is evicted for retry.
  const emptyAcct = { project_id: "p", client_email: "empty@example.test", private_key: keyA, token_uri: "https://oauth.example/empty" };
  calls = 0;
  nextBody = { access_token: "", expires_in: 3600 };
  assert.equal(await accessToken(emptyAcct, FCM_SCOPE), null);
  nextBody = { access_token: "tok-ok", expires_in: 3600 };
  assert.equal(await accessToken(emptyAcct, FCM_SCOPE), "tok-ok-2");
  assert.equal(calls, 2);
});

test("webPush, apnsPush, apnsActivity, and fcmPush return sent when response.body.cancel rejects after 2xx", async (t) => {
  const vapid = await makeVapid();
  const sub = await makeWebSubscription();
  const apnsPem = await exportPKCS8((await generateKeyPair("ES256", { extractable: true })).privateKey);
  const fcmPem = await exportPKCS8((await generateKeyPair("RS256", { extractable: true })).privateKey);
  const apns: ApnsKey = { keyId: "CANCEL01", teamId: "TEAM_C", key: apnsPem, topic: "fail.still.iphone" };
  const fcm = {
    project_id: "cancel-proj",
    client_email: "cancel@example.test",
    private_key: fcmPem,
    token_uri: "https://oauth.example/cancel-tok",
  };

  const rejectingOk = (status: number) => {
    const res = new Response("ok", { status });
    Object.defineProperty(res, "body", {
      value: { cancel: () => Promise.reject(new Error("stream reset")) },
    });
    return res;
  };

  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === "https://oauth.example/cancel-tok") return Response.json({ access_token: "ok-tok", expires_in: 3600 });
    return rejectingOk(url === sub.endpoint ? 201 : 200);
  });

  const told: unknown[] = [];
  assert.equal(await webPush(vapid, sub, '{"title":"Hi"}', "chat-1", 60, (f) => told.push(f)), "sent");
  assert.equal(await apnsPush(apns, "cc".repeat(32), false, { title: "Hi" }, (f) => told.push(f)), "sent");
  assert.equal(
    await apnsActivity(apns, {
      token: "dd".repeat(32),
      app: "fail.still.iphone",
      sandbox: false,
      urgent: true,
      aps: { timestamp: 1_700_000_000, event: "update", "content-state": { rows: [], version: 1 }, "stale-date": 1_700_000_600 },
    }),
    "sent",
  );
  assert.equal(await fcmPush(fcm, "dev-tok", { title: "Hi" }, (f) => told.push(f)), "sent");
  assert.deepEqual(await fcmPushAny([fcm], "dev-tok", undefined, { title: "Hi" }, (f) => told.push(f)), {
    outcome: "sent",
    app: "cancel-proj",
  });
  assert.deepEqual(told, []);
});
