import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type { Directory } from "../src/directory.ts";
import { DirectoryDb, type DirectoryHost } from "../src/directory/db.ts";
import { DirectoryCompute, SEALED, type L4esSealer } from "../src/directory/l4es.ts";
import { initSchema } from "../src/directory/schema.ts";
import { fail } from "../src/directory/types.ts";
import { NO_ENTERPRISE, type DirectoryEnterprise } from "../src/enterprise.ts";
import type { Env } from "../src/env.ts";
import { disconnectL4es, finishL4esConnect } from "../src/l4es.ts";

const NOW = 1_900_000_000;
const WS = "01J00000000000000000000001";
const OWNER = "sub-owner";
const L4ES_ORIGIN = "https://l4es.example";
const NEW_TOKEN = "sbx_app_newly_minted_token";

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: NOW * 1000 });
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  const storage = {
    sql: {
      exec(query: string, ...args: SQLInputValue[]) {
        if (!args.length && !/^\s*(SELECT|PRAGMA)\b/i.test(query)) {
          sqlite.exec(query);
          return { toArray: () => [] };
        }
        const rows = sqlite.prepare(query).all(...args);
        return { toArray: () => rows };
      },
    },
    transactionSync<T>(fn: () => T): T {
      sqlite.exec("BEGIN");
      try {
        const result = fn();
        sqlite.exec("COMMIT");
        return result;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };

  const state = {
    byod: true,
    throwOnChanged: false,
    dropConnectReply: false,
    failL4esRetired: false,
    revokedTokens: [] as string[],
  };
  const enterprise: DirectoryEnterprise = {
    ...NO_ENTERPRISE,
    checkByod(workspace) {
      if (workspace === WS && !state.byod) fail(403, "byod_forbidden");
    },
  };
  const db = new DirectoryDb({ storage } as unknown as DurableObjectState, {} as Env);
  db.enterprise = enterprise;
  initSchema(db, { freePlan() {}, stationMembers() {}, stationCapFloor() {} });
  db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES (?, 'Team', ?, ?)", WS, OWNER, NOW);
  db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, ?, 'owner', ?)", WS, OWNER, NOW);

  const sealer: L4esSealer = {
    async seal(token) { return `${SEALED}${token}`; },
    async unseal(sealed) { return sealed.startsWith(SEALED) ? sealed.slice(SEALED.length) : null; },
  };
  const host: Pick<DirectoryHost, "hubUrlFor" | "enrollment" | "enableHub" | "changed"> = {
    hubUrlFor: () => "https://hub.example",
    async enrollment() { throw new Error("unexpected enrollment"); },
    enableHub() {},
    changed() {
      if (state.throwOnChanged) throw new Error("post-commit outbox notification failed");
      return null;
    },
  };
  const compute = new DirectoryCompute(db, host as DirectoryHost, async () => {}, sealer);

  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    if (url.origin === L4ES_ORIGIN && url.pathname === "/.well-known/oauth-authorization-server") {
      return Response.json({
        issuer: L4ES_ORIGIN,
        authorization_endpoint: `${L4ES_ORIGIN}/oauth/authorize`,
        token_endpoint: `${L4ES_ORIGIN}/oauth/token`,
        revocation_endpoint: `${L4ES_ORIGIN}/oauth/revoke`,
      });
    }
    if (url.origin === L4ES_ORIGIN && url.pathname === "/oauth/token") {
      return Response.json({
        access_token: NEW_TOKEN,
        token_type: "Bearer",
        scope: "wake sandboxes images",
        workspace_id: 21,
        workspace_name: "Example Compute",
      });
    }
    if (url.origin === L4ES_ORIGIN && url.pathname === "/oauth/revoke") {
      const params = new URLSearchParams(await req.text());
      state.revokedTokens.push(params.get("token") ?? "");
      return new Response(null, { status: 200 });
    }
    throw new Error(`unexpected fetch: ${req.method} ${req.url}`);
  }) as typeof fetch;

  const dir = {
    l4esTakeGrant: (sub: string, workspace: string, st: string) => compute.takeGrant(sub, workspace, st),
    l4esConnect: async (sub: string, workspace: string, granted: Parameters<DirectoryCompute["connect"]>[2]) => {
      const res = await compute.connect(sub, workspace, granted);
      if (state.dropConnectReply) throw new Error("Network connection lost after DO commit");
      return res;
    },
    l4esDisconnect: (sub: string, workspace: string) => compute.disconnect(sub, workspace),
    l4esRetired: async (limit: number) => {
      if (state.failL4esRetired) throw new Error("Directory DO temporarily unavailable");
      return compute.retired(limit);
    },
    l4esRevoked: (keys: string[]) => compute.revoked(keys),
  } as unknown as DurableObjectStub<Directory>;

  const env = {
    PUBLIC_ORIGIN: "https://app.example",
    L4ES_CLIENT_ID: "client-id",
    L4ES_CLIENT_SECRET: "client-secret",
    DIRECTORY: { getByName: () => dir },
  } as unknown as Env;

  return { db, compute, dir, env, state };
}

test("finishL4esConnect keeps the newly committed token live and returns 200 when revokeRetired fails", async (t) => {
  const { db, compute, dir, env, state } = setup(t);
  compute.beginGrant(OWNER, WS, L4ES_ORIGIN, "st-1", "verifier-1");
  state.failL4esRetired = true;

  const res = await finishL4esConnect(dir, OWNER, WS, { code: "code-1", state: "st-1" }, env);
  assert.deepEqual(res, {
    l4es: {
      url: L4ES_ORIGIN,
      org_id: 21,
      org_name: "Example Compute",
      token_prefix: NEW_TOKEN.slice(0, 12),
      updated_at: NOW,
    },
  });
  assert.deepEqual(state.revokedTokens, [], "newly committed token must not be revoked when revokeRetired fails");
  assert.equal(db.one("SELECT token FROM workspace_l4es WHERE workspace = ?", WS)?.token, `${SEALED}${NEW_TOKEN}`);
});

test("finishL4esConnect does not revoke the newly committed token on post-commit notification throw", async (t) => {
  const { db, compute, dir, env, state } = setup(t);
  compute.beginGrant(OWNER, WS, L4ES_ORIGIN, "st-2", "verifier-2");
  state.throwOnChanged = true;

  await assert.rejects(
    () => finishL4esConnect(dir, OWNER, WS, { code: "code-2", state: "st-2" }, env),
    /post-commit outbox notification failed/,
  );
  assert.equal(db.one("SELECT token FROM workspace_l4es WHERE workspace = ?", WS)?.token, `${SEALED}${NEW_TOKEN}`);
  assert.deepEqual(state.revokedTokens, [], "post-commit host.changed error must not revoke committed token");
});

test("finishL4esConnect does not revoke the newly committed token on post-commit DO RPC reply loss", async (t) => {
  const { db, compute, dir, env, state } = setup(t);
  compute.beginGrant(OWNER, WS, L4ES_ORIGIN, "st-3", "verifier-3");
  state.dropConnectReply = true;

  await assert.rejects(
    () => finishL4esConnect(dir, OWNER, WS, { code: "code-3", state: "st-3" }, env),
    /Network connection lost after DO commit/,
  );
  assert.equal(db.one("SELECT token FROM workspace_l4es WHERE workspace = ?", WS)?.token, `${SEALED}${NEW_TOKEN}`);
  assert.deepEqual(state.revokedTokens, [], "post-commit RPC reply loss must not revoke committed token");
});

test("finishL4esConnect revokes the minted token on confirmed pre-commit refusal", async (t) => {
  const { db, compute, dir, env, state } = setup(t);
  // Existing managed station bound to a different L4ES org causes l4es_in_use before commit.
  db.run(
    "INSERT INTO managed_stations (id, workspace, provider, name, size, created_by, created_at) VALUES ('m1', ?, 'l4es', 'S1', 'standard', ?, ?)",
    WS, OWNER, NOW,
  );
  compute.beginGrant(OWNER, WS, L4ES_ORIGIN, "st-4", "verifier-4");

  await assert.rejects(
    () => finishL4esConnect(dir, OWNER, WS, { code: "code-4", state: "st-4" }, env),
    /^Error: l4es_in_use$/,
  );
  assert.equal(db.one("SELECT token FROM workspace_l4es WHERE workspace = ?", WS), undefined);
  assert.deepEqual(state.revokedTokens, [NEW_TOKEN], "confirmed pre-commit refusal must revoke the unstored token");
});

test("disconnectL4es returns { l4es: null } even when best-effort revokeRetired throws", async (t) => {
  const { db, compute, dir, env, state } = setup(t);
  await compute.connect(OWNER, WS, { url: L4ES_ORIGIN, org_id: 21, org_name: "Example Compute", token: "sbx_old_token_12345" });
  state.failL4esRetired = true;

  const res = await disconnectL4es(dir, OWNER, WS, env);
  assert.deepEqual(res, { l4es: null });
  assert.equal(db.one("SELECT 1 AS x FROM workspace_l4es WHERE workspace = ?", WS), undefined);
  assert.equal(db.one("SELECT COUNT(*) AS n FROM l4es_retired")?.n, 1, "retired token stays queued for minute cron");
});
