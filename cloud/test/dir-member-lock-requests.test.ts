import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { DirectoryDb, type DirectoryHost } from "../src/directory/db.ts";
import { DirectoryLocks } from "../src/directory/locks.ts";
import { initSchema } from "../src/directory/schema.ts";
import type { Env } from "../src/env.ts";
import type { AccountEvent } from "../src/types.ts";
import { harness } from "./harness.ts";
import { signer } from "./lock-signer.ts";

type Harness = Awaited<ReturnType<typeof harness>>;

async function listen(h: Harness, token: string) {
  const response = await h.fetch("/v1/events", {
    headers: { upgrade: "websocket", "sec-websocket-protocol": `stillfail-events, stillfail-token.${token}` },
  });
  assert.equal(response.status, 101);
  const ws = response.webSocket!;
  ws.accept();
  const got: AccountEvent[] = [];
  ws.addEventListener("message", (event) => {
    if (event.data !== "pong") got.push(JSON.parse(event.data as string) as AccountEvent);
  });
  return {
    async take(): Promise<AccountEvent[]> {
      await h.heard(ws);
      return got.splice(0);
    },
    close() {
      ws.close();
    },
  };
}

test("removeMember deletes pending lock requests, rejects readyLockRequest, and notifies open clients", async () => {
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const bobTokens = await h.login("bob");
    const alice = h.as(aliceTokens);
    const bob = h.as(bobTokens);
    const w = ((await (await alice("POST", "/v1/workspaces", { name: "SafeTeam" })).json()) as { id: string }).id;
    assert.equal((await alice("POST", `/v1/workspaces/${w}/members`, { role: "member", emails: ["bob@example.test"] })).status, 200);

    // Enable safe mode with Alice as the lock owner while Bob is a newcomer requesting device confirmation.
    const genesis = await signer(aliceTokens.subject).genesis(w);
    assert.equal((await alice("POST", `/v1/workspaces/${w}/lock`, { entries: [genesis] })).status, 200);

    const base = "ab".repeat(32);
    assert.equal((await bob("POST", `/v1/workspaces/${w}/lock/requests`, { base, kind: "app", label: "Bob Mac" })).status, 200);
    assert.equal(((await (await alice("GET", `/v1/workspaces/${w}`)).json()) as { lock_requests: number }).lock_requests, 1);
    assert.deepEqual(
      (((await (await alice("GET", `/v1/workspaces/${w}/lock/requests`)).json()) as { requests: { base: string }[] }).requests).map((r) => r.base),
      [base],
    );

    const onAlice = await listen(h, aliceTokens.access_token);
    await onAlice.take();

    assert.equal((await alice("DELETE", `/v1/workspaces/${w}/members/${bobTokens.subject}`)).status, 200);
    const events = await onAlice.take();
    assert.ok(
      events.some((ev) => ev.type === "workspace" && ev.id === w && "requests" in ev && ev.requests === true),
      `expected requests refresh event, got ${JSON.stringify(events)}`,
    );
    assert.equal(((await (await alice("GET", `/v1/workspaces/${w}`)).json()) as { lock_requests: number }).lock_requests, 0);
    assert.deepEqual(
      ((await (await alice("GET", `/v1/workspaces/${w}/lock/requests`)).json()) as { requests: unknown[] }).requests,
      [],
    );
    const ready = await alice("POST", `/v1/workspaces/${w}/lock/requests/${base}/ready`);
    assert.equal(ready.status, 404);
    assert.equal(((await ready.json()) as { error: string }).error, "request_not_found");
    onAlice.close();
  } finally {
    await h.close();
  }
});

test("deleteAccount notifies workspaces whose pending lock requests or invitations are removed", async () => {
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const bobTokens = await h.login("bob");
    const alice = h.as(aliceTokens);
    const bob = h.as(bobTokens);
    const w1 = ((await (await alice("POST", "/v1/workspaces", { name: "Shared" })).json()) as { id: string }).id;
    const w2 = ((await (await alice("POST", "/v1/workspaces", { name: "Invited" })).json()) as { id: string }).id;
    assert.equal((await alice("POST", `/v1/workspaces/${w1}/members`, { role: "member", emails: ["bob@example.test"] })).status, 200);
    assert.equal((await alice("POST", `/v1/workspaces/${w2}/invitations`, { role: "member", email: "bob@example.test" })).status, 200);

    const base = "cd".repeat(32);
    assert.equal((await bob("POST", `/v1/workspaces/${w1}/lock/requests`, { base, kind: "web", label: "Chrome" })).status, 200);

    const onAlice = await listen(h, aliceTokens.access_token);
    await onAlice.take();

    assert.equal((await bob("DELETE", "/v1/me")).status, 200);
    const events = await onAlice.take();
    assert.ok(
      events.some((ev) => ev.type === "workspace" && ev.id === w1 && "requests" in ev && ev.requests === true),
      `expected requests refresh event for ${w1}, got ${JSON.stringify(events)}`,
    );
    assert.ok(
      events.some((ev) => ev.type === "workspace" && ev.id === w2),
      `expected workspace update event for ${w2}, got ${JSON.stringify(events)}`,
    );
    assert.equal(((await (await alice("GET", `/v1/workspaces/${w1}`)).json()) as { lock_requests: number }).lock_requests, 0);
    assert.deepEqual(((await (await alice("GET", `/v1/workspaces/${w2}`)).json()) as { invitations: unknown[] }).invitations, []);
    onAlice.close();
  } finally {
    await h.close();
  }
});

test("deleteAccount sweeps pending, added, invitations, and mail retries for uppercase non-ASCII emails", async (t: TestContext) => {
  const h = await harness({ mail: () => false });
  t.after(() => h.close());
  const aliceTokens = await h.login("alice");
  const alice = h.as(aliceTokens);

  const flow = await h.begin("sub-omer");
  h.codes.get(flow.googleCode)!.claims = { email: "Ömer@example.test" };
  const exchanged = await h.exchange(flow, (await h.complete(flow)).code);
  assert.equal(exchanged.status, 200);
  const omerTokens = (await exchanged.json()) as typeof aliceTokens;
  assert.equal(omerTokens.email, "Ömer@example.test");
  const omer = h.as(omerTokens);

  const w1 = ((await (await alice("POST", "/v1/workspaces", { name: "Shared" })).json()) as { id: string }).id;
  const w2 = ((await (await alice("POST", "/v1/workspaces", { name: "Invited" })).json()) as { id: string }).id;
  const w3 = ((await (await alice("POST", "/v1/workspaces", { name: "Added" })).json()) as { id: string }).id;
  assert.equal((await alice("POST", `/v1/workspaces/${w1}/members`, { role: "member", emails: ["ömer@example.test"] })).status, 200);
  assert.equal((await alice("POST", `/v1/workspaces/${w2}/invitations`, { role: "member", email: "ömer@example.test" })).status, 200);

  const dir = await h.object("DIRECTORY", "primary");
  await dir.sqlRun("INSERT INTO pending (email, beta, may_create, added_by, added_at) VALUES (?, 1, 1, 'admin', ?)", "ömer@example.test", h.now());
  await dir.sqlRun("INSERT INTO added (workspace, email, role, added_by, added_at) VALUES (?, ?, 'member', ?, ?)", w3, "ömer@example.test", aliceTokens.subject, h.now());
  assert.equal((await dir.sqlRows("SELECT email FROM added_mail_retries WHERE workspace = ? AND email = ?", w1, "ömer@example.test")).length, 1);

  const onAlice = await listen(h, aliceTokens.access_token);
  t.after(() => onAlice.close());
  await onAlice.take();

  assert.equal((await omer("DELETE", "/v1/me")).status, 200);
  const events = await onAlice.take();

  assert.deepEqual(await dir.sqlRows("SELECT email FROM pending WHERE email = ?", "ömer@example.test"), []);
  assert.deepEqual(await dir.sqlRows("SELECT workspace FROM added WHERE email = ?", "ömer@example.test"), []);
  assert.deepEqual(await dir.sqlRows("SELECT workspace FROM invitations WHERE email = ?", "ömer@example.test"), []);
  assert.deepEqual(await dir.sqlRows("SELECT workspace FROM added_mail_retries WHERE email = ?", "ömer@example.test"), []);
  assert.deepEqual(((await (await alice("GET", `/v1/workspaces/${w2}`)).json()) as { invitations: unknown[] }).invitations, []);
  assert.deepEqual(((await (await alice("GET", `/v1/workspaces/${w3}`)).json()) as { added: unknown[] }).added, []);
  assert.ok(events.some((ev) => ev.type === "workspace" && ev.id === w2), `expected update for ${w2}, got ${JSON.stringify(events)}`);
  assert.ok(events.some((ev) => ev.type === "workspace" && ev.id === w3), `expected update for ${w3}, got ${JSON.stringify(events)}`);
});

test("DirectoryLocks ignores orphaned lock_requests rows belonging to non-members", async (t: TestContext) => {
  const now = 1_900_000_000;
  t.mock.timers.enable({ apis: ["Date"], now: now * 1000 });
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
  const db = new DirectoryDb({ storage } as unknown as DurableObjectState, {} as Env);
  initSchema(db, { freePlan() {}, stationMembers() {}, stationCapFloor() {} });
  const ws = "01J00000000000000000000002";
  const owner = "sub-owner";
  const member = "sub-member";
  const ghost = "sub-ghost";
  db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES (?, 'Team', ?, ?)", ws, owner, now);
  db.run("INSERT INTO users (sub, email, name, picture, created_at) VALUES (?, 'owner@example.test', 'Owner', '', ?)", owner, now);
  db.run("INSERT INTO users (sub, email, name, picture, created_at) VALUES (?, 'member@example.test', 'Member', '', ?)", member, now);
  db.run("INSERT INTO users (sub, email, name, picture, created_at) VALUES (?, 'ghost@example.test', 'Ghost', '', ?)", ghost, now);
  db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, ?, 'owner', ?)", ws, owner, now);
  db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, ?, 'member', ?)", ws, member, now);

  const memberBase = "11".repeat(32);
  const ghostBase = "22".repeat(32);
  const reqBody = JSON.stringify({ kind: "app", label: "Phone", sign_key: null, endpoints: [] });
  db.run("INSERT INTO lock_requests (workspace, base, sub, request, created_at) VALUES (?, ?, ?, ?, ?)", ws, memberBase, member, reqBody, now);
  db.run("INSERT INTO lock_requests (workspace, base, sub, request, created_at) VALUES (?, ?, ?, ?, ?)", ws, ghostBase, ghost, reqBody, now);

  const locks = new DirectoryLocks(db, { changed() { return null; } } as unknown as DirectoryHost, new Set());
  assert.equal(locks.lockRequestCount(ws, owner, "owner"), 1);
  const listed = await locks.lockRequests(owner, ws);
  assert.deepEqual(listed.requests.map((r) => r.base), [memberBase]);
  assert.throws(() => locks.readyLockRequest(owner, ws, ghostBase), /request_not_found/);
});
