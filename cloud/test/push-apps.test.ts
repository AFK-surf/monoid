import assert from "node:assert/strict";
import test from "node:test";
import { exportPKCS8, generateKeyPair, jwtVerify } from "jose";
import { apnsActivity, apnsKey, apnsKeys, apnsPush, apnsPushAny } from "../src/apns.ts";
import { fcmPush, fcmPushAny } from "../src/fcm.ts";

for (const provider of ["apns", "fcm"] as const) {
  test(`${provider}: one app's transport failure does not stop another app's push or discard its token`, async (t) => {
    const privateKey = await exportPKCS8((await generateKeyPair(provider === "apns" ? "ES256" : "RS256", { extractable: true })).privateKey);
    const apps = ["first-app", "second-app"];
    const keys = apps.map((topic) => ({ keyId: topic, teamId: "TEAM", key: privateKey, topic }));
    const accounts = apps.map((project_id) => ({ project_id, client_email: `${project_id}@example.test`, private_key: privateKey, token_uri: "https://oauth.example/token" }));
    const tried: string[] = [];
    let gone = false;
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (url === "https://oauth.example/token") return Response.json({ access_token: "access", expires_in: 3600 });
      const app = provider === "apns" ? new Headers(init.headers).get("apns-topic")! : /projects\/([^/]+)\//.exec(url)![1]!;
      tried.push(app);
      if (app === apps[0]) throw new TypeError("fetch failed");
      return gone ? Response.json(provider === "apns" ? { reason: "Unregistered" } : { error: { status: "UNREGISTERED" } }, { status: provider === "apns" ? 410 : 404 }) : new Response(null, { status: 200 });
    });
    const push = (known?: string) => provider === "apns"
      ? apnsPushAny(keys, "ab".repeat(32), false, known, { title: "Ready" })
      : fcmPushAny(accounts, "device-token", known, { title: "Ready" });

    assert.deepEqual(await push(), { outcome: "sent", app: apps[1] });
    assert.deepEqual(tried, apps, "the other app is tried even when the first transport throws");

    tried.length = 0;
    assert.deepEqual(await push(apps[1]), { outcome: "sent", app: apps[1] });
    assert.deepEqual(tried, [apps[1]], "the app that took the token remains first next time");

    gone = true;
    tried.length = 0;
    assert.deepEqual(await push(), { outcome: "failed" }, "another app saying gone cannot discard a token whose own app could not be reached");
    assert.deepEqual(tried, apps);
  });
}

for (const provider of ["apns", "fcm"] as const) {
  test(`${provider}: a failure worth the operator's eye is told without the token, a token gone or refused is not`, async (t) => {
    const privateKey = await exportPKCS8((await generateKeyPair(provider === "apns" ? "ES256" : "RS256", { extractable: true })).privateKey);
    const keys = [{ keyId: "app", teamId: "TEAM", key: privateKey, topic: "app" }];
    const accounts = [{ project_id: "app", client_email: "app@example.test", private_key: privateKey, token_uri: "https://oauth.example/token" }];
    const token = provider === "apns" ? "ab".repeat(32) : "device-token-secret";
    let answer: () => Response = () => new Response(null, { status: 200 });
    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (url === "https://oauth.example/token") return Response.json({ access_token: "access", expires_in: 3600 });
      return answer();
    });
    const told: unknown[] = [];
    const push = () => provider === "apns"
      ? apnsPushAny(keys, token, false, undefined, { title: "Ready" }, (f) => told.push(f))
      : fcmPushAny(accounts, token, undefined, { title: "Ready" }, (f) => told.push(f));

    for (const status of [503, 401, 403]) {
      answer = () => new Response("{}", { status });
      assert.deepEqual(await push(), { outcome: "failed" });
    }
    assert.deepEqual(told, [{ status: 503 }, { status: 401 }, { status: 403 }]);

    told.length = 0;
    answer = () => {
      throw new TypeError(`fetch failed for https://push.example/3/device/${token}`);
    };
    assert.deepEqual(await push(), { outcome: "failed" });
    assert.equal(told.length, 1);
    assert.ok(!JSON.stringify(told).includes(token) && !JSON.stringify(told).includes("push.example"), JSON.stringify(told));

    told.length = 0;
    for (const status of [400, provider === "apns" ? 410 : 404]) {
      answer = () => Response.json({}, { status });
      await push();
    }
    assert.deepEqual(told, []);
  });
}

for (const reason of ["ExpiredProviderToken", "InvalidProviderToken"] as const) {
  test(`apnsPush and apnsActivity retry once on 403 ${reason} and succeed without calling told`, async (t) => {
    const privateKey = await exportPKCS8((await generateKeyPair("ES256", { extractable: true })).privateKey);
    const key = { keyId: `retry-${reason}`, teamId: "TEAM", key: privateKey, topic: "app" };
    const auths: string[] = [];
    let calls = 0;
    t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
      calls++;
      auths.push(new Headers(init.headers).get("authorization") ?? "");
      if (calls === 1) return Response.json({ reason }, { status: 403 });
      return new Response(null, { status: 200 });
    });
    const told: unknown[] = [];
    assert.equal(await apnsPush(key, "ab".repeat(32), false, { title: "Ready" }, (f) => told.push(f)), "sent");
    assert.equal(calls, 2);
    assert.equal(told.length, 0);
    assert.notEqual(auths[0], auths[1], "retry signs a fresh provider JWT");

    calls = 0;
    auths.length = 0;
    const actKey = { keyId: `retry-act-${reason}`, teamId: "TEAM", key: privateKey, topic: "app" };
    const livePush = {
      token: "cd".repeat(32),
      app: "app",
      sandbox: false,
      urgent: true,
      aps: { timestamp: 1, event: "update" as const, "stale-date": 2, "content-state": { rows: [], version: 1 } },
    };
    assert.equal(await apnsActivity(actKey, livePush), "sent");
    assert.equal(calls, 2);
    assert.notEqual(auths[0], auths[1]);
  });
}

test("apnsPush persistent 403 ExpiredProviderToken retries at most once and calls told once", async (t) => {
  const privateKey = await exportPKCS8((await generateKeyPair("ES256", { extractable: true })).privateKey);
  const key = { keyId: "persistent-expired", teamId: "TEAM", key: privateKey, topic: "app" };
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return Response.json({ reason: "ExpiredProviderToken" }, { status: 403 });
  });
  const told: unknown[] = [];
  assert.equal(await apnsPush(key, "ab".repeat(32), false, { title: "Ready" }, (f) => told.push(f)), "failed");
  assert.equal(calls, 2);
  assert.deepEqual(told, [{ status: 403, error: "ExpiredProviderToken" }]);
});

test("fcmPush retries once on 401 with a fresh OAuth token and succeeds without calling told", async (t) => {
  const privateKey = await exportPKCS8((await generateKeyPair("RS256", { extractable: true })).privateKey);
  const account = { project_id: "fcm-retry-ok", client_email: "fcm-retry-ok@example.test", private_key: privateKey, token_uri: "https://oauth.example/token" };
  let oauthCalls = 0;
  let fcmCalls = 0;
  const auths: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url === "https://oauth.example/token") {
      oauthCalls++;
      return Response.json({ access_token: `access-${oauthCalls}`, expires_in: 3600 });
    }
    fcmCalls++;
    auths.push(new Headers(init.headers).get("authorization") ?? "");
    if (fcmCalls === 1) return Response.json({ error: { status: "UNAUTHENTICATED" } }, { status: 401 });
    return new Response(null, { status: 200 });
  });
  const told: unknown[] = [];
  assert.equal(await fcmPush(account, "device-token", { title: "Ready" }, (f) => told.push(f)), "sent");
  assert.equal(oauthCalls, 2);
  assert.equal(fcmCalls, 2);
  assert.deepEqual(auths, ["Bearer access-1", "Bearer access-2"]);
  assert.equal(told.length, 0);
});

test("fcmPush persistent 401 retries at most once and calls told once", async (t) => {
  const privateKey = await exportPKCS8((await generateKeyPair("RS256", { extractable: true })).privateKey);
  const account = { project_id: "fcm-retry-fail", client_email: "fcm-retry-fail@example.test", private_key: privateKey, token_uri: "https://oauth.example/token" };
  let oauthCalls = 0;
  let fcmCalls = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === "https://oauth.example/token") {
      oauthCalls++;
      return Response.json({ access_token: `access-${oauthCalls}`, expires_in: 3600 });
    }
    fcmCalls++;
    return Response.json({ error: { status: "UNAUTHENTICATED" } }, { status: 401 });
  });
  const told: unknown[] = [];
  assert.equal(await fcmPush(account, "device-token", { title: "Ready" }, (f) => told.push(f)), "failed");
  assert.equal(oauthCalls, 2);
  assert.equal(fcmCalls, 2);
  assert.deepEqual(told, [{ status: 401, error: "UNAUTHENTICATED" }]);
});

test("apnsPush and fcmPush expose safe non-PII error codes via told and drop unsafe values", async (t) => {
  const apnsPrivateKey = await exportPKCS8((await generateKeyPair("ES256", { extractable: true })).privateKey);
  const fcmPrivateKey = await exportPKCS8((await generateKeyPair("RS256", { extractable: true })).privateKey);
  const apnsKey = { keyId: "err-reason-key", teamId: "TEAM", key: apnsPrivateKey, topic: "app" };
  const fcmAccount = { project_id: "err-code-proj", client_email: "err@example.test", private_key: fcmPrivateKey, token_uri: "https://oauth.example/token" };
  const apnsToken = "ef".repeat(32);
  const fcmToken = "fcm-secret-token-xyz";

  let nextResponse: () => Response = () => new Response(null, { status: 200 });
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === "https://oauth.example/token") return Response.json({ access_token: "access", expires_in: 3600 });
    return nextResponse();
  });

  // APNs 403 InvalidProviderToken & BadCertificate
  const apnsTold: unknown[] = [];
  nextResponse = () => Response.json({ reason: "InvalidProviderToken" }, { status: 403 });
  assert.equal(await apnsPush(apnsKey, apnsToken, false, { title: "Hi" }, (f) => apnsTold.push(f)), "failed");
  nextResponse = () => Response.json({ reason: "BadCertificate" }, { status: 403 });
  assert.equal(await apnsPush(apnsKey, apnsToken, false, { title: "Hi" }, (f) => apnsTold.push(f)), "failed");
  // Unsafe reason containing token/spaces must not be forwarded
  nextResponse = () => Response.json({ reason: `bad token ${apnsToken}` }, { status: 403 });
  assert.equal(await apnsPush(apnsKey, apnsToken, false, { title: "Hi" }, (f) => apnsTold.push(f)), "failed");
  assert.deepEqual(apnsTold, [
    { status: 403, error: "InvalidProviderToken" },
    { status: 403, error: "BadCertificate" },
    { status: 403 },
  ]);
  assert.equal(JSON.stringify(apnsTold).includes(apnsToken), false);

  // FCM 403 (details.errorCode) and 500 (error.status)
  const fcmTold: unknown[] = [];
  nextResponse = () => Response.json({
    error: {
      code: 403,
      status: "PERMISSION_DENIED",
      message: `denied for ${fcmToken}`,
      details: [{ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode: "THIRD_PARTY_AUTH_ERROR" }],
    },
  }, { status: 403 });
  assert.equal(await fcmPush(fcmAccount, fcmToken, { title: "Hi" }, (f) => fcmTold.push(f)), "failed");
  nextResponse = () => Response.json({
    error: { code: 500, status: "INTERNAL", message: `internal ${fcmToken}` },
  }, { status: 500 });
  assert.equal(await fcmPush(fcmAccount, fcmToken, { title: "Hi" }, (f) => fcmTold.push(f)), "failed");
  // Unsafe status string must not be forwarded
  nextResponse = () => Response.json({
    error: { status: `bad ${fcmToken}` },
  }, { status: 500 });
  assert.equal(await fcmPush(fcmAccount, fcmToken, { title: "Hi" }, (f) => fcmTold.push(f)), "failed");
  assert.deepEqual(fcmTold, [
    { status: 403, error: "THIRD_PARTY_AUTH_ERROR" },
    { status: 500, error: "INTERNAL" },
    { status: 500 },
  ]);
  assert.equal(JSON.stringify(fcmTold).includes(fcmToken), false);
});

test("apnsPush keys provider token cache by teamId and private key PEM instead of keyId alone", async (t) => {
  const pairA = await generateKeyPair("ES256", { extractable: true });
  const pairB = await generateKeyPair("ES256", { extractable: true });
  const pemA = await exportPKCS8(pairA.privateKey);
  const pemB = await exportPKCS8(pairB.privateKey);

  const auths: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    auths.push(new Headers(init.headers).get("authorization") ?? "");
    return new Response(null, { status: 200 });
  });

  const token = "aa".repeat(32);
  const keyA = { keyId: "SHARED1", teamId: "TEAM_A", key: pemA, topic: "app.a" };
  const keyDiffTeam = { keyId: "SHARED1", teamId: "TEAM_B", key: pemA, topic: "app.b" };
  const keyDiffPem = { keyId: "SHARED1", teamId: "TEAM_A", key: pemB, topic: "app.c" };

  assert.equal(await apnsPush(keyA, token, false, { title: "1" }), "sent");
  assert.equal(await apnsPush(keyDiffTeam, token, false, { title: "2" }), "sent");
  assert.equal(await apnsPush(keyDiffPem, token, false, { title: "3" }), "sent");
  assert.equal(auths.length, 3);

  const jwt1 = auths[0]!.replace(/^bearer /i, "");
  const jwt2 = auths[1]!.replace(/^bearer /i, "");
  const jwt3 = auths[2]!.replace(/^bearer /i, "");

  const v1 = await jwtVerify(jwt1, pairA.publicKey, { algorithms: ["ES256"], issuer: "TEAM_A" });
  assert.equal(v1.protectedHeader.kid, "SHARED1");
  const v2 = await jwtVerify(jwt2, pairA.publicKey, { algorithms: ["ES256"], issuer: "TEAM_B" });
  assert.equal(v2.protectedHeader.kid, "SHARED1");
  const v3 = await jwtVerify(jwt3, pairB.publicKey, { algorithms: ["ES256"], issuer: "TEAM_A" });
  assert.equal(v3.protectedHeader.kid, "SHARED1");
});

test("apnsActivity omits apns-expiration when neither dismissal-date nor stale-date is set", async (t) => {
  const privateKey = await exportPKCS8((await generateKeyPair("ES256", { extractable: true })).privateKey);
  const key = { keyId: "act-exp-key", teamId: "TEAM", key: privateKey, topic: "fail.still.iphone" };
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
  assert.equal(await apnsActivity(key, {
    ...base,
    aps: { timestamp: 1700000000, event: "update", "content-state": { rows: [], version: 1 } },
  }), "sent");
  assert.equal(seenHeaders[0]!.has("apns-expiration"), false);

  assert.equal(await apnsActivity(key, {
    ...base,
    aps: { timestamp: 1700000000, event: "update", "content-state": { rows: [], version: 2 }, "stale-date": 1700000600 },
  }), "sent");
  assert.equal(seenHeaders[1]!.get("apns-expiration"), "1700000600");

  assert.equal(await apnsActivity(key, {
    ...base,
    aps: { timestamp: 1700000000, event: "end", "content-state": { rows: [], version: 3 }, "stale-date": 1700000600, "dismissal-date": 1700000900 },
  }), "sent");
  assert.equal(seenHeaders[2]!.get("apns-expiration"), "1700000900");
});

test("apnsKey rejects empty required fields so a blank primary key cannot shadow APNS_KEY_MORE", () => {
  assert.equal(apnsKey(JSON.stringify({ keyId: "", teamId: "TEAM", key: "PEM" })), null);
  assert.equal(apnsKey(JSON.stringify({ keyId: "K1", teamId: "   ", key: "PEM" })), null);
  assert.equal(apnsKey(JSON.stringify({ keyId: "K1", teamId: "TEAM", key: "" })), null);
  assert.equal(apnsKey("null"), null);
  const valid = { keyId: "K2", teamId: "TEAM", key: "PEM" };
  const keys = apnsKeys(JSON.stringify({ keyId: "", teamId: "", key: "" }), JSON.stringify(valid));
  assert.deepEqual(keys, [{ keyId: "K2", teamId: "TEAM", key: "PEM", topic: "fail.still.iphone" }]);
});

test("apnsPush and apnsActivity return sent even when response.body.cancel rejects after 200 OK", async (t) => {
  const privateKey = await exportPKCS8((await generateKeyPair("ES256", { extractable: true })).privateKey);
  const key = { keyId: "cancel-err-key", teamId: "TEAM", key: privateKey, topic: "fail.still.iphone" };
  t.mock.method(globalThis, "fetch", async () => {
    const res = new Response("ok", { status: 200 });
    Object.defineProperty(res, "body", {
      value: { cancel: () => Promise.reject(new Error("stream reset")) },
    });
    return res;
  });

  assert.equal(await apnsPush(key, "cc".repeat(32), false, { title: "Hi" }), "sent");
  assert.equal(await apnsActivity(key, {
    token: "dd".repeat(32),
    app: "fail.still.iphone",
    sandbox: false,
    urgent: true,
    aps: { timestamp: 1700000000, event: "update", "content-state": { rows: [], version: 1 }, "stale-date": 1700000600 },
  }), "sent");
});
