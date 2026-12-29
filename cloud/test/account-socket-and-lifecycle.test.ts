// Account DO WebSocket close/null-attachment guards, erase() in-memory/beta-fence/quota cleanup,
// refresh() retryable 503 on transient unseal failure, and real-harness mid-open revocation recovery.
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import esbuild from "esbuild";
import { harness } from "./harness.ts";

interface AccountInstance {
  create: (identity: { sub: string; email: string; name: string; picture: string }, id: string, name: string) => Promise<Response>;
  logout: (token: string, all: boolean) => Promise<Response>;
  refresh: (token: string, requestId: string) => Promise<Response>;
  erase: () => Promise<void>;
  live: (claims: { sub: string; email: string; sid: string; exp: number; iat: number }, testChannel?: boolean) => Promise<boolean | "limited" | "not_beta">;
  deliver: (sub: string, body: { frames?: string[]; beta?: boolean }) => { live: boolean };
  presence: (claims: { sub: string; sid: string }, input: Record<string, unknown>) => number;
  activePresence: () => unknown[];
  webSocketClose: (ws: WebSocket, code: number) => Promise<void>;
  fetch: (request: Request) => Promise<Response>;
  inspectQuota: (of?: "quota" | "quota-lock" | "quota-credential") => { minute: number; requests: number } | undefined;
}

interface AccountBundle {
  Account: new (ctx: unknown, env: unknown) => AccountInstance;
  nowSeconds: () => number;
}

let cachedBundle: Promise<AccountBundle> | null = null;
let bundleDir: string | null = null;

after(() => {
  if (bundleDir) rmSync(bundleDir, { recursive: true, force: true });
});

function withWsPair<T>(fn: () => T): T {
  const g = globalThis as Record<string, unknown>;
  const orig = g.WebSocketRequestResponsePair;
  if (orig === undefined) {
    g.WebSocketRequestResponsePair = class {
      request: string;
      response: string;
      constructor(request: string, response: string) {
        this.request = request;
        this.response = response;
      }
    };
  }
  try {
    return fn();
  } finally {
    if (orig === undefined) delete g.WebSocketRequestResponsePair;
    else g.WebSocketRequestResponsePair = orig;
  }
}

function loadAccountBundle(): Promise<AccountBundle> {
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
        },
      };
      const built = await esbuild.build({
        stdin: {
          contents: `
            import { Account as BaseAccount } from "./account.ts";
            export class Account extends BaseAccount {
              inspectQuota(of) { return this.quotaOf(of); }
            }
            export { nowSeconds } from "./auth.ts";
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
      bundleDir = mkdtempSync(join(tmpdir(), "stillfail-account-lifecycle-"));
      copyFileSync(resolve(cloudSrc, "../../pion/rules/js/rules.wasm"), join(bundleDir, "rules.wasm"));
      const file = join(bundleDir, "bundle.mjs");
      writeFileSync(file, built.outputFiles[0]!.text, "utf8");
      return (await import(pathToFileURL(file).href)) as AccountBundle;
    })();
  }
  return cachedBundle;
}

class FakeWebSocket {
  readyState = 1; // OPEN
  sent: string[] = [];
  attachment: unknown;
  closeThrows: boolean;
  closedWith: { code?: number; reason?: string } | null = null;

  constructor(attachment: unknown, opts?: { closeThrows?: boolean }) {
    this.attachment = attachment;
    this.closeThrows = opts?.closeThrows === true;
  }

  deserializeAttachment() {
    return this.attachment;
  }

  serializeAttachment(next: unknown) {
    this.attachment = next;
  }

  send(data: string) {
    this.sent.push(data);
  }

  close(code?: number, reason?: string) {
    if (this.closeThrows) throw new Error("socket already closed");
    this.readyState = 3;
    this.closedWith = { code, reason };
  }
}

function makeHarness(opts?: {
  sockets?: FakeWebSocket[];
  onRevokeSessions?: (sub: string, sids: string[] | null) => void;
  onSeen?: (sub: string) => Promise<number>;
  onClosed?: (sub: string, gen: number) => void;
  onIsBeta?: (sub: string) => Promise<boolean>;
}) {
  const kv = new Map<string, unknown>();
  const sockets: FakeWebSocket[] = opts?.sockets ?? [];
  let alarm: number | null = null;
  const ctx = {
    setWebSocketAutoResponse() {},
    getWebSockets: () => sockets,
    acceptWebSocket: (ws: FakeWebSocket) => {
      sockets.push(ws);
    },
    blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => await fn(),
    storage: {
      kv: {
        get: <T>(key: string) => kv.get(key) as T | undefined,
        put: (key: string, value: unknown) => {
          kv.set(key, value);
        },
        delete: (key: string) => kv.delete(key),
        list: ({ prefix = "" } = {}) => [...kv.entries()].filter(([k]) => k.startsWith(prefix)),
      },
      setAlarm: async (ts: number) => {
        alarm = ts;
      },
      deleteAlarm: async () => {
        alarm = null;
      },
      deleteAll: async () => {
        kv.clear();
        alarm = null;
      },
    },
  };
  let exists = false;
  const dir = {
    identityProfile: async () => (exists ? { blocked: false, name: "", picture: "", instanceId: "inst-test" } : null),
    userInstanceId: async () => (exists ? "inst-test" : null),
    upsertUser: async () => {
      const created = !exists;
      exists = true;
      return { created, instanceId: "inst-test" };
    },
    revokeSessions: async (sub: string, sids: string[] | null) => {
      opts?.onRevokeSessions?.(sub, sids);
    },
    isBeta: async (sub: string) => (opts?.onIsBeta ? await opts.onIsBeta(sub) : false),
    seen: async (sub: string) => (opts?.onSeen ? await opts.onSeen(sub) : 1),
    closed: async (sub: string, gen: number) => {
      opts?.onClosed?.(sub, gen);
    },
  };
  const env = {
    PUBLIC_ORIGIN: "https://app.still.fail",
    AUTH_SIGNING_KEY: "k".repeat(64),
    DIRECTORY: { getByName: () => dir },
  };
  return { ctx, env, kv, sockets, alarm: () => alarm };
}

const SUB = "sub-alice";
const SID_1 = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const SID_2 = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const REQ_ID_1 = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
const REQ_ID_2 = "01ARZ3NDEKTSV4RRFFQ69G5FAY";
const IDENTITY = { sub: SUB, email: "alice@example.test", name: "Alice", picture: "" };

test("Account.#liveSockets tolerates throwing ws.close and null attachments during deliver and logout", async () => {
  const { Account } = await loadAccountBundle();
  const revoked: Array<{ sub: string; sids: string[] | null }> = [];
  const h = makeHarness({
    onRevokeSessions: (sub, sids) => revoked.push({ sub, sids }),
  });

  const acc = withWsPair(() => new Account(h.ctx, h.env));
  const res1 = await acc.create(IDENTITY, SID_1, "Phone");
  assert.equal(res1.status, 200);
  const tok1 = (await res1.json()) as { refresh_token: string };
  assert.equal((await acc.create(IDENTITY, SID_2, "Desktop")).status, 200);

  const throwingEnded = new FakeWebSocket({ sub: SUB, sid: "01ARZ3NDEKTSV4RRFFQ69G5F00" }, { closeThrows: true });
  const nullAttachment = new FakeWebSocket(null, { closeThrows: true });
  const liveWs = new FakeWebSocket({ sub: SUB, sid: SID_2 });
  h.sockets.push(throwingEnded, nullAttachment, liveWs);

  // deliver() must not throw on dying/null sockets and must deliver to the live socket.
  const delivered = acc.deliver(SUB, { frames: ['{"type":"workspaces"}'] });
  assert.equal(delivered.live, true);
  assert.deepEqual(liveWs.sent, ['{"type":"workspaces"}']);

  // logout() must still call Directory.revokeSessions even when an ended socket's close() throws.
  const dyingSid1 = new FakeWebSocket({ sub: SUB, sid: SID_1 }, { closeThrows: true });
  h.sockets.unshift(dyingSid1);
  const out = await acc.logout(tok1.refresh_token, false);
  assert.equal(out.status, 200);
  assert.deepEqual(revoked, [{ sub: SUB, sids: [SID_1] }]);
});

test("Account.webSocketClose ignores sockets with null attachment instead of throwing TypeError", async () => {
  const { Account } = await loadAccountBundle();
  const closedCalls: Array<{ sub: string; gen: number }> = [];
  const h = makeHarness({
    onClosed: (sub, gen) => closedCalls.push({ sub, gen }),
  });
  h.kv.set("events-gen", 3);
  const acc = withWsPair(() => new Account(h.ctx, h.env));
  const orphan = new FakeWebSocket(null);

  await assert.doesNotReject(() => acc.webSocketClose(orphan as unknown as WebSocket, 1000));
  assert.deepEqual(closedCalls, []);
});

test("Account.erase fences in-flight beta lookups, clears presence, and prevents post-erase live/events quota billing", async () => {
  const { Account, nowSeconds } = await loadAccountBundle();
  let resolveBeta!: (value: boolean) => void;
  const betaPending = new Promise<boolean>((resolve) => {
    resolveBeta = resolve;
  });
  let seenCalls = 0;
  const h = makeHarness({
    onIsBeta: () => betaPending,
    onSeen: async () => {
      seenCalls++;
      return seenCalls;
    },
  });
  const acc = withWsPair(() => new Account(h.ctx, h.env));
  assert.equal((await acc.create(IDENTITY, SID_1, "Desktop")).status, 200);

  const claims = { sub: SUB, email: IDENTITY.email, sid: SID_1, iat: nowSeconds(), exp: nowSeconds() + 60 };
  assert.equal(await acc.live(claims, false), true);
  assert.equal(acc.inspectQuota("quota")?.requests, 1);
  assert.equal(acc.presence({ sub: SUB, sid: SID_1 }, { focused: true, app: "desktop" }), 204);
  assert.equal(acc.activePresence().length, 1);

  const liveCheck = acc.live(claims, true);
  const eventsCheck = acc.fetch(
    new Request("https://account/events", {
      headers: {
        "x-stillfail-sub": SUB,
        "x-stillfail-sid": SID_1,
        "x-stillfail-channel": "beta",
        "x-stillfail-protocol": "stillfail-events",
      },
    }),
  );
  await acc.erase();
  assert.equal(acc.inspectQuota("quota"), undefined, "erase must clear in-memory quota");

  resolveBeta(true);
  assert.equal(await liveCheck, false, "post-erase live check must return false");
  assert.equal((await eventsCheck).status, 401, "post-erase beta events check must deny");
  assert.equal(seenCalls, 0, "post-erase beta events check must not notify Directory");
  assert.equal(acc.inspectQuota("quota"), undefined, "post-erase checks must not repopulate quota");
  assert.equal(h.kv.get("beta"), undefined, "in-flight isBeta must not repopulate erased KV storage");
  assert.deepEqual(acc.activePresence(), []);
});

test("Account.refresh returns retryable 503 with retry_unreadable diagnostics on transient unseal failure and recovers", async () => {
  const { Account } = await loadAccountBundle();
  const h = makeHarness();
  const acc = withWsPair(() => new Account(h.ctx, h.env));
  const created = await acc.create(IDENTITY, SID_1, "Phone");
  assert.equal(created.status, 200);
  const tok1 = (await created.json()) as { access_token: string; refresh_token: string };

  // Real rotation seals the retry payload under the session's encryption key.
  const rotatedRes = await acc.refresh(tok1.refresh_token, REQ_ID_1);
  assert.equal(rotatedRes.status, 200);
  const tok2 = (await rotatedRes.json()) as { access_token: string; refresh_token: string };
  assert.notEqual(tok2.refresh_token, tok1.refresh_token);

  // Trigger a single transient decryption failure inside unseal() without mutating stored retry ciphertext.
  const origDigest = crypto.subtle.digest.bind(crypto.subtle);
  const decoder = new TextDecoder();
  let failOnce = true;
  Object.defineProperty(crypto.subtle, "digest", {
    configurable: true,
    value: async (...args: Parameters<typeof crypto.subtle.digest>) => {
      const [algorithm, data] = args;
      const bytes = ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data);
      if (failOnce && decoder.decode(bytes).startsWith("stillfail-refresh-retry\0")) {
        failOnce = false;
        return new Uint8Array(32).buffer;
      }
      return origDigest(algorithm, data);
    },
  });
  let transientRes: Response;
  try {
    transientRes = await acc.refresh(tok1.refresh_token, REQ_ID_1);
  } finally {
    Object.defineProperty(crypto.subtle, "digest", { configurable: true, value: origDigest });
  }

  assert.equal(failOnce, false, "transient unseal key mismatch must have fired");
  assert.equal(transientRes.status, 503);
  assert.deepEqual(await transientRes.json(), { error: "retry_unreadable" });
  const span = JSON.parse(transientRes.headers.get("x-stillfail-span") ?? "{}") as Record<string, unknown>;
  assert.equal(span["stillfail.auth.outcome"], "retry_unreadable");

  // Once the transient failure clears, retrying the previous refresh token succeeds with the same rotated tokens.
  const recoveredRes = await acc.refresh(tok1.refresh_token, REQ_ID_1);
  assert.equal(recoveredRes.status, 200);
  const recoveredSpan = JSON.parse(recoveredRes.headers.get("x-stillfail-span") ?? "{}") as Record<string, unknown>;
  assert.equal(recoveredSpan["stillfail.auth.outcome"], "retried");
  const recovered = (await recoveredRes.json()) as { access_token: string; refresh_token: string };
  assert.equal(recovered.refresh_token, tok2.refresh_token);
  assert.equal(recovered.access_token, tok2.access_token);

  // Credentials remain usable for subsequent rotations.
  const nextRes = await acc.refresh(recovered.refresh_token, REQ_ID_2);
  assert.equal(nextRes.status, 200);
  const next = (await nextRes.json()) as { refresh_token: string };
  assert.notEqual(next.refresh_token, tok2.refresh_token);
});

test("mid-open events revocation clears Directory state and a later real events socket re-notifies Directory", async () => {
  const h = await harness();
  try {
    const old = await h.login("alice");
    const currentTokens = await h.login("alice");
    const current = h.as(currentTokens);
    const home = (await (await current("POST", "/v1/workspaces", { name: "Home" })).json()) as { id: string };
    const account = await h.object("ACCOUNTS", old.subject);
    const directory = await h.object("DIRECTORY", "primary");
    const beforeOpenings = await directory.openings();

    await account.holdOpening();
    const opening = h.fetch("/v1/events", {
      headers: { upgrade: "websocket", "sec-websocket-protocol": `stillfail-events, stillfail-token.${old.access_token}` },
    });
    await account.openingHeld();
    assert.equal((await current("DELETE", `/v1/auth/sessions/${old.session_id}`)).status, 200);
    await h.settled();
    await account.letOpen();

    const refused = await opening;
    assert.equal(refused.status, 401);
    assert.equal(refused.webSocket, null);
    assert.equal(await directory.openings(), beforeOpenings + 1);
    assert.equal((await directory.adminLoad()).live.accounts, 0);

    // Opening a real events socket for the live session re-notifies Directory and receives updates.
    const nextRes = await h.fetch("/v1/events", {
      headers: { upgrade: "websocket", "sec-websocket-protocol": `stillfail-events, stillfail-token.${currentTokens.access_token}` },
    });
    assert.equal(nextRes.status, 101);
    const ws = nextRes.webSocket!;
    const got: Array<{ type: string; entry?: { name: string } }> = [];
    ws.addEventListener("message", (event) => {
      if (event.data !== "pong") got.push(JSON.parse(event.data as string));
    });
    ws.accept();
    await h.heard(ws);
    got.length = 0;

    assert.equal(await directory.openings(), beforeOpenings + 2, "later real socket must re-notify Directory");
    assert.equal((await directory.adminLoad()).live.accounts, 1);

    const renamed = "Renamed after mid-open revocation";
    assert.equal((await current("PATCH", `/v1/workspaces/${home.id}`, { name: renamed })).status, 200);
    await h.heard(ws);
    assert.ok(got.some((event) => event.entry?.name === renamed), "re-registered socket must receive live workspace events");
    ws.close(1000);
  } finally {
    await h.close();
  }
});
