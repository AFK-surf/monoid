// Account DO WebSocket close/null-attachment guards, erase() in-memory/beta-fence cleanup,
// events() revocation-during-open cleanup, and refresh() unreadable-retry handling.
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import esbuild from "esbuild";

interface AccountBundle {
  Account: new (ctx: unknown, env: unknown) => {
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
  };
  nowSeconds: () => number;
  digest: (value: string) => Promise<string>;
}

let cachedBundle: Promise<AccountBundle> | null = null;
let bundleDir: string | null = null;
const origWsPairCtor = (globalThis as Record<string, unknown>).WebSocketRequestResponsePair;
(globalThis as Record<string, unknown>).WebSocketRequestResponsePair = class {
  request: string;
  response: string;
  constructor(request: string, response: string) {
    this.request = request;
    this.response = response;
  }
};

after(() => {
  if (origWsPairCtor === undefined) delete (globalThis as Record<string, unknown>).WebSocketRequestResponsePair;
  else (globalThis as Record<string, unknown>).WebSocketRequestResponsePair = origWsPairCtor;
  if (bundleDir) rmSync(bundleDir, { recursive: true, force: true });
});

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
            export { Account } from "./account.ts";
            export { nowSeconds, digest } from "./auth.ts";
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
  const dir = {
    identityProfile: async () => null,
    upsertUser: async () => {},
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
const REQ_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
const IDENTITY = { sub: SUB, email: "alice@example.test", name: "Alice", picture: "" };

test("Account.#liveSockets tolerates throwing ws.close and null attachments during deliver and logout", async () => {
  const { Account } = await loadAccountBundle();
  const revoked: Array<{ sub: string; sids: string[] | null }> = [];
  const h = makeHarness({
    onRevokeSessions: (sub, sids) => revoked.push({ sub, sids }),
  });

  const acc = new Account(h.ctx, h.env);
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
  const acc = new Account(h.ctx, h.env);
  const orphan = new FakeWebSocket(null);

  await assert.doesNotReject(() => acc.webSocketClose(orphan as unknown as WebSocket, 1000));
  assert.deepEqual(closedCalls, []);
});

test("Account.erase fences in-flight beta lookups and clears in-memory presence", async () => {
  const { Account, nowSeconds } = await loadAccountBundle();
  let resolveBeta!: (value: boolean) => void;
  const betaPending = new Promise<boolean>((resolve) => {
    resolveBeta = resolve;
  });
  const h = makeHarness({
    onIsBeta: () => betaPending,
  });
  const acc = new Account(h.ctx, h.env);
  assert.equal((await acc.create(IDENTITY, SID_1, "Desktop")).status, 200);
  assert.equal(acc.presence({ sub: SUB, sid: SID_1 }, { focused: true, app: "desktop" }), 204);
  assert.equal(acc.activePresence().length, 1);

  const liveCheck = acc.live({ sub: SUB, email: IDENTITY.email, sid: SID_1, iat: nowSeconds(), exp: nowSeconds() + 60 }, true);
  await acc.erase();
  resolveBeta(true);
  await liveCheck;

  assert.equal(h.kv.get("beta"), undefined, "in-flight isBeta must not repopulate erased KV storage");
  assert.deepEqual(acc.activePresence(), []);
});

test("Account.refresh returns 401 instead of throwing when stored retry ciphertext cannot be unsealed", async () => {
  const { Account, digest } = await loadAccountBundle();
  const h = makeHarness();
  const acc = new Account(h.ctx, h.env);
  const created = await acc.create(IDENTITY, SID_1, "Phone");
  const { refresh_token } = (await created.json()) as { refresh_token: string };

  // Inject a corrupt sealed retry record matching the presented refresh token.
  const stored = h.kv.get("account") as { sessions: Array<{ retry?: unknown; refreshHash: string }> };
  stored.sessions[0]!.retry = {
    hash: await digest(refresh_token),
    request: REQ_ID,
    until: Math.floor(Date.now() / 1000) + 120,
    response: "corrupt-not-a-jwe",
  };
  h.kv.set("account", stored);

  const res = await acc.refresh(refresh_token, REQ_ID);
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: "invalid_session" });
});

test("Account.events clears lastSeenAt when a session is revoked mid-open so a later socket re-notifies Directory", async () => {
  const { Account } = await loadAccountBundle();
  let seenCalls = 0;
  let resolveFirstSeen!: (gen: number) => void;
  const closedCalls: Array<{ sub: string; gen: number }> = [];
  const h = makeHarness({
    onSeen: async () => {
      seenCalls++;
      if (seenCalls === 1) {
        return await new Promise<number>((resolve) => {
          resolveFirstSeen = resolve;
        });
      }
      return 8;
    },
    onClosed: (sub, gen) => closedCalls.push({ sub, gen }),
  });

  // Provide minimal WebSocketPair for #accept in Node test environment.
  const origPair = (globalThis as Record<string, unknown>).WebSocketPair;
  (globalThis as Record<string, unknown>).WebSocketPair = class {
    0 = new FakeWebSocket(null);
    1 = new FakeWebSocket(null);
  };
  const origResponse = globalThis.Response;
  (globalThis as Record<string, unknown>).Response = class FakeResponse extends origResponse {
    readonly webSocket: WebSocket | null;
    constructor(body: BodyInit | null, init?: ResponseInit & { webSocket?: WebSocket | null }) {
      super(body, init?.status === 101 ? { ...init, status: 200 } : init);
      if (init?.status === 101) Object.defineProperty(this, "status", { value: 101 });
      this.webSocket = init?.webSocket ?? null;
    }
  };
  try {
    const acc = new Account(h.ctx, h.env);
    const created1 = await acc.create(IDENTITY, SID_1, "Phone");
    const tok1 = (await created1.json()) as { refresh_token: string };

    // Start opening events socket for SID_1; while seen() is in flight, log out SID_1.
    const opening1 = acc.fetch(
      new Request("https://account/events", {
        headers: { "x-stillfail-sub": SUB, "x-stillfail-sid": SID_1, "x-stillfail-protocol": "stillfail-events" },
      }),
    );
    await acc.logout(tok1.refresh_token, false);
    resolveFirstSeen(7);
    const res1 = await opening1;
    assert.equal(res1.status, 401);
    assert.deepEqual(closedCalls, [{ sub: SUB, gen: 7 }]);

    // Now SID_2 signs in and has an existing open socket (e.g., race/hibernation); because Directory
    // was just told `closed(sub, 7)`, opening a new socket must re-notify Directory via seen() instead
    // of taking the cached `#lastSeenAt` fast path!
    assert.equal((await acc.create(IDENTITY, SID_2, "Desktop")).status, 200);
    h.sockets.push(new FakeWebSocket({ sub: SUB, sid: SID_2 }));
    const res2 = await acc.fetch(
      new Request("https://account/events", {
        headers: { "x-stillfail-sub": SUB, "x-stillfail-sid": SID_2, "x-stillfail-protocol": "stillfail-events" },
      }),
    );
    assert.equal(res2.status, 101);
    assert.equal(seenCalls, 2, "expected events() to re-notify Directory after mid-open revocation called closed()");
  } finally {
    if (origPair === undefined) delete (globalThis as Record<string, unknown>).WebSocketPair;
    else (globalThis as Record<string, unknown>).WebSocketPair = origPair;
    globalThis.Response = origResponse;
  }
});
