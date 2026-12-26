import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";
import type { CoreDirectory as CoreDirectoryClass } from "../src/directory.ts";
import { NO_ENTERPRISE, type DirectoryEnterprise } from "../src/enterprise.ts";
import type { Env } from "../src/env.ts";

type Row = Record<string, unknown>;

interface DirectoryBundle {
  CoreDirectory: typeof CoreDirectoryClass;
  countDirectoryCalls: (target: CoreDirectoryClass) => void;
}

let cachedBundle: Promise<DirectoryBundle> | null = null;

function loadDirectoryBundle(): Promise<DirectoryBundle> {
  if (cachedBundle) return cachedBundle;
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
              contents: "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
            };
          }
          return {
            loader: "js",
            contents: 'export const connect = () => { throw new Error("cloudflare:sockets stub"); };',
          };
        });
      },
    };
    const built = await esbuild.build({
      stdin: {
        contents: 'export { CoreDirectory, countDirectoryCalls } from "./directory.ts";',
        resolveDir: cloudSrc,
        loader: "ts",
      },
      bundle: true,
      write: false,
      platform: "node",
      format: "esm",
      plugins: [cfStubPlugin],
    });
    const code = built.outputFiles[0]!.text;
    const url = `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
    return (await import(url)) as DirectoryBundle;
  })();
  return cachedBundle;
}

function ensureWebSocketPair(): void {
  const g = globalThis as Record<string, unknown>;
  if (typeof g.WebSocketRequestResponsePair === "undefined") {
    g.WebSocketRequestResponsePair = class WebSocketRequestResponsePair {
      readonly request: string;
      readonly response: string;
      constructor(request: string, response: string) {
        this.request = request;
        this.response = response;
      }
    };
  }
}

class FakeSocket {
  readyState = WebSocket.OPEN;
  sent: string[] = [];
  attachment: Record<string, unknown>;
  constructor(attachment: Record<string, unknown>) {
    this.attachment = attachment;
  }
  deserializeAttachment(): Record<string, unknown> {
    return this.attachment;
  }
  serializeAttachment(next: Record<string, unknown>): void {
    this.attachment = next;
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = WebSocket.CLOSED;
  }
}

function makeHarness(
  sqlite: DatabaseSync,
  opts: {
    env?: Partial<Env>;
    socketsByTag?: Map<string, FakeSocket[]>;
  } = {},
) {
  let alarm: number | null = null;
  let txDepth = 0;
  const blocked: Promise<unknown>[] = [];
  const socketsByTag = opts.socketsByTag ?? new Map<string, FakeSocket[]>();

  const sql = {
    exec(query: string, ...args: SQLInputValue[]) {
      const trimmed = query.trim();
      if (args.length === 0 && /;\s*\S/.test(trimmed)) {
        sqlite.exec(query);
        return {
          toArray: () => [],
          one: () => undefined,
          [Symbol.iterator]: function* () {},
        };
      }
      const stmt = sqlite.prepare(query);
      const reads = /^(?:SELECT|PRAGMA|WITH)\b/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed);
      const rows: Row[] = reads ? (stmt.all(...args) as Row[]) : (stmt.run(...args), []);
      return {
        toArray: () => rows,
        one: () => rows[0],
        [Symbol.iterator]: function* () {
          yield* rows;
        },
      };
    },
  };

  const ctx = {
    storage: {
      sql,
      transactionSync<T>(fn: () => T): T {
        const sp = `sp_${txDepth++}`;
        sqlite.exec(`SAVEPOINT ${sp}`);
        try {
          const out = fn();
          sqlite.exec(`RELEASE ${sp}`);
          return out;
        } catch (err) {
          sqlite.exec(`ROLLBACK TO ${sp}`);
          sqlite.exec(`RELEASE ${sp}`);
          throw err;
        } finally {
          txDepth--;
        }
      },
      getAlarm: async () => alarm,
      setAlarm: async (at: number) => {
        alarm = at;
      },
      deleteAlarm: async () => {
        alarm = null;
      },
    },
    blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
      const p = Promise.resolve().then(fn);
      blocked.push(p);
      return p;
    },
    waitUntil(p: Promise<unknown>): void {
      blocked.push(p);
    },
    setWebSocketAutoResponse: () => {},
    getWebSockets: (tag?: string) => {
      if (tag !== undefined) return socketsByTag.get(tag) ?? [];
      return [...socketsByTag.values()].flat();
    },
    getWebSocketAutoResponseTimestamp: () => null,
  } as unknown as DurableObjectState;

  const env = {
    PUBLIC_ORIGIN: "https://still.fail",
    DIRECTORY_SOCKETS: "objects",
    ...opts.env,
  } as unknown as Env;

  return {
    ctx,
    env,
    getAlarm: () => alarm,
    setAlarmDirect: (at: number | null) => {
      alarm = at;
    },
    drain: async () => {
      while (blocked.length > 0) {
        const batch = blocked.splice(0);
        await Promise.all(batch);
      }
    },
  };
}

test("CoreDirectory constructor re-arms the DO alarm for persisted activity_push rows on cold start", async (t) => {
  ensureWebSocketPair();
  const { CoreDirectory } = await loadDirectoryBundle();
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());

  // Initialize schema on a fresh DO; with empty tables no alarm is armed.
  const boot = makeHarness(sqlite);
  new CoreDirectory(boot.ctx, boot.env);
  await boot.drain();
  assert.equal(boot.getAlarm(), null);

  // Persist two activity_push rows before simulating a cold start with a cleared alarm.
  const earlier = Date.now() + 1_200_000;
  const later = earlier + 600_000;
  sqlite
    .prepare("INSERT INTO activity_push (sub, sid, workspace, expires, token, snapshot) VALUES (?, ?, ?, ?, ?, ?)")
    .run("u1", "s1", "ws1", later, "tok1", "{}");
  sqlite
    .prepare("INSERT INTO activity_push (sub, sid, workspace, expires, token, snapshot) VALUES (?, ?, ?, ?, ?, ?)")
    .run("u2", "s2", "ws1", earlier, "tok2", "{}");

  const restart = makeHarness(sqlite);
  new CoreDirectory(restart.ctx, restart.env);
  await restart.drain();
  assert.equal(restart.getAlarm(), earlier);
});

test("CoreDirectory.sweep forwards Math.floor(now / 1000) to enterprise.sweepExpiredBindings", async (t) => {
  ensureWebSocketPair();
  const { CoreDirectory } = await loadDirectoryBundle();
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());

  let seenNowSec: number | null = null;
  const nextExpirySec = 1_900_000_123;

  class TestDirectory extends CoreDirectory {
    protected override createEnterprise(): DirectoryEnterprise {
      return {
        ...NO_ENTERPRISE,
        sweepExpiredBindings(now: number): number | null {
          seenNowSec = now;
          return nextExpirySec;
        },
      };
    }
    runSweep(nowMs: number): boolean {
      return this.sweep(nowMs);
    }
  }

  const h = makeHarness(sqlite);
  const dir = new TestDirectory(h.ctx, h.env);
  await h.drain();

  const fakeNowMs = 1_850_000_999_999;
  assert.equal(dir.runSweep(fakeNowMs), false);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(seenNowSec, Math.floor(fakeNowMs / 1000));
  assert.equal(h.getAlarm(), nextExpirySec * 1000);
});

test("CoreDirectory.userClassicChanged suppresses stale, invalid, or unknown-user primary broadcasts while keeping equal-rev delivery", async (t) => {
  ensureWebSocketPair();
  const { CoreDirectory } = await loadDirectoryBundle();
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());

  const aliceWs = new FakeSocket({ sub: "u1", sid: "s1" });
  const ghostWs = new FakeSocket({ sub: "u_missing", sid: "s2" });
  const socketsByTag = new Map<string, FakeSocket[]>([
    ["sub:u1", [aliceWs]],
    ["sub:u_missing", [ghostWs]],
  ]);
  const h = makeHarness(sqlite, { env: { DIRECTORY_SOCKETS: "primary" }, socketsByTag });
  const dir = new CoreDirectory(h.ctx, h.env);
  await h.drain();

  sqlite
    .prepare("INSERT INTO users (sub, email, name, created_at, classic, classic_rev) VALUES (?, ?, ?, ?, ?, ?)")
    .run("u1", "alice@example.test", "Alice", 1_700_000_000, JSON.stringify({ autoScroll: true }), 3);

  // Stale rev (< 3), invalid rev (<= 0 / NaN), and missing user must not broadcast to primary sockets.
  dir.userClassicChanged("u1", { instantReply: true }, 2, true);
  dir.userClassicChanged("u1", { instantReply: true }, 0, true);
  dir.userClassicChanged("u1", { instantReply: true }, Number.NaN, true);
  dir.userClassicChanged("u_missing", { instantReply: true }, 5, true);
  assert.deepEqual(aliceWs.sent, []);
  assert.deepEqual(ghostWs.sent, []);

  const afterStale = sqlite.prepare("SELECT classic, classic_rev FROM users WHERE sub = ?").get("u1") as Row;
  assert.equal(afterStale.classic_rev, 3);
  assert.equal(afterStale.classic, JSON.stringify({ autoScroll: true }));

  // Equal rev (e.g., GET /v1/me self-healed classic_rev before PATCH's notifyPrimary landed) still notifies primary.
  dir.userClassicChanged("u1", { autoScroll: true }, 3, true);
  assert.equal(aliceWs.sent.length, 1);
  assert.deepEqual(JSON.parse(aliceWs.sent[0]!), { type: "classic", classic: { autoScroll: true }, rev: 3 });

  // Newer rev updates SQLite and notifies primary.
  dir.userClassicChanged("u1", { instantReply: true }, 4, true);
  assert.equal(aliceWs.sent.length, 2);
  assert.deepEqual(JSON.parse(aliceWs.sent[1]!), { type: "classic", classic: { instantReply: true }, rev: 4 });
  const afterNew = sqlite.prepare("SELECT classic, classic_rev FROM users WHERE sub = ?").get("u1") as Row;
  assert.equal(afterNew.classic_rev, 4);
  assert.equal(afterNew.classic, JSON.stringify({ instantReply: true }));
});

test("CoreDirectory Hub methods tolerate undefined PUBLIC_ORIGIN without throwing TypeError", async (t) => {
  ensureWebSocketPair();
  const { CoreDirectory } = await loadDirectoryBundle();
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());

  const h = makeHarness(sqlite, { env: { PUBLIC_ORIGIN: undefined as unknown as string } });
  const dir = new CoreDirectory(h.ctx, h.env);
  await h.drain();

  const initial = dir.adminHubConfig();
  assert.equal(initial.url, "");
  const updated = dir.adminSetHubConfig("op", { url: "https://hub.example.test", mode: "all" });
  assert.equal(updated.url, "wss://hub.example.test/v1/hub/ws");
  assert.equal(updated.mode, "all");
  const rotated = dir.adminRotateHubKey("op", true);
  assert.equal(rotated.url, "wss://hub.example.test/v1/hub/ws");
  assert.equal(await dir.verifyHubLoad("not-a-jwt", "abc"), "unauthorized");
  assert.deepEqual(await dir.hubWakeTarget("not-a-jwt", "abc", "ws1", "st1"), { error: "unauthorized" });
});

test("countDirectoryCalls skips prototype getters and does not double-wrap on repeated calls", async (t) => {
  ensureWebSocketPair();
  const { CoreDirectory, countDirectoryCalls } = await loadDirectoryBundle();
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());

  let getterReads = 0;

  class SubDirectory extends CoreDirectory {
    #label = "ok";
    get label(): string {
      getterReads++;
      return this.#label;
    }
    customPing(): string {
      return "pong";
    }
  }

  countDirectoryCalls(SubDirectory.prototype);
  countDirectoryCalls(SubDirectory.prototype);
  assert.equal(getterReads, 0);

  const h = makeHarness(sqlite);
  const dir = new SubDirectory(h.ctx, h.env);
  await h.drain();

  assert.equal(dir.customPing(), "pong");
  assert.equal(dir.label, "ok");
  assert.equal(getterReads, 1);

  // adminLoad flushes in-memory counts to hits; customPing belongs to the "other" family and must be counted once.
  dir.adminLoad();
  const otherHits = sqlite.prepare("SELECT COALESCE(SUM(n), 0) AS total FROM hits WHERE family = 'other'").get() as Row;
  assert.equal(otherHits.total, 1);
});
