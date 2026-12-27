// Deterministic unit tests for cloud/src/api.ts reliability guards:
// - GET /v1/workspaces/:ws/lock?after= blank/whitespace query parsing
// - POST /v1/workspaces/:ws/lock/requests/:id/ready best-effort push isolation
// - mailAdded retry & best-effort mailFailed recording after committed writes
// - unread DO response body cancellation in GET /v1/events (403) and blockAccount (404 fallback)
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import esbuild from "esbuild";
import { exportPKCS8, generateKeyPair } from "jose";

interface ApiBundle {
  api: (request: Request, env: unknown, url: URL) => Promise<Response | null>;
  blockAccount: (env: unknown, sub: string, on: boolean) => Promise<Response>;
  mailAdded: (
    env: unknown,
    lang: "en" | "zh",
    workspace: string,
    mail: { to: Array<{ email: string; joined: boolean }>; inviter: string; workspace: string },
  ) => Promise<string[]>;
  signToken: (env: unknown, type: "access" | "refresh", claims: Record<string, unknown>, expires: number) => Promise<string>;
  nowSeconds: () => number;
}

let cachedBundle: Promise<ApiBundle> | null = null;
let bundleDir: string | null = null;

after(() => {
  if (bundleDir) rmSync(bundleDir, { recursive: true, force: true });
});

function loadBundle(): Promise<ApiBundle> {
  if (!cachedBundle) {
    cachedBundle = (async () => {
      const cloudSrc = resolve(dirname(fileURLToPath(import.meta.url)), "../src");
      const cfStubPlugin: esbuild.Plugin = {
        name: "cf-stubs",
        setup(build) {
          build.onResolve({ filter: /^cloudflare:/ }, (args) => ({
            path: args.path,
            namespace: "cf-stub",
          }));
          build.onLoad({ filter: /.*/, namespace: "cf-stub" }, (args) => {
            if (args.path === "cloudflare:workers") {
              return {
                loader: "js",
                contents: `export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }`,
              };
            }
            return {
              loader: "js",
              contents: `export const connect = () => { throw new Error("cloudflare:sockets stub"); };`,
            };
          });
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
          contents: `
            export { api, blockAccount, mailAdded } from "./api.ts";
            export { signToken, nowSeconds } from "./auth.ts";
          `,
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
      const code = built.outputFiles[0]!.text;
      bundleDir = mkdtempSync(join(tmpdir(), "stillfail-api-guards-"));
      copyFileSync(resolve(cloudSrc, "../../pion/rules/js/rules.wasm"), join(bundleDir, "rules.wasm"));
      const file = join(bundleDir, "bundle.mjs");
      writeFileSync(file, code, "utf8");
      return (await import(pathToFileURL(file).href)) as ApiBundle;
    })();
  }
  return cachedBundle;
}

const ORIGIN = "https://app.still.fail";
const WS_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const SID = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const SIGNING_KEY = "k".repeat(64);

function trackedResponse(status: number, bodyText: string): { response: Response; cancelled: () => boolean } {
  let didCancel = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(bodyText));
    },
    cancel() {
      didCancel = true;
    },
  });
  return {
    response: new Response(stream, { status, headers: { "content-type": "application/json" } }),
    cancelled: () => didCancel,
  };
}

test("GET /v1/workspaces/:ws/lock treats blank or whitespace ?after= as -1 instead of 0", async () => {
  const { api, signToken, nowSeconds } = await loadBundle();
  const seenAfter: number[] = [];
  const env = {
    PUBLIC_ORIGIN: ORIGIN,
    AUTH_SIGNING_KEY: SIGNING_KEY,
    ACCOUNTS: {
      getByName: () => ({
        live: async () => true as const,
      }),
    },
    DIRECTORY: {
      getByName: () => ({
        lock: async (_sub: string, _ws: string, after: number) => {
          seenAfter.push(after);
          return { head: null, entries: [] };
        },
      }),
    },
  };
  const token = await signToken(env, "access", { sub: "u1", email: "alice@example.com", name: "Alice", sid: SID }, nowSeconds() + 300);

  for (const query of ["", "?after=", "?after=%20%20", "?after=abc", "?after=1.5", "?after=0", "?after=5", "?after=-1"]) {
    const url = new URL(`${ORIGIN}/v1/workspaces/${WS_ID}/lock${query}`);
    const res = await api(new Request(url, { headers: { authorization: `Bearer ${token}` } }), env, url);
    assert.equal(res?.status, 200, query);
  }

  assert.deepEqual(seenAfter, [-1, -1, -1, -1, -1, 0, 5, -1]);
});

test("POST /v1/workspaces/:ws/lock/requests/:id/ready preserves delivered sent count when dropPush or pushApps fails", async (t) => {
  const { api, signToken, nowSeconds } = await loadBundle();
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const apnsKey = JSON.stringify({ keyId: "KID1234567", teamId: "TEAM123456", key: await exportPKCS8(privateKey), topic: "fail.still.iphone" });

  const liveToken = "11".repeat(32);
  const goneToken = "22".repeat(32);
  const realFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (reqUrl.endsWith(`/${liveToken}`)) return new Response("", { status: 200 });
    if (reqUrl.endsWith(`/${goneToken}`)) return new Response(JSON.stringify({ reason: "Unregistered" }), { status: 410 });
    throw new Error(`unexpected fetch: ${reqUrl}`);
  }) as typeof fetch;

  let dropCalls = 0;
  let pushAppsCalls = 0;
  let readyCommitted = false;
  const devices = [
    // Live device stored under an older bundle id triggers both successful delivery and pushApps write-back.
    { id: "p1", kind: "apns" as const, token: liveToken, sandbox: false, app: "fail.still.old", lang: "en" as const, shows: null },
    // Gone device returns 410 and triggers dropPush cleanup.
    { id: "p2", kind: "apns" as const, token: goneToken, sandbox: false, app: "fail.still.iphone", lang: "en" as const, shows: null },
  ];
  const env = {
    PUBLIC_ORIGIN: ORIGIN,
    AUTH_SIGNING_KEY: SIGNING_KEY,
    APNS_KEY: apnsKey,
    ACCOUNTS: { getByName: () => ({ live: async () => true as const }) },
    DIRECTORY: {
      getByName: () => ({
        readyLockRequest: async () => {
          readyCommitted = true;
          return { notify: { devices, title: "Team", name: "Alice", tag: "req-1" }, cooled: false, off: false };
        },
        requestLock: async () => ({ base: "ab".repeat(32), created_at: nowSeconds() }),
        lockRequestNotify: async () => ({
          notify: { devices, title: "Team", name: "Alice", tag: "approve:u1" },
          cooled: false,
        }),
        dropPush: async () => {
          dropCalls++;
          throw new Error("dropPush directory reset");
        },
        pushApps: async () => {
          pushAppsCalls++;
          throw new Error("pushApps directory reset");
        },
      }),
    },
  };
  const token = await signToken(env, "access", { sub: "u1", email: "alice@example.com", name: "Alice", sid: SID }, nowSeconds() + 300);

  // Ready endpoint: 1 device delivered + 1 gone; cleanup failures must not erase sent: 1.
  const readyUrl = new URL(`${ORIGIN}/v1/workspaces/${WS_ID}/lock/requests/${"ab".repeat(32)}/ready`);
  const readyRes = await api(new Request(readyUrl, { method: "POST", headers: { authorization: `Bearer ${token}` } }), env, readyUrl);
  assert.equal(readyCommitted, true);
  assert.equal(readyRes?.status, 200);
  assert.deepEqual(await readyRes?.json(), { sent: 1, noted: true });
  assert.equal(dropCalls, 1);
  assert.equal(pushAppsCalls, 1);

  // Ask endpoint: same non-empty targets with failing cleanup must preserve notified: 1.
  const askUrl = new URL(`${ORIGIN}/v1/workspaces/${WS_ID}/lock/requests`);
  const askRes = await api(
    new Request(askUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    }),
    env,
    askUrl,
  );
  assert.equal(askRes?.status, 200);
  assert.equal(((await askRes?.json()) as { notified: number }).notified, 1);
  assert.equal(dropCalls, 2);
  assert.equal(pushAppsCalls, 2);
});

test("mailAdded retries success-only mailFailed once, never blindly retries failed batches, and omits unrecorded unmailed", async () => {
  const { mailAdded } = await loadBundle();

  // Case 1: all emails succeeded -> retryable DO reset on mailFailed retries once and clears retries cleanly.
  let okAttempts = 0;
  let okRecorded: { workspace: string; failed: string[]; ok: string[] } | null = null;
  const envOk = {
    PUBLIC_ORIGIN: ORIGIN,
    EMAIL_FROM: "noreply@still.fail",
    EMAIL: { send: async () => ({ messageId: "m1" }) },
    DIRECTORY: {
      getByName: () => ({
        mailFailed: async (workspace: string, failed: string[], ok: string[]) => {
          okAttempts++;
          if (okAttempts === 1) throw Object.assign(new Error("durable object reset"), { retryable: true });
          okRecorded = { workspace, failed, ok };
        },
      }),
    },
  };
  const resOk = await mailAdded(envOk, "en", WS_ID, {
    to: [{ email: "ok@example.com", joined: true }],
    inviter: "Alice",
    workspace: "Team",
  });
  assert.equal(okAttempts, 2);
  assert.deepEqual(resOk, []);
  assert.deepEqual(okRecorded, { workspace: WS_ID, failed: [], ok: ["ok@example.com"] });

  // Case 2: failed email + mailFailed succeeds -> returns failed list so client knows retry is stored.
  let failRecorded: { workspace: string; failed: string[]; ok: string[] } | null = null;
  const envFailRecorded = {
    PUBLIC_ORIGIN: ORIGIN,
    EMAIL_FROM: "noreply@still.fail",
    EMAIL: {
      send: async (msg: { to: string }) => {
        if (msg.to === "fail@example.com") throw new Error("smtp_down");
        return { messageId: "m1" };
      },
    },
    DIRECTORY: {
      getByName: () => ({
        mailFailed: async (workspace: string, failed: string[], ok: string[]) => {
          failRecorded = { workspace, failed, ok };
        },
      }),
    },
  };
  const resRecorded = await mailAdded(envFailRecorded, "en", WS_ID, {
    to: [
      { email: "ok@example.com", joined: true },
      { email: "fail@example.com", joined: false },
    ],
    inviter: "Alice",
    workspace: "Team",
  });
  assert.deepEqual(resRecorded, ["fail@example.com"]);
  assert.deepEqual(failRecorded, { workspace: WS_ID, failed: ["fail@example.com"], ok: ["ok@example.com"] });

  // Case 3: failed email + mailFailed throws retryable error -> no blind retry and returns [] instead of promising resend.
  let failAttempts = 0;
  const envFailDown = {
    ...envFailRecorded,
    DIRECTORY: {
      getByName: () => ({
        mailFailed: async () => {
          failAttempts++;
          throw Object.assign(new Error("durable object reset"), { retryable: true });
        },
      }),
    },
  };
  const resDown = await mailAdded(envFailDown, "en", WS_ID, {
    to: [{ email: "fail@example.com", joined: false }],
    inviter: "Alice",
    workspace: "Team",
  });
  assert.equal(failAttempts, 1);
  assert.deepEqual(resDown, []);
});

test("GET /v1/events cancels unread 403 DO response body before returning not_beta", async () => {
  const { api, signToken, nowSeconds } = await loadBundle();
  const upstream = trackedResponse(403, JSON.stringify({ error: "not_beta" }));
  const env = {
    PUBLIC_ORIGIN: ORIGIN,
    AUTH_SIGNING_KEY: SIGNING_KEY,
    ACCOUNTS: {
      getByName: () => ({
        fetch: async () => upstream.response,
      }),
    },
  };
  const token = await signToken(env, "access", { sub: "u1", email: "alice@example.com", name: "Alice", sid: SID }, nowSeconds() + 300);
  const url = new URL(`${ORIGIN}/v1/events`);
  const req = new Request(url, {
    headers: {
      upgrade: "websocket",
      "sec-websocket-protocol": `stillfail-events, stillfail-token.${token}`,
    },
  });
  const res = await api(req, env, url);
  assert.equal(res?.status, 403);
  assert.equal(((await res?.json()) as { error: string }).error, "not_beta");
  assert.equal(upstream.cancelled(), true);
});

test("blockAccount cancels unread 404 Account DO response body on directory profile fallback", async () => {
  const { blockAccount } = await loadBundle();
  const upstream = trackedResponse(404, JSON.stringify({ error: "not_found" }));
  let blockedCalls = 0;
  const env = {
    ACCOUNTS: {
      getByName: () => ({
        administer: async () => upstream.response,
      }),
    },
    DIRECTORY: {
      getByName: () => ({
        identityProfile: async () => ({ name: "Alice", blocked: false }),
        setBlocked: async () => {
          blockedCalls++;
        },
      }),
    },
  };
  const res = await blockAccount(env, "u1", true);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { blocked: true });
  assert.equal(blockedCalls, 1);
  assert.equal(upstream.cancelled(), true);
});
