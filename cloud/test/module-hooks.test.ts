// The optional hooks a cloud running these modules may add (src/move.ts, src/password.ts, src/status.ts,
// src/changelog.ts): what each is told and when, and that without them each does as it did.
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import esbuild from "esbuild";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../src");
const ORIGIN = "https://cloud.example.test";

type Modules = {
  moveApi: (request: Request, env: unknown, path: string, hooks?: object) => Promise<Response>;
  passwordSignIn: (env: unknown, request: Request, consumeRate: (request: Request) => Promise<boolean>) => Promise<Response>;
  checkServices: (env: unknown, full: string[], hooks?: object) => Promise<void>;
  receiveReleased: (request: Request, env: unknown, hooks?: object) => Promise<Response>;
  serveChangelog: (request: Request, env: unknown, ctx?: unknown, hooks?: object) => Promise<Response>;
};

let dir: string | null = null;
after(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** The modules bundled for Node, Cloudflare's own modules stood in for (as push-delivery-guards.test.ts does). */
const modules: Promise<Modules> = (async () => {
  const stubs: esbuild.Plugin = {
    name: "cf-stubs",
    setup(build) {
      build.onResolve({ filter: /^cloudflare:/ }, (args) => ({ path: args.path, namespace: "cf-stub" }));
      build.onLoad({ filter: /.*/, namespace: "cf-stub" }, (args) => ({
        loader: "js",
        contents: args.path === "cloudflare:workers"
          ? "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }"
          : 'export const connect = () => { throw new Error("cloudflare:sockets stub"); };',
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
      contents: [
        'export { moveApi } from "./move.ts";',
        'export { passwordSignIn } from "./password.ts";',
        'export { checkServices, receiveReleased } from "./status.ts";',
        'export { serveChangelog } from "./changelog.ts";',
      ].join("\n"),
      resolveDir: SRC,
      loader: "ts",
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    banner: { js: 'import { createRequire } from "node:module"; const require = createRequire("file:///worker.js");' },
    plugins: [stubs],
  });
  dir = mkdtempSync(join(tmpdir(), "stillfail-module-hooks-"));
  copyFileSync(resolve(SRC, "../../pion/rules/js/rules.wasm"), join(dir, "rules.wasm"));
  const file = join(dir, "bundle.mjs");
  writeFileSync(file, built.outputFiles[0]!.text, "utf8");
  return (await import(pathToFileURL(file).href)) as Modules;
})();

/** console.warn's lines while `run` runs. */
async function warned(run: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const was = console.warn;
  console.warn = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  try {
    await run();
  } finally {
    console.warn = was;
  }
  return lines;
}

const TOKEN = "t".repeat(43);

function moveEnv() {
  return {
    ADMIN_TOKEN: TOKEN,
    MOVING: "1",
    DIRECTORY: { getByName: () => ({ moveAccounts: async () => ["a", "b"], moveExport: async () => ({ users: [] }) }) },
    ACCOUNTS: { getByName: (sub: string) => ({ moveExport: async () => ({ sub }) }) },
  };
}
const moveCall = (token: string) => new Request(`${ORIGIN}/v1/admin/move/export`, { method: "POST", headers: { authorization: `Bearer ${token}` } });

test("moving: a refused call is told to onDenied in place of the console line, and an export's size to onExported", async () => {
  const { moveApi } = await modules;
  const path = "/v1/admin/move/export";
  let refused: Response | undefined;
  const lines = await warned(async () => (refused = await moveApi(moveCall("wrong"), moveEnv(), path)));
  assert.equal(refused!.status, 401);
  assert.deepEqual(lines, [`move denied: ${JSON.stringify({ path, method: "POST", status: 401, reason: "invalid_admin_token" })}`]);

  const denied: unknown[] = [];
  const quiet = await warned(async () => assert.equal((await moveApi(moveCall("wrong"), moveEnv(), path, { onDenied: (info: unknown) => denied.push(info) })).status, 401));
  assert.deepEqual([quiet, denied], [[], [{ path, method: "POST", status: 401, reason: "invalid_admin_token" }]]);

  const exported: number[] = [];
  const answer = await moveApi(moveCall(TOKEN), moveEnv(), path, { onExported: async (count: number) => void exported.push(count) });
  assert.deepEqual([answer.status, await answer.json(), exported], [200, { directory: { users: [] }, accounts: { a: { sub: "a" }, b: { sub: "b" } } }, [2]]);
  const plain = await moveApi(moveCall(TOKEN), moveEnv(), path);
  assert.deepEqual(await plain.json(), { directory: { users: [] }, accounts: { a: { sub: "a" }, b: { sub: "b" } } });
});

test("a password sign-in takes its try from the caller's budget: refused when it says no, before the password is read", async () => {
  const { passwordSignIn } = await modules;
  const created: unknown[] = [];
  const env = {
    REVIEW_ACCOUNTS: JSON.stringify([{ email: "review@example.test", password: "correct horse battery" }]),
    ACCOUNTS: { getByName: (sub: string) => ({ create: async (...args: unknown[]) => (created.push([sub, ...args]), Response.json({ ok: true })) }) },
  };
  const signIn = (password: string) => new Request(`${ORIGIN}/v1/auth/password`, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "192.0.2.1" }, body: JSON.stringify({ email: "review@example.test", password }) });
  const asked: Request[] = [];
  const limited = signIn("correct horse battery");
  const refused = await passwordSignIn(env, limited, async (request) => (asked.push(request), false));
  assert.deepEqual([refused.status, refused.headers.get("retry-after"), await refused.json()], [429, "60", { error: "rate_limited" }]);
  assert.deepEqual([asked.length, asked[0] === limited, created.length], [1, true, 0]);
  assert.equal((await passwordSignIn(env, signIn("wrong password here"), async () => true)).status, 401);
  assert.equal((await passwordSignIn(env, signIn("correct horse battery"), async () => true)).status, 200);
  assert.equal(created.length, 1);
  assert.match((created[0] as string[])[0]!, /^pw-[\w-]{32}$/);
});

/** A status object's stand-in, and what it was given. */
function statusEnv(relays: string[], more: object = {}) {
  const kept: unknown[] = [];
  const recorded: unknown[] = [];
  const env = {
    PUBLIC_ORIGIN: ORIGIN,
    STATUS_PAGES: {},
    DIRECTORY: { getByName: () => ({ relaysNow: async () => ({ own: relays[0]!, listed: relays.map((url, i) => ({ url, name: `r${i}`, target: null })) }) }) },
    SERVICE_STATUS: { getByName: () => ({ relays: async () => [], keepRelays: async (r: unknown) => void kept.push(r), record: async (c: unknown) => void recorded.push(c) }) },
    ...more,
  };
  return { env, kept, recorded };
}

test("a check round: without checkRelay the own relay's budget alone is said; with it, each listed relay as it says, all kept", async () => {
  const { checkServices } = await modules;
  const relays = ["https://one.example", "https://two.example"];
  const quiet = statusEnv(relays);
  await checkServices(quiet.env, []);
  assert.deepEqual([quiet.recorded, quiet.kept], [[[{ id: "api", found: "up" }]], []]);

  const spent = statusEnv(relays);
  await checkServices(spent.env, ["day"]);
  assert.deepEqual(spent.recorded, [[{ id: "api", found: "up" }, { id: "relay:https://one.example", found: "degraded" }]]);
  assert.deepEqual(spent.kept, [[{ url: "https://one.example", name: "r0" }]]);

  const asked: unknown[] = [];
  const checked = statusEnv(relays);
  await checkServices(checked.env, ["day"], {
    checkRelay: async (url: string, index: number, full: readonly string[]) => (asked.push([url, index, full]), index === 0 ? { id: `relay:${url}`, found: "up" } : null),
  });
  assert.deepEqual(asked, [["https://one.example", 0, ["day"]], ["https://two.example", 1, ["day"]]]);
  assert.deepEqual(checked.recorded, [[{ id: "api", found: "up" }, { id: "relay:https://one.example", found: "up" }]]);
  assert.deepEqual(checked.kept, [[{ url: "https://one.example", name: "r0" }, { url: "https://two.example", name: "r1" }]]);
});

test("a release out: the changelog cleared, then built again, then everyone told; the hooks before and between when given", async (t) => {
  const { receiveReleased } = await modules;
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid: "actions", alg: "RS256", use: "sig" };
  const was = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "https://token.actions.githubusercontent.com/.well-known/jwks") return Response.json({ keys: [jwk] });
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  t.after(() => void (globalThis.fetch = was));
  const token = await new SignJWT({ repository: "o/r", repository_id: "42", workflow_ref: "o/r/.github/workflows/pipeline.yml@refs/heads/main" })
    .setProtectedHeader({ alg: "RS256", kid: "actions" }).setIssuer("https://token.actions.githubusercontent.com").setAudience(ORIGIN).setIssuedAt().setExpirationTime("1 hour").sign(privateKey);
  const run = async (hooks?: (steps: string[]) => object) => {
    const steps: string[] = [];
    const status = { invalidateChangelog: async () => void steps.push("cleared"), warmChangelog: async (channel: string) => void steps.push(`warmed ${channel}`) };
    const env = {
      PUBLIC_ORIGIN: ORIGIN,
      STATUS_REPO_ID: "42",
      SERVICE_STATUS: { getByName: () => status },
      DIRECTORY: { getByName: () => ({ tellAll: async () => void steps.push("told") }) },
    };
    const answer = await receiveReleased(new Request(`${ORIGIN}/v1/releases/out`, { method: "POST", headers: { authorization: `Bearer ${token}` } }), env, hooks?.(steps));
    assert.deepEqual([answer.status, await answer.json()], [200, { ok: true }]);
    return { steps, status };
  };
  const plain = await run();
  assert.deepEqual(plain.steps.filter((s) => !s.startsWith("warmed")), ["cleared", "told"]);
  let given: unknown[] = [];
  const hooked = await run((steps) => ({
    beforeChangelogInvalidation: () => void steps.push("beforeChangelogInvalidation"),
    onBetaWarmed: async (status: unknown, ttl: number) => {
      given = [status, ttl];
      steps.push("onBetaWarmed");
    },
  }));
  assert.deepEqual(hooked.steps.filter((s) => !s.startsWith("warmed")), ["beforeChangelogInvalidation", "cleared", "onBetaWarmed", "told"]);
  assert.ok(hooked.steps.indexOf("warmed beta") < hooked.steps.indexOf("onBetaWarmed"));
  assert.deepEqual(given, [hooked.status, 300]);
});

test("the changelog's answer goes through onServed with where it came from and its channel; without it, as it was", async () => {
  const { serveChangelog } = await modules;
  const bucket = { get: async () => null, head: async () => null, list: async () => ({ objects: [], truncated: false }) };
  const env = { PUBLIC_ORIGIN: ORIGIN, CHANGELOG_CACHE_SECONDS: "0", RELEASES: bucket };
  const ask = () => new Request(`${ORIGIN}/v1/changelog`);
  const plain = await serveChangelog(ask(), env);
  const served: unknown[] = [];
  const replaced = await serveChangelog(ask(), env, undefined, {
    onServed: (response: Response, info: unknown) => {
      served.push([response.status, info]);
      return new Response(response.body, { status: response.status, headers: { ...Object.fromEntries(response.headers), "x-served": "yes" } });
    },
  });
  assert.deepEqual(served, [[plain.status, { source: "direct", channel: "stable" }]]);
  assert.equal(replaced.headers.get("x-served"), "yes");
  assert.deepEqual(await replaced.json(), await plain.json());
});
