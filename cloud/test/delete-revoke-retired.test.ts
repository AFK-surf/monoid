// DELETE /v1/me must erase Account DO and revoke Apple refresh tokens.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import esbuild from "esbuild";

interface DeleteBundle {
  api: (request: Request, env: unknown, url: URL) => Promise<Response | null>;
  signToken: (env: unknown, type: "access" | "refresh", claims: Record<string, unknown>, expires: number) => Promise<string>;
  sealAppleToken: (env: unknown, token: string) => Promise<string>;
  nowSeconds: () => number;
}

let cachedBundle: Promise<DeleteBundle> | null = null;
let bundleDir: string | null = null;

after(() => {
  if (bundleDir) rmSync(bundleDir, { recursive: true, force: true });
});

function loadBundle(): Promise<DeleteBundle> {
  if (!cachedBundle) {
    cachedBundle = (async () => {
      const cloudSrc = resolve(dirname(fileURLToPath(import.meta.url)), "../src");
      const cfStubPlugin: esbuild.Plugin = {
        name: "cf-stubs",
        setup(build) {
          build.onResolve({ filter: /^cloudflare:/ }, (args) => ({ path: args.path, namespace: "cf-stub" }));
          build.onLoad({ filter: /.*/, namespace: "cf-stub" }, (args) => ({
            loader: "js",
            contents: args.path === "cloudflare:workers"
              ? `export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }`
              : `export const connect = () => { throw new Error("cloudflare:sockets stub"); };`,
          }));
          build.onResolve({ filter: /\.wasm$/ }, (args) => ({ path: resolve(args.resolveDir, args.path), namespace: "wasm-inline" }));
          build.onLoad({ filter: /.*/, namespace: "wasm-inline" }, (args) => ({
            loader: "js",
            contents: `export default new WebAssembly.Module(Buffer.from(${JSON.stringify(readFileSync(args.path).toString("base64"))}, "base64"));`,
          }));
        },
      };
      const built = await esbuild.build({
        stdin: {
          contents: `
            export { api } from "./api.ts";
            export { signToken, nowSeconds } from "./auth.ts";
            export { sealAppleToken } from "./apple.ts";
          `,
          resolveDir: cloudSrc,
          loader: "ts",
        },
        bundle: true,
        loader: { ".html": "text" },
        write: false,
        platform: "node",
        format: "esm",
        banner: { js: 'import { createRequire } from "node:module"; const require = createRequire("file:///worker.js");' },
        plugins: [cfStubPlugin],
      });
      bundleDir = mkdtempSync(join(tmpdir(), "stillfail-delete-revoke-"));
      copyFileSync(resolve(cloudSrc, "../../pion/rules/js/rules.wasm"), join(bundleDir, "rules.wasm"));
      const file = join(bundleDir, "bundle.mjs");
      writeFileSync(file, built.outputFiles[0]!.text, "utf8");
      return (await import(pathToFileURL(file).href)) as DeleteBundle;
    })();
  }
  return cachedBundle;
}

const ORIGIN = "https://app.still.fail";
const SID = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const SIGNING_KEY = "k".repeat(64);
const APPLE_KEY_PEM = generateKeyPairSync("ec", { namedCurve: "P-256" })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();

test("DELETE /v1/me erases Account DO and revokes Apple refresh tokens", async () => {
  const b = await loadBundle();
  const events: string[] = [];
  const dir = {
    checkDeleteAccount: async () => ({ ok: true as const }),
    beginDeleteAccount: async () => ({ alreadyDeleted: false, wasDeleting: false }),
    renewDeleteAccount: async () => ({ ok: true as const }),
    releaseDeleteAccount: async () => ({ ok: true as const }),
    deleteAccount: async (sub: string) => {
      events.push(`deleteAccount:${sub}`);
      return { appleTokens: [sealedApple] };
    },
  };
  const account = {
    live: async () => true,
    instanceIdForSession: async () => "inst-test",
    erase: async () => { events.push("accountErase"); },
  };
  const env = {
    PUBLIC_ORIGIN: ORIGIN,
    AUTH_SIGNING_KEY: SIGNING_KEY,
    GOOGLE_CLIENT_ID: "gid",
    GOOGLE_CLIENT_SECRET: "gsecret",
    APPLE_CLIENT_ID: "fail.still.web",
    APPLE_TEAM_ID: "TEAM123456",
    APPLE_KEY_ID: "KEY1234567",
    APPLE_PRIVATE_KEY: APPLE_KEY_PEM,
    DIRECTORY: { getByName: () => dir },
    ACCOUNTS: { getByName: () => account },
  };
  const sealedApple = await b.sealAppleToken(env, "apple_rt_ok");
  const token = await b.signToken(env, "access", { sub: "sub-alice", email: "alice@example.test", name: "Alice", sid: SID }, b.nowSeconds() + 60);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === "https://appleid.apple.com/auth/revoke") {
      events.push("appleRevoke");
      return new Response(null, { status: 200 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof globalThis.fetch;
  try {
    const req = new Request(`${ORIGIN}/v1/me`, { method: "DELETE", headers: { authorization: `Bearer ${token}` } });
    const response = await b.api(req, env, new URL(req.url));
    assert.ok(response);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { deleted: true });
    assert.deepEqual(events, ["deleteAccount:sub-alice", "accountErase", "appleRevoke"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
