import assert from "node:assert/strict";
import test from "node:test";
import { exportPKCS8, generateKeyPair } from "jose";
import { fcmPush, fcmPushAny, serviceAccounts } from "../src/fcm.ts";
import { accessToken, dropToken, serviceAccount } from "../src/google.ts";

const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";

test("google accessToken: stale in-flight fetch never clobbers a newer cached token expiry", async (t) => {
  const privateKey = await exportPKCS8((await generateKeyPair("RS256", { extractable: true })).privateKey);
  const account = {
    project_id: "stale-proj",
    client_email: "stale-race@example.test",
    private_key: privateKey,
    token_uri: "https://oauth.example/stale-race",
  };
  let nowMs = 1_700_000_000_000;
  t.mock.method(Date, "now", () => nowMs);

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

  const p1 = accessToken(account, SCOPE);
  await firstStarted;
  dropToken(account, SCOPE, p1);
  nowMs += 10_000;
  const p2 = accessToken(account, SCOPE);
  assert.equal(await p2, "fresh-2");
  releaseFirst();
  assert.equal(await p1, "stale-1");

  // 500s later is well within fresh-2's 3300s cache window (but past stale-1's 60s window).
  nowMs += 500_000;
  assert.equal(await accessToken(account, SCOPE), "fresh-2");
  assert.equal(calls, 2, "stale fetch must not overwrite fresh-2 expiry");
});

test("google accessToken: validates expires_in bounds, rejects empty access_token, and isolates rotated credentials", async (t) => {
  const keyA = await exportPKCS8((await generateKeyPair("RS256", { extractable: true })).privateKey);
  const keyB = await exportPKCS8((await generateKeyPair("RS256", { extractable: true })).privateKey);
  let nowMs = 1_700_100_000_000;
  t.mock.method(Date, "now", () => nowMs);

  // 1. Non-numeric expires_in falls back to default TTL instead of setting until=NaN.
  const acctBadTtl = { project_id: "p1", client_email: "bad-ttl@example.test", private_key: keyA, token_uri: "https://oauth.example/bad-ttl" };
  let calls = 0;
  let nextBody: Record<string, unknown> = { access_token: "tok-bad-ttl", expires_in: "not-a-number" };
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return Response.json({ ...nextBody, access_token: nextBody.access_token === "" ? "" : `${nextBody.access_token}-${calls}` });
  });

  assert.equal(await accessToken(acctBadTtl, SCOPE), "tok-bad-ttl-1");
  nowMs += 10_000;
  assert.equal(await accessToken(acctBadTtl, SCOPE), "tok-bad-ttl-1");
  assert.equal(calls, 1, "invalid expires_in must still cache for the fallback TTL");

  // 2. Short expires_in (30s) is never cached past its own expiry.
  const acctShort = { project_id: "p2", client_email: "short-ttl@example.test", private_key: keyA, token_uri: "https://oauth.example/short-ttl" };
  calls = 0;
  nextBody = { access_token: "tok-short", expires_in: 30 };
  assert.equal(await accessToken(acctShort, SCOPE), "tok-short-1");
  nowMs += 10_000;
  assert.equal(await accessToken(acctShort, SCOPE), "tok-short-1");
  assert.equal(calls, 1, "short token stays cached within half its lifetime");
  nowMs += 25_000; // +35s total > 30s expiry
  assert.equal(await accessToken(acctShort, SCOPE), "tok-short-2");
  assert.equal(calls, 2, "short token must refresh once expired");

  // 3. Very large expires_in is clamped so tokens never stick forever.
  const acctHuge = { project_id: "p2b", client_email: "huge-ttl@example.test", private_key: keyA, token_uri: "https://oauth.example/huge-ttl" };
  calls = 0;
  nextBody = { access_token: "tok-huge", expires_in: 1e12 };
  assert.equal(await accessToken(acctHuge, SCOPE), "tok-huge-1");
  nowMs += 86_500_000;
  assert.equal(await accessToken(acctHuge, SCOPE), "tok-huge-2");
  assert.equal(calls, 2, "excessive expires_in must be bounded");

  // 4. Empty access_token is rejected and evicted immediately.
  const acctEmpty = { project_id: "p3", client_email: "empty-tok@example.test", private_key: keyA, token_uri: "https://oauth.example/empty" };
  calls = 0;
  nextBody = { access_token: "", expires_in: 3600 };
  assert.equal(await accessToken(acctEmpty, SCOPE), null);
  nextBody = { access_token: "tok-ok", expires_in: 3600 };
  assert.equal(await accessToken(acctEmpty, SCOPE), "tok-ok-2");
  assert.equal(calls, 2);

  // 5. Rotated private_key or changed token_uri with same client_email + scope does not reuse old cached token.
  const acctRotA = { project_id: "p4", client_email: "rot@example.test", private_key: keyA, token_uri: "https://oauth.example/rot-a" };
  const acctRotB = { project_id: "p4", client_email: "rot@example.test", private_key: keyB, token_uri: "https://oauth.example/rot-a" };
  const acctRotUri = { project_id: "p4", client_email: "rot@example.test", private_key: keyA, token_uri: "https://oauth.example/rot-b" };
  calls = 0;
  nextBody = { access_token: "tok-rot", expires_in: 3600 };
  assert.equal(await accessToken(acctRotA, SCOPE), "tok-rot-1");
  assert.equal(await accessToken(acctRotB, SCOPE), "tok-rot-2");
  assert.equal(await accessToken(acctRotUri, SCOPE), "tok-rot-3");
  assert.equal(calls, 3);

  // Dropping rotated B leaves A cached.
  dropToken(acctRotB, SCOPE);
  assert.equal(await accessToken(acctRotA, SCOPE), "tok-rot-1");
  assert.equal(calls, 3);
  assert.equal(await accessToken(acctRotB, SCOPE), "tok-rot-4");
  assert.equal(calls, 4);
});

test("google accessToken: bounds cached entries and evicts oldest live entry on overflow", async (t) => {
  const privateKey = await exportPKCS8((await generateKeyPair("RS256", { extractable: true })).privateKey);
  let nowMs = 1_700_200_000_000;
  t.mock.method(Date, "now", () => nowMs);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return Response.json({ access_token: `tok-${calls}`, expires_in: 3600 });
  });

  const makeAcct = (i: number) => ({
    project_id: `cap-${i}`,
    client_email: `cap-${i}@example.test`,
    private_key: privateKey,
    token_uri: "https://oauth.example/cap",
  });

  // Insert 65 distinct accounts (cap is 64).
  for (let i = 0; i < 65; i++) {
    assert.equal(await accessToken(makeAcct(i), SCOPE), `tok-${i + 1}`);
  }
  assert.equal(calls, 65);

  // Most recent entry (64) is still cached.
  assert.equal(await accessToken(makeAcct(64), SCOPE), "tok-65");
  assert.equal(calls, 65);

  // Oldest entry (0) was evicted and must re-fetch.
  assert.equal(await accessToken(makeAcct(0), SCOPE), "tok-66");
  assert.equal(calls, 66);
});

test("serviceAccount and fcmPush: reject blank credentials and ignore post-200 body cancel errors", async (t) => {
  const privateKey = await exportPKCS8((await generateKeyPair("RS256", { extractable: true })).privateKey);

  // Blank fields or invalid token_uri are rejected so a bad primary secret never shadows FCM_SERVICE_ACCOUNT_MORE.
  assert.equal(serviceAccount(JSON.stringify({ project_id: "   ", client_email: "a@b", private_key: privateKey })), null);
  assert.equal(serviceAccount(JSON.stringify({ project_id: "p", client_email: "", private_key: privateKey })), null);
  assert.equal(serviceAccount(JSON.stringify({ project_id: "p", client_email: "a@b", private_key: "  " })), null);
  assert.equal(serviceAccount(JSON.stringify({ project_id: "p", client_email: "a@b", private_key: privateKey, token_uri: "" })), null);
  assert.equal(serviceAccount(JSON.stringify({ project_id: "p", client_email: "a@b", private_key: privateKey, token_uri: 123 })), null);

  const valid = { project_id: "real-proj", client_email: "real@example.test", private_key: privateKey, token_uri: "https://oauth.example/cancel" };
  const accounts = serviceAccounts(
    JSON.stringify({ project_id: "real-proj", client_email: "", private_key: privateKey }),
    JSON.stringify(valid),
  );
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0]!.client_email, "real@example.test");

  // A post-200 response.body.cancel() error must not turn a delivered FCM push into a failure.
  const told: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === "https://oauth.example/cancel") return Response.json({ access_token: "ok-access", expires_in: 3600 });
    return {
      ok: true,
      status: 200,
      body: {
        cancel: () => Promise.reject(new Error("stream already closed")),
      },
    } as unknown as Response;
  });

  assert.equal(await fcmPush(valid, "device-tok", { title: "Hi" }, (f) => told.push(f)), "sent");
  assert.deepEqual(await fcmPushAny([valid], "device-tok", undefined, { title: "Hi" }, (f) => told.push(f)), {
    outcome: "sent",
    app: "real-proj",
  });
  assert.deepEqual(told, []);
});
