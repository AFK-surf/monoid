// Deterministic unit tests for cloud/src/relay-worker.ts reliability guards:
// - relayAccess trimming RELAY_ACCESS and deduplicating RELAY_TOKEN_KEYS
// - relayTokenOf handling multi-space / whitespace-padded Bearer headers and ?token=
// - HEAD support on /ping and /generate_204
// - cancelling unread upstream response bodies (and closing unexpected sockets) on non-101 /relay answers
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import esbuild from "esbuild";

interface RelayWorkerBundle {
  default: {
    fetch: (request: Request, env: unknown) => Promise<Response>;
  };
  relayAccess: (env: { RELAY_ACCESS?: string; RELAY_TOKEN_KEYS?: string }) => {
    RELAY_ACCESS: string;
    RELAY_TOKEN_KEYS: string;
  };
  relayTokenOf: (request: Request, url: URL) => string | null;
}

let cachedBundle: Promise<RelayWorkerBundle> | null = null;
let bundleDir: string | null = null;

after(() => {
  if (bundleDir) rmSync(bundleDir, { recursive: true, force: true });
});

function loadBundle(): Promise<RelayWorkerBundle> {
  if (!cachedBundle) {
    cachedBundle = (async () => {
      const cloudSrc = resolve(dirname(fileURLToPath(import.meta.url)), "../src");
      const stubPlugin: esbuild.Plugin = {
        name: "relay-worker-stubs",
        setup(build) {
          build.onResolve({ filter: /^(?:cloudflare:|@cloudflare\/containers$)/ }, (args) => ({
            path: args.path,
            namespace: "cf-stub",
          }));
          build.onLoad({ filter: /.*/, namespace: "cf-stub" }, (args) => {
            if (args.path === "@cloudflare/containers") {
              return {
                loader: "js",
                contents: `export class Container { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }`,
              };
            }
            return {
              loader: "js",
              contents: `export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }`,
            };
          });
        },
      };
      const built = await esbuild.build({
        stdin: {
          contents: `
            export { default, relayAccess, relayTokenOf } from "./relay-worker.ts";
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
        plugins: [stubPlugin],
      });
      bundleDir = mkdtempSync(join(tmpdir(), "stillfail-relay-worker-guards-"));
      const file = join(bundleDir, "bundle.mjs");
      writeFileSync(file, built.outputFiles[0]!.text, "utf8");
      return (await import(pathToFileURL(file).href)) as RelayWorkerBundle;
    })();
  }
  return cachedBundle;
}

const ORIGIN = "https://app.still.fail";
const KEY1 = "A".repeat(43);
const KEY2 = "B".repeat(43);

function makeRelayJwt(typ: string): string {
  const b64u = (s: string) => Buffer.from(s, "utf8").toString("base64url");
  const head = b64u(JSON.stringify({ alg: "EdDSA", typ }));
  const payload = b64u(JSON.stringify({ sub: "ep1" }));
  const sig = "s".repeat(86);
  return `${head}.${payload}.${sig}`;
}

test("relayAccess trims RELAY_ACCESS and deduplicates RELAY_TOKEN_KEYS", async () => {
  const { relayAccess } = await loadBundle();
  assert.deepEqual(
    relayAccess({ RELAY_ACCESS: " enforce\n", RELAY_TOKEN_KEYS: ` ${KEY1}, ${KEY1} , invalid, ${KEY2} ` }),
    { RELAY_ACCESS: "enforce", RELAY_TOKEN_KEYS: `${KEY1},${KEY2}` },
  );
  assert.deepEqual(
    relayAccess({ RELAY_ACCESS: "  observe  ", RELAY_TOKEN_KEYS: KEY1 }),
    { RELAY_ACCESS: "observe", RELAY_TOKEN_KEYS: KEY1 },
  );
  assert.deepEqual(
    relayAccess({ RELAY_ACCESS: "unknown", RELAY_TOKEN_KEYS: KEY1 }),
    { RELAY_ACCESS: "off", RELAY_TOKEN_KEYS: "" },
  );
});

test("relayTokenOf accepts multi-space Bearer headers and whitespace-padded query tokens", async () => {
  const { relayTokenOf } = await loadBundle();
  const token = makeRelayJwt("stillfail-relay+jwt");
  const other = makeRelayJwt("JWT");

  const url = new URL(`${ORIGIN}/relay`);
  assert.equal(relayTokenOf(new Request(url, { headers: { authorization: `Bearer   ${token}` } }), url), token);
  assert.equal(relayTokenOf(new Request(url, { headers: { authorization: `Bearer ${other}` } }), url), null);

  const queryUrl = new URL(`${ORIGIN}/relay?token=${encodeURIComponent(`  ${token}  `)}`);
  assert.equal(relayTokenOf(new Request(queryUrl), queryUrl), token);
});

test("/ping and /generate_204 answer HEAD probes in addition to GET", async () => {
  const { default: worker } = await loadBundle();
  const env = { PUBLIC_ORIGIN: ORIGIN };

  const headPing = await worker.fetch(new Request(`${ORIGIN}/ping`, { method: "HEAD" }), env);
  assert.equal(headPing.status, 200);
  assert.equal(headPing.headers.get("access-control-allow-origin"), "*");
  assert.equal(await headPing.text(), "");

  const head204 = await worker.fetch(
    new Request(`${ORIGIN}/generate_204`, { method: "HEAD", headers: { "x-iroh-challenge": "probe_1" } }),
    env,
  );
  assert.equal(head204.status, 204);
  assert.equal(head204.headers.get("x-iroh-response"), "response probe_1");
});

test("/relay cancels unread upstream response body and closes unexpected sockets on non-101", async () => {
  const { default: worker } = await loadBundle();
  let bodyCancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("backend error"));
    },
    cancel() {
      bodyCancelled = true;
    },
  });
  let wsAccepted = false;
  let wsClosed = false;
  const unexpectedWs = {
    accept() {
      wsAccepted = true;
    },
    close() {
      wsClosed = true;
    },
  };
  const upstream = new Response(stream, { status: 503 });
  Object.defineProperty(upstream, "webSocket", { value: unexpectedWs });

  const env = {
    PUBLIC_ORIGIN: ORIGIN,
    RELAY_BUDGET: {
      getByName: () => ({
        admit: async () => null,
      }),
    },
    RELAY: {
      getByName: () => ({
        fetch: async () => upstream,
      }),
    },
  };

  const res = await worker.fetch(
    new Request(`${ORIGIN}/relay`, { headers: { upgrade: "websocket", "sec-websocket-protocol": "iroh-relay" } }),
    env,
  );
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { error: "relay_unavailable" });
  assert.equal(bodyCancelled, true);
  assert.equal(wsAccepted, true);
  assert.equal(wsClosed, true);
});
