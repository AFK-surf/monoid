import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { toB64url } from "../src/webpush.ts";
import { harness, type OutboundRequest } from "./harness.ts";

type Harness = Awaited<ReturnType<typeof harness>>;

const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

async function browser() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  return {
    p256dh: toB64url(new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer)),
    auth: toB64url(crypto.getRandomValues(new Uint8Array(16))),
  };
}

async function vapidKeys() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
  return {
    publicKey: toB64url(new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer)),
    privateKey: jwk.d!,
  };
}

async function stationKey() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (message: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));
  return { id, sign };
}

type Station = Awaited<ReturnType<typeof stationKey>>;

async function enrollStation(h: Harness, owner: Awaited<ReturnType<Harness["login"]>>, workspaceId: string, name: string) {
  const enrollment = (await (await h.as(owner)("POST", `/v1/workspaces/${workspaceId}/enrollments`, { name })).json()) as { token: string };
  const station = await stationKey();
  const response = await h.fetch("/v1/stations/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      token: enrollment.token,
      station: station.id,
      signature: await station.sign(`stillfail-station-enroll-v1:${h.origin}:${enrollment.token}:${station.id}`),
    }),
  });
  assert.equal(response.status, 200);
  return station;
}

async function notify(h: Harness, station: Station, notices: unknown[]) {
  const body = JSON.stringify({ notices });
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
}

const notice = (to: string[]) => ({
  to,
  kind: "done",
  session: "chat:c-1",
  thread: 7,
  title: "部署完成",
  by: "Claude",
  text: "修好了",
  at: 1790000000000,
});

const register = (h: Harness, tokens: { access_token: string }, value: unknown) =>
  h.fetch("/v1/push", {
    method: "POST",
    headers: { authorization: `Bearer ${tokens.access_token}`, "content-type": "application/json" },
    body: JSON.stringify(value),
  });

const presence = (h: Harness, tokens: { access_token: string }, value: unknown) =>
  h.fetch("/v1/presence", {
    method: "POST",
    headers: { authorization: `Bearer ${tokens.access_token}`, "content-type": "application/json" },
    body: JSON.stringify(value),
  });

async function setupPush(t: test.TestContext) {
  const vapid = await vapidKeys();
  const sent: OutboundRequest[] = [];
  const h = await harness({
    vapid,
    push: (request) => {
      sent.push(request);
      return { status: 201 };
    },
  });
  t.after(async () => {
    await h.close();
  });
  const phone = await h.login("alice");
  const desktop = await h.login("alice");
  const workspaceId = ((await (await h.as(phone)("POST", "/v1/workspaces", { name: "Home" })).json()) as { id: string }).id;
  const station = await enrollStation(h, phone, workspaceId, "willow");
  const ua = await browser();
  const endpoint = "https://push.example/alice-phone";
  assert.equal((await register(h, phone, { kind: "web", endpoint, keys: { p256dh: ua.p256dh, auth: ua.auth } })).status, 204);
  const account = await h.object("ACCOUNTS", phone.subject);
  const chat = `${workspaceId}/${station.id}/chat:c-1`;
  return { h, sent, phone, desktop, workspaceId, station, endpoint, account, chat };
}

test("an expired desktop session stops quieting push notifications even before prune runs", async (t) => {
  const { h, sent, desktop, workspaceId, station, endpoint, account, chat } = await setupPush(t);

  assert.equal((await presence(h, desktop, { focused: true, app: "desktop", workspace: workspaceId, chat })).status, 204);
  assert.deepEqual(
    (await account.activePresence()).map((a: { sid: string }) => a.sid),
    [desktop.session_id],
  );
  assert.deepEqual(await (await notify(h, station, [notice(["alice@example.test"])])).json(), { sent: 0 });

  await account.expire(desktop.session_id, "idle");

  assert.deepEqual(await account.activePresence(), []);
  assert.deepEqual(await (await notify(h, station, [notice(["alice@example.test"])])).json(), { sent: 1 });
  assert.equal(sent.filter((r) => r.url === endpoint).length, 1);
});

test("pruning an expired desktop session drops its presence so push notifications resume", async (t) => {
  const { h, sent, desktop, workspaceId, station, endpoint, account, chat } = await setupPush(t);

  assert.equal((await presence(h, desktop, { focused: true, app: "desktop", workspace: workspaceId, chat })).status, 204);
  assert.deepEqual(await (await notify(h, station, [notice(["alice@example.test"])])).json(), { sent: 0 });

  await account.expire(desktop.session_id, "absolute");
  await account.sweepSessions();

  assert.ok(!(await account.statistics()).account.some((s: { id: string }) => s.id === desktop.session_id));
  assert.deepEqual(await account.activePresence(), []);
  assert.deepEqual(await (await notify(h, station, [notice(["alice@example.test"])])).json(), { sent: 1 });
  assert.equal(sent.filter((r) => r.url === endpoint).length, 1);
});

test("pruning one expired desktop session preserves another live desktop session's focus presence", async (t) => {
  const { h, desktop, workspaceId, station, account, chat } = await setupPush(t);
  const otherDesktop = await h.login("alice");

  assert.equal((await presence(h, desktop, { focused: true, app: "desktop", workspace: workspaceId, chat })).status, 204);
  assert.equal((await presence(h, otherDesktop, { focused: true, app: "web", workspace: workspaceId, chat })).status, 204);

  await account.expire(desktop.session_id, "idle");
  await account.sweepSessions();

  assert.deepEqual(
    (await account.activePresence()).map((a: { sid: string }) => a.sid),
    [otherDesktop.session_id],
  );
  assert.deepEqual(await (await notify(h, station, [notice(["alice@example.test"])])).json(), { sent: 0 });
});
