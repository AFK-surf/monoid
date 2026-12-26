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

test("POST /v1/workspaces/:ws/lock/requests/:id/ready still succeeds when lockRequestPush throws", async () => {
  const { api, signToken, nowSeconds } = await loadBundle();
  let dirCalls = 0;
  let readyCommitted = false;
  const env = {
    PUBLIC_ORIGIN: ORIGIN,
    AUTH_SIGNING_KEY: SIGNING_KEY,
    ACCOUNTS: {
      getByName: () => ({
        live: async () => true as const,
      }),
    },
    DIRECTORY: {
      getByName: () => {
        dirCalls++;
        // First lookup serves the route handler; second lookup happens inside lockRequestPush.
        if (dirCalls > 1) throw new Error("push directory reset");
        return {
          readyLockRequest: async () => {
            readyCommitted = true;
            return {
              notify: { devices: [], title: "Team", name: "Alice", tag: "req-1" },
              cooled: false,
              off: false,
            };
          },
        };
      },
    },
  };
  const token = await signToken(env, "access", { sub: "u1", email: "alice@example.com", name: "Alice", sid: SID }, nowSeconds() + 300);
  const url = new URL(`${ORIGIN}/v1/workspaces/${WS_ID}/lock/requests/${"ab".repeat(32)}/ready`);
  const res = await api(new Request(url, { method: "POST", headers: { authorization: `Bearer ${token}` } }), env, url);

  assert.equal(readyCommitted, true);
  assert.equal(res?.status, 200);
  assert.deepEqual(await res?.json(), { sent: 0, noted: true });
});

test("mailAdded retries mailFailed once and returns failed list without throwing if recording still fails", async () => {
  const { mailAdded } = await loadBundle();

  // Case 1: mailFailed throws once (transient DO reset), retry succeeds.
  let attempts1 = 0;
  let recorded1: { workspace: string; failed: string[]; ok: string[] } | null = null;
  const envRetry = {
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
          attempts1++;
          if (attempts1 === 1) throw Object.assign(new Error("durable object reset"), { retryable: true });
          recorded1 = { workspace, failed, ok };
        },
      }),
    },
  };
  const res1 = await mailAdded(envRetry, "en", WS_ID, {
    to: [
      { email: "ok@example.com", joined: true },
      { email: "fail@example.com", joined: false },
    ],
    inviter: "Alice",
    workspace: "Team",
  });
  assert.equal(attempts1, 2);
  assert.deepEqual(res1, ["fail@example.com"]);
  assert.deepEqual(recorded1, { workspace: WS_ID, failed: ["fail@example.com"], ok: ["ok@example.com"] });

  // Case 2: mailFailed throws a retryable error on both attempts; mailAdded still returns failed without failing the committed write.
  let attempts2 = 0;
  const envDown = {
    ...envRetry,
    DIRECTORY: {
      getByName: () => ({
        mailFailed: async () => {
          attempts2++;
          throw Object.assign(new Error("durable object reset"), { retryable: true });
        },
      }),
    },
  };
  const res2 = await mailAdded(envDown, "en", WS_ID, {
    to: [{ email: "fail@example.com", joined: false }],
    inviter: "Alice",
    workspace: "Team",
  });
  assert.equal(attempts2, 2);
  assert.deepEqual(res2, ["fail@example.com"]);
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
