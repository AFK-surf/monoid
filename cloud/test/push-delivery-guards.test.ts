import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import esbuild from "esbuild";
import { exportPKCS8, generateKeyPair } from "jose";
import type { PushDevice, PushRegistration } from "../src/directory/types.ts";
import type { Env } from "../src/env.ts";
import type { PushHooks, PushNotifyOutcome } from "../src/push.ts";
import { harness, type OutboundRequest } from "./harness.ts";

interface PushBundle {
  stationNotify: (request: Request, env: Env, ctx?: Pick<ExecutionContext, "waitUntil">, hooks?: PushHooks) => Promise<Response>;
  pushStationMissedSchedule: (env: Env, station: string, dueGen: number, stillCurrent: () => boolean, hooks?: PushHooks) => Promise<"sent" | "stale" | "skipped">;
}

let cachedPushBundle: Promise<PushBundle> | null = null;
let pushBundleDir: string | null = null;

after(() => {
  if (pushBundleDir) rmSync(pushBundleDir, { recursive: true, force: true });
});

function loadPushBundle(): Promise<PushBundle> {
  if (!cachedPushBundle) {
    cachedPushBundle = (async () => {
      const cloudSrc = resolve(dirname(fileURLToPath(import.meta.url)), "../src");
      const cfStubPlugin: esbuild.Plugin = {
        name: "cf-stubs",
        setup(build) {
          build.onResolve({ filter: /^cloudflare:/ }, (args) => ({
            path: args.path,
            namespace: "cf-stub",
          }));
          build.onLoad({ filter: /.*/, namespace: "cf-stub" }, (args) => ({
            loader: "js",
            contents:
              args.path === "cloudflare:workers"
                ? "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }"
                : 'export const connect = () => { throw new Error("cloudflare:sockets stub"); };',
          }));
          build.onResolve({ filter: /\.wasm$/ }, (args) => ({
            path: resolve(args.resolveDir, args.path),
            namespace: "wasm-inline",
          }));
          build.onLoad({ filter: /.*/, namespace: "wasm-inline" }, (args) => ({
            loader: "js",
            contents: `export default new WebAssembly.Module(Buffer.from(${JSON.stringify(readFileSync(args.path).toString("base64"))}, "base64"));`,
          }));
        },
      };
      const built = await esbuild.build({
        stdin: {
          contents: 'export { pushStationMissedSchedule, stationNotify } from "./push.ts";',
          resolveDir: cloudSrc,
          loader: "ts",
        },
        bundle: true,
        write: false,
        platform: "node",
        format: "esm",
        banner: {
          js: 'import { createRequire } from "node:module"; const require = createRequire("file:///worker.js");',
        },
        plugins: [cfStubPlugin],
      });
      pushBundleDir = mkdtempSync(join(tmpdir(), "stillfail-push-guards-"));
      copyFileSync(resolve(cloudSrc, "../../pion/rules/js/rules.wasm"), join(pushBundleDir, "rules.wasm"));
      const file = join(pushBundleDir, "bundle.mjs");
      writeFileSync(file, built.outputFiles[0]!.text, "utf8");
      return (await import(pathToFileURL(file).href)) as PushBundle;
    })();
  }
  return cachedPushBundle;
}

const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");
const encoder = new TextEncoder();

async function makePushCreds() {
  const apnsPair = await generateKeyPair("ES256", { extractable: true });
  const apns = JSON.stringify({
    keyId: "KEY1234567",
    teamId: "TEAM123456",
    key: await exportPKCS8(apnsPair.privateKey),
    topic: "fail.still.iphone",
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
  const carol = await h.login("carol");
  const created = await h.as(alice)("POST", "/v1/workspaces", { name: "PushGuards" });
  assert.equal(created.status, 200);
  const ws = ((await created.json()) as { id: string }).id;
  assert.equal(
    (await h.as(alice)("POST", `/v1/workspaces/${ws}/members`, { emails: ["bob@example.test", "carol@example.test"], role: "member" })).status,
    200,
  );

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
  return { ws, alice, bob, carol, notify };
}

test("stationNotify accepts case/whitespace JSON content-type and rejects missing or oversized bodies with 400/413", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const { ws, notify } = await setupWorkspace(h);

  // Missing request body (request.body === null -> readText throws body_required at auth.ts:166) returns 400 invalid_request, not 413.
  const { stationNotify } = await loadPushBundle();
  const emptyRes = await stationNotify(
    new Request(`${h.origin}/v1/stations/notify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
    }),
    {} as Env,
  );
  assert.equal(emptyRes.status, 400);
  assert.deepEqual(await emptyRes.json(), { error: "invalid_request" });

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

test("DELETE /v1/push handles Pion client kind payloads for uppercase hex FCM/APNs and legacy APNs without kind", async (t) => {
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
  const { ws, alice, bob, carol, notify } = await setupWorkspace(h);

  const upperFcm = "A".repeat(64);
  const upperApns = "B".repeat(64);
  const legacyApns = "C".repeat(64);
  assert.equal((await h.as(alice)("POST", "/v1/push", { kind: "fcm", token: upperFcm })).status, 204);
  assert.equal((await h.as(bob)("POST", "/v1/push", { kind: "apns", token: upperApns })).status, 204);
  assert.equal((await h.as(carol)("POST", "/v1/push", { kind: "apns", token: legacyApns })).status, 204);

  // Real Pion client DELETE shapes carry stored kind alongside token.
  assert.equal((await h.as(alice)("DELETE", "/v1/push", { kind: "fcm", token: upperFcm })).status, 204);
  assert.equal((await h.as(bob)("DELETE", "/v1/push", { kind: "apns", token: upperApns })).status, 204);
  // Legacy APNs delete without kind still lowercases and removes Carol's APNs registration.
  assert.equal((await h.as(carol)("DELETE", "/v1/push", { token: legacyApns })).status, 204);

  const res = await notify({
    workspace: ws,
    notices: [{ to: ["alice@example.test", "bob@example.test", "carol@example.test"], kind: "done", session: "c-1", title: "T", text: "done", at: h.now() * 1000 }],
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { sent: 0 }, "all unregistered devices must stop receiving pushes");
  assert.equal(got.length, 0);
});

test("stationNotify returns 200 with sent count and deduplicated cleanup params when Directory cleanup rejects", async (t) => {
  const { apns } = await makePushCreds();
  const origin = "https://app.still.fail";
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const stationId = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (msg: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, encoder.encode(msg)));

  const okToken = "e1".repeat(32);
  const goneToken = "f2".repeat(32);
  const okDevice: PushRegistration = { id: "01ARZ3NDEKTSV4RRFFQ69G5FA1", lang: "en", shows: null, sub: "u_alice", sid: "s_1", kind: "apns", token: okToken, sandbox: false };
  const goneDevice: PushRegistration = { id: "01ARZ3NDEKTSV4RRFFQ69G5FA2", lang: "en", shows: null, sub: "u_bob", sid: "s_2", kind: "apns", token: goneToken, sandbox: false };

  const dropPushCalls: PushDevice[][] = [];
  const pushAppsCalls: { id?: string; token: string; app: string; kind?: "fcm" | "apns"; sandbox?: boolean }[][] = [];
  const dirStub = {
    pushTargets: async () => ({
      workspace: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      devices: { "alice@example.test": [okDevice], "bob@example.test": [goneDevice] },
    }),
    advanceActivities: async () => [],
    dropPush: async (devices: PushDevice[]) => {
      dropPushCalls.push(devices);
      throw new Error("directory_drop_failed");
    },
    pushApps: async (took: { id?: string; token: string; app: string; kind?: "fcm" | "apns"; sandbox?: boolean }[]) => {
      pushAppsCalls.push(took);
      throw new Error("directory_apps_failed");
    },
  };
  const env = {
    PUBLIC_ORIGIN: origin,
    APNS_KEY: apns,
    DIRECTORY: { getByName: () => dirStub },
    STATIONS: { getByName: () => ({ isStation: async () => true }) },
    ACCOUNTS: { getByName: () => ({ activePresence: async () => [] }) },
  } as unknown as Env;

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith(`/${okToken}`)) return new Response("", { status: 200 });
    if (url.endsWith(`/${goneToken}`)) return new Response(JSON.stringify({ reason: "Unregistered" }), { status: 410 });
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  const ts = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({
    workspace: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
    notices: [
      { to: ["alice@example.test", "bob@example.test"], kind: "done", session: "c-1", title: "T1", text: "one", at: ts * 1000 },
      { to: ["bob@example.test"], kind: "done", session: "c-2", title: "T2", text: "two", at: ts * 1000 + 1 },
    ],
  });
  const digest = hex(await crypto.subtle.digest("SHA-256", encoder.encode(body)));
  const signature = await sign(`stillfail-station-notify-v1:${origin}:${stationId}:${ts}:${digest}`);
  const request = new Request(`${origin}/v1/stations/notify`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-stillfail-station": stationId,
      "x-stillfail-ts": String(ts),
      "x-stillfail-signature": signature,
    },
    body,
  });

  const { stationNotify } = await loadPushBundle();
  const res = await stationNotify(request, env);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { sent: 1 });
  assert.equal(dropPushCalls.length, 1);
  assert.equal(dropPushCalls[0]!.length, 1, "repeated gone responses for the same device must be deduplicated");
  assert.equal(dropPushCalls[0]![0]!.kind, "apns");
  assert.equal((dropPushCalls[0]![0]! as Extract<PushDevice, { kind: "apns" }>).token, goneToken);
  assert.deepEqual(pushAppsCalls, [[{ id: okDevice.id, token: okToken, app: "fail.still.iphone", kind: "apns", sandbox: false }]]);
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

test("stationNotify without hooks logs each service's failures; with them, onDeliveryFailed and onNotifyDone are told instead", async (t) => {
  const { apns } = await makePushCreds();
  const origin = "https://app.still.fail";
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const stationId = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (msg: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, encoder.encode(msg)));
  const okToken = "a1".repeat(32);
  const failingToken = "b2".repeat(32);
  const device = (id: string, token: string): PushRegistration => ({ id, lang: "en", shows: null, sub: "u_alice", sid: "s_1", kind: "apns", token, sandbox: false });
  const env = {
    PUBLIC_ORIGIN: origin,
    APNS_KEY: apns,
    DIRECTORY: {
      getByName: () => ({
        pushTargets: async () => ({ workspace: "01ARZ3NDEKTSV4RRFFQ69G5FAV", devices: { "alice@example.test": [device("01ARZ3NDEKTSV4RRFFQ69G5FB1", okToken), device("01ARZ3NDEKTSV4RRFFQ69G5FB2", failingToken)] } }),
        advanceActivities: async () => [],
        dropPush: async () => {},
        pushApps: async () => {},
      }),
    },
    STATIONS: { getByName: () => ({ isStation: async () => true }) },
    ACCOUNTS: { getByName: () => ({ activePresence: async () => [] }) },
  } as unknown as Env;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith(`/${okToken}`)) return new Response("", { status: 200 });
    if (url.endsWith(`/${failingToken}`)) return new Response(JSON.stringify({ reason: "InternalServerError" }), { status: 500 });
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  const origWarn = console.warn;
  const warned: string[] = [];
  console.warn = (...args: unknown[]) => void warned.push(args.map(String).join(" "));
  t.after(() => {
    globalThis.fetch = origFetch;
    console.warn = origWarn;
  });
  const notifyRequest = async () => {
    const ts = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({ workspace: "01ARZ3NDEKTSV4RRFFQ69G5FAV", notices: [{ to: ["alice@example.test"], kind: "done", session: "c-1", title: "T", text: "one", at: ts * 1000 }] });
    const digest = hex(await crypto.subtle.digest("SHA-256", encoder.encode(body)));
    return new Request(`${origin}/v1/stations/notify`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-stillfail-station": stationId, "x-stillfail-ts": String(ts), "x-stillfail-signature": await sign(`stillfail-station-notify-v1:${origin}:${stationId}:${ts}:${digest}`) },
      body,
    });
  };
  const { stationNotify } = await loadPushBundle();

  const plain = await stationNotify(await notifyRequest(), env);
  assert.deepEqual([plain.status, await plain.json()], [200, { sent: 1 }]);
  const failedLines = warned.filter((line) => line.startsWith("push delivery failed:"));
  assert.equal(failedLines.length, 1);
  assert.deepEqual(JSON.parse(failedLines[0]!.slice("push delivery failed:".length)), { provider: "apns", status: 500, error: "InternalServerError", count: 1 });

  warned.length = 0;
  const failures: unknown[] = [];
  const outcomes: PushNotifyOutcome[] = [];
  const hooked = await stationNotify(await notifyRequest(), env, undefined, {
    onDeliveryFailed: async (list) => void failures.push(list),
    onNotifyDone: async (outcome, response) => {
      outcomes.push(outcome);
      assert.deepEqual(await response.clone().json(), { sent: 1 });
      return new Response(response.body, { status: response.status, headers: { ...Object.fromEntries(response.headers), "x-told": "yes" } });
    },
  });
  assert.deepEqual([hooked.status, hooked.headers.get("x-told"), await hooked.json()], [200, "yes", { sent: 1 }]);
  assert.deepEqual(warned.filter((line) => line.startsWith("push delivery failed:")), []);
  assert.deepEqual(failures, [[{ provider: "apns", status: 500, error: "InternalServerError", count: 1 }]]);
  assert.equal(outcomes.length, 1);
  const [outcome] = outcomes;
  const { timings, skipped, delivery, counts, ...told } = outcome!;
  assert.deepEqual({ ...told, startedAt: 0, endedAt: 0 }, { startedAt: 0, endedAt: 0, notices: 1, dismiss: 0, sent: 1, failed: 1, presenceTimedOut: false });
  assert.ok(outcome!.endedAt >= outcome!.startedAt);
  // Each step timed, and the station's one notice made some time before.
  assert.deepEqual(Object.keys(timings).sort(), ["deliverMs", "presenceMs", "stationLagMs", "targetsMs"]);
  assert.ok(Object.values(timings).every((ms) => Number.isFinite(ms) && ms >= 0));
  assert.deepEqual(skipped, { superseded: 0, muted: 0, resting: 0, quieted: 0 });
  assert.deepEqual(delivery, { sent: 1, failed: 1, gone: 0, apnsSent: 1, apnsFailed: 1, fcmSent: 0, fcmFailed: 0, webSent: 0, webFailed: 0 });
  // The flat numbers are the same numbers.
  assert.equal(counts["stillfail.push.apns_failed"], delivery.apnsFailed);
  assert.equal(counts["stillfail.push.sent"], delivery.sent);
  assert.equal(counts["stillfail.push.deliver_ms"], timings.deliverMs);
  assert.equal(counts["stillfail.push.station_lag_ms"], timings.stationLagMs);
  assert.equal(Object.keys(counts).length, 19);
});

test("stationNotify shows a device the words redactDevice gives instead of the notice, and without the hook the notice to every device", async (t) => {
  const { apns } = await makePushCreds();
  const origin = "https://app.still.fail";
  const workspace = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const stationId = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (msg: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, encoder.encode(msg)));
  const plainToken = "c3".repeat(32);
  const markedToken = "d4".repeat(32);
  const plain: PushRegistration = { id: "01ARZ3NDEKTSV4RRFFQ69G5FC1", lang: "en", shows: null, sub: "u_alice", sid: "s_1", kind: "apns", token: plainToken, sandbox: false };
  // (a field a downstream Directory keeps beside a registration: it changes nothing here without the hook)
  const marked: PushRegistration & { redacted?: true } = { ...plain, id: "01ARZ3NDEKTSV4RRFFQ69G5FC2", sid: "s_2", token: markedToken, redacted: true };
  const env = {
    PUBLIC_ORIGIN: origin,
    APNS_KEY: apns,
    DIRECTORY: {
      getByName: () => ({
        pushTargets: async () => ({ workspace, devices: { "alice@example.test": [plain, marked] } }),
        advanceActivities: async () => [],
        dropPush: async () => {},
        pushApps: async () => {},
      }),
    },
    STATIONS: { getByName: () => ({ isStation: async () => true }) },
    ACCOUNTS: { getByName: () => ({ activePresence: async () => [] }) },
  } as unknown as Env;
  const pushed = new Map<string, string>();
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const token = url.split("/").pop()!;
    if (token !== plainToken && token !== markedToken) throw new Error(`unexpected fetch: ${url}`);
    pushed.set(token, String(init?.body ?? ""));
    return new Response("", { status: 200 });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });
  const notifyRequest = async () => {
    const ts = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({ workspace, notices: [{ to: ["alice@example.test"], kind: "done", session: "c-1", title: "Secret chat", text: "secret words", at: ts * 1000 }] });
    const digest = hex(await crypto.subtle.digest("SHA-256", encoder.encode(body)));
    return new Request(`${origin}/v1/stations/notify`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-stillfail-station": stationId, "x-stillfail-ts": String(ts), "x-stillfail-signature": await sign(`stillfail-station-notify-v1:${origin}:${stationId}:${ts}:${digest}`) },
      body,
    });
  };
  const { stationNotify } = await loadPushBundle();

  // No hook: every device is shown the notice, the one a downstream cloud marked too.
  assert.deepEqual(await (await stationNotify(await notifyRequest(), env)).json(), { sent: 2 });
  assert.match(pushed.get(plainToken)!, /secret words/);
  assert.match(pushed.get(markedToken)!, /secret words/);

  // The hook decides for every device: its words for the one it names (no chat words, opening the workspace), the
  // notice for the others, the device marked too.
  pushed.clear();
  const asked: string[] = [];
  const hooks: PushHooks = {
    redactDevice: (device) => {
      asked.push(device.id);
      return device.id === plain.id ? { title: "Sign in to Acme", body: "Acme asks you to sign in again" } : null;
    },
  };
  assert.deepEqual(await (await stationNotify(await notifyRequest(), env, undefined, hooks)).json(), { sent: 2 });
  assert.deepEqual(asked.sort(), [plain.id, marked.id].sort());
  const redacted = pushed.get(plainToken)!;
  assert.match(redacted, /Sign in to Acme/);
  assert.match(redacted, /Acme asks you to sign in again/);
  assert.doesNotMatch(redacted, /secret/i);
  assert.match(redacted, new RegExp(`/w/${workspace}`));
  assert.match(pushed.get(markedToken)!, /secret words/);
});

test("a missed schedule's push shows a device the words redactDevice gives instead of the station's", async (t) => {
  const { apns } = await makePushCreds();
  const workspace = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const plainToken = "e5".repeat(32);
  const markedToken = "f6".repeat(32);
  const plain: PushRegistration = { id: "01ARZ3NDEKTSV4RRFFQ69G5FC3", lang: "en", shows: null, sub: "u_alice", sid: "s_1", kind: "apns", token: plainToken, sandbox: false };
  const marked: PushRegistration = { ...plain, id: "01ARZ3NDEKTSV4RRFFQ69G5FC4", sid: "s_2", token: markedToken };
  const env = {
    PUBLIC_ORIGIN: "https://app.still.fail",
    APNS_KEY: apns,
    DIRECTORY: {
      getByName: () => ({
        pushTargets: async () => ({ workspace, stationName: "Build box", managers: [plain, marked] }),
        dropPush: async () => {},
        pushApps: async () => {},
      }),
    },
  } as unknown as Env;
  const pushed = new Map<string, string>();
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    pushed.set(url.split("/").pop()!, String(init?.body ?? ""));
    return new Response("", { status: 200 });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });
  const { pushStationMissedSchedule } = await loadPushBundle();
  const asked: string[] = [];
  const hooks: PushHooks = {
    redactDevice: (device) => {
      asked.push(device.id);
      return device.id === marked.id ? { title: "Sign in to Acme", body: "Acme asks you to sign in again" } : null;
    },
  };
  assert.equal(await pushStationMissedSchedule(env, "a".repeat(64), 1, () => true, hooks), "sent");
  assert.deepEqual(asked.sort(), [plain.id, marked.id].sort());
  assert.match(pushed.get(plainToken)!, /Build box/);
  const redacted = pushed.get(markedToken)!;
  assert.match(redacted, /Sign in to Acme/);
  assert.match(redacted, /Acme asks you to sign in again/);
  assert.doesNotMatch(redacted, /Build box/);
  assert.match(redacted, new RegExp(`/w/${workspace}`));
});

test("hooks whose redactDevice needs more than a device gives are refused for it", () => {
  type Marked = PushRegistration & { marked: boolean };
  const wide: PushHooks<Marked> = { redactDevice: (device) => (device.marked ? { title: "Sign in to Acme", body: "Acme asks you to sign in again" } : null) };
  // @ts-expect-error a redactDevice reading `marked` cannot be handed a device without it
  const base: PushHooks = wide;
  assert.equal(typeof base.redactDevice, "function");
});
