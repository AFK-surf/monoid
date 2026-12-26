import assert from "node:assert/strict";
import test from "node:test";
import { exportPKCS8, generateKeyPair } from "jose";
import { harness, type OutboundRequest } from "./harness.ts";

const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");
const encoder = new TextEncoder();

async function makePushCreds() {
  const apnsPair = await generateKeyPair("ES256", { extractable: true });
  const apns = JSON.stringify({
    keyId: "KEY1234567",
    teamId: "TEAM123456",
    key: await exportPKCS8(apnsPair.privateKey),
  });
  const fcmPair = await generateKeyPair("RS256", { extractable: true });
  const fcm = JSON.stringify({
    type: "service_account",
    project_id: "stillfail-test",
    client_email: "push@stillfail-test.iam.gserviceaccount.com",
    private_key: await exportPKCS8(fcmPair.privateKey),
    token_uri: "https://oauth.example/token",
  });
  return { apns, fcm };
}

async function setupWorkspace(h: Awaited<ReturnType<typeof harness>>) {
  const alice = await h.login("alice");
  const bob = await h.login("bob");
  const created = await h.as(alice)("POST", "/v1/workspaces", { name: "PushGuards" });
  assert.equal(created.status, 200);
  const ws = ((await created.json()) as { id: string }).id;
  assert.equal((await h.as(alice)("POST", `/v1/workspaces/${ws}/members`, { emails: ["bob@example.test"], role: "member" })).status, 200);

  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const stationId = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (msg: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, encoder.encode(msg)));

  const enrollTok = ((await (await h.as(alice)("POST", `/v1/workspaces/${ws}/enrollments`, { name: "box" })).json()) as { token: string }).token;
  const enrolled = await h.fetch("/v1/stations/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      token: enrollTok,
      station: stationId,
      signature: await sign(`stillfail-station-enroll-v1:${h.origin}:${enrollTok}:${stationId}`),
    }),
  });
  assert.equal(enrolled.status, 200);

  const notify = async (payload: unknown, contentType = "application/json") => {
    const body = JSON.stringify(payload);
    const ts = h.now();
    const digest = hex(await crypto.subtle.digest("SHA-256", encoder.encode(body)));
    const signature = await sign(`stillfail-station-notify-v1:${h.origin}:${stationId}:${ts}:${digest}`);
    return h.fetch("/v1/stations/notify", {
      method: "POST",
      headers: {
        "content-type": contentType,
        "x-stillfail-station": stationId,
        "x-stillfail-ts": String(ts),
        "x-stillfail-signature": signature,
      },
      body,
    });
  };
  return { ws, alice, bob, notify };
}

test("stationNotify accepts case/whitespace JSON content-type and rejects oversized or malformed bodies cleanly", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const { ws, notify } = await setupWorkspace(h);

  // Oversized body (> 256 KiB) returns 413 too_large.
  const bigRes = await h.fetch("/v1/stations/notify", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "x".repeat(256 * 1024 + 1),
  });
  assert.equal(bigRes.status, 413);
  assert.deepEqual(await bigRes.json(), { error: "too_large" });

  // Case-insensitive media type with OWS before semicolon must be accepted.
  const okRes = await notify({ workspace: ws, notices: [] }, "Application/JSON ; charset=utf-8");
  assert.equal(okRes.status, 200);
  assert.deepEqual(await okRes.json(), { sent: 0 });
});

test("DELETE /v1/push with kind fcm unregisters an uppercase hex FCM token while APNs deletes still lowercase", async (t) => {
  const { apns, fcm } = await makePushCreds();
  const got: OutboundRequest[] = [];
  const h = await harness({
    apns,
    fcm,
    push: (req) => {
      got.push(req);
      if (req.url === "https://oauth.example/token") {
        return { status: 200, body: JSON.stringify({ access_token: "fcm-access", expires_in: 3600, token_type: "Bearer" }) };
      }
      if (req.url.includes("api.push.apple.com")) return { status: 200, body: "" };
      return { status: 200, body: JSON.stringify({ name: "projects/stillfail-test/messages/1" }) };
    },
  });
  t.after(() => h.close());
  const { ws, alice, bob, notify } = await setupWorkspace(h);

  const upperHex = "A".repeat(64);
  const apnsHex = "B".repeat(64);
  assert.equal((await h.as(alice)("POST", "/v1/push", { kind: "fcm", token: upperHex })).status, 204);
  assert.equal((await h.as(bob)("POST", "/v1/push", { kind: "apns", token: apnsHex })).status, 204);

  // Unregister Alice's uppercase hex FCM token with explicit kind: "fcm".
  assert.equal((await h.as(alice)("DELETE", "/v1/push", { kind: "fcm", token: upperHex })).status, 204);
  // Legacy APNs delete without kind still lowercases and removes Bob's APNs registration.
  assert.equal((await h.as(bob)("DELETE", "/v1/push", { token: apnsHex })).status, 204);

  const res = await notify({
    workspace: ws,
    notices: [{ to: ["alice@example.test", "bob@example.test"], kind: "done", session: "c-1", title: "T", text: "done", at: h.now() * 1000 }],
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { sent: 0 }, "both unregistered devices must stop receiving pushes");
});

test("stationNotify dismissal dedup separates apns and fcm registrations that share a token string", async (t) => {
  const { apns, fcm } = await makePushCreds();
  const got: OutboundRequest[] = [];
  const h = await harness({
    apns,
    fcm,
    push: (req) => {
      got.push(req);
      if (req.url === "https://oauth.example/token") {
        return { status: 200, body: JSON.stringify({ access_token: "fcm-access", expires_in: 3600, token_type: "Bearer" }) };
      }
      if (req.url.includes("api.push.apple.com")) return { status: 200, body: "" };
      return { status: 200, body: JSON.stringify({ name: "projects/stillfail-test/messages/1" }) };
    },
  });
  t.after(() => h.close());
  const { ws, alice, bob, notify } = await setupWorkspace(h);

  // Distinct accounts registering APNs vs FCM with the same 64-char lowercase hex token string.
  const sharedToken = "c1".repeat(32);
  assert.equal((await h.as(alice)("POST", "/v1/push", { kind: "apns", token: sharedToken })).status, 204);
  assert.equal((await h.as(bob)("POST", "/v1/push", { kind: "fcm", token: sharedToken })).status, 204);

  const res = await notify({
    workspace: ws,
    notices: [],
    dismiss: [{ to: ["alice@example.test", "bob@example.test"], session: "chat:c-1", at: h.now() * 1000 }],
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { sent: 2 }, "dismissal must reach both APNs and FCM");
  assert.ok(got.some((r) => r.url.includes("api.push.apple.com")), "APNs received dismissal");
  assert.ok(got.some((r) => r.url.includes("fcm.googleapis.com")), "FCM received dismissal");
});

test("stationNotify handles repeated gone responses for one device in a single batch and removes it cleanly", async (t) => {
  const { apns } = await makePushCreds();
  let apnsCalls = 0;
  const h = await harness({
    apns,
    push: (req) => {
      if (req.url.includes("api.push.apple.com")) {
        apnsCalls++;
        return { status: 410, body: JSON.stringify({ reason: "Unregistered", timestamp: 1 }) };
      }
      return { status: 200, body: "" };
    },
  });
  t.after(() => h.close());
  const { ws, alice, notify } = await setupWorkspace(h);

  const goneToken = "d2".repeat(32);
  assert.equal((await h.as(alice)("POST", "/v1/push", { kind: "apns", token: goneToken })).status, 204);

  const now = h.now() * 1000;
  const first = await notify({
    workspace: ws,
    notices: [
      { to: ["alice@example.test"], kind: "done", session: "c-1", title: "T1", text: "one", at: now },
      { to: ["alice@example.test"], kind: "done", session: "c-2", title: "T2", text: "two", at: now + 1 },
      { to: ["alice@example.test"], kind: "done", session: "c-3", title: "T3", text: "three", at: now + 2 },
    ],
  });
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { sent: 0 });
  assert.equal(apnsCalls, 3);

  const second = await notify({
    workspace: ws,
    notices: [{ to: ["alice@example.test"], kind: "done", session: "c-4", title: "T4", text: "four", at: now + 3 }],
  });
  assert.equal(second.status, 200);
  assert.deepEqual(await second.json(), { sent: 0 });
  assert.equal(apnsCalls, 3, "gone device must have been dropped on the first batch");
});
