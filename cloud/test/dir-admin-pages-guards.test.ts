import assert from "node:assert/strict";
import test from "node:test";
import { b64url } from "../src/auth.ts";
import { harness } from "./harness.ts";

const cursorOf = (key: (number | string)[]) => b64url(new TextEncoder().encode(JSON.stringify(key)));
const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

test("adminPagesAll terminates without repeating rows when users, pending emails, and workspaces carry negative timestamps", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const directory = await h.object("DIRECTORY", "primary");
  const now = h.now();

  await directory.sqlBatch([
    [
      "INSERT INTO users (sub, email, email_lower, name, created_at, last_seen) VALUES ('u1', 'u1@example.test', 'u1@example.test', 'U1', ?, ?), ('u2', 'u2@example.test', 'u2@example.test', 'U2', ?, ?), ('u3', 'u3@example.test', 'u3@example.test', 'U3', ?, NULL), ('u4', 'u4@example.test', 'u4@example.test', 'U4', ?, NULL)",
      -50,
      now - 100,
      -100,
      now - 100,
      -50,
      -100,
    ],
    ["INSERT INTO pending (email, beta, may_create, added_by, added_at) VALUES ('p1@example.test', 0, 1, 'admin', ?)", -100],
    [
      "INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w1', 'W1', 'u1', ?), ('w2', 'W2', 'u1', ?), ('w3', 'W3', 'u1', ?), ('w4', 'W4', 'u1', ?)",
      -50,
      -100,
      -50,
      -100,
    ],
    ["INSERT INTO stations (id, last_seen, version) VALUES ('st1', ?, '0.1.1'), ('st2', ?, '0.1.1')", now - 100, now - 100],
    [
      "INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by) VALUES ('w1', 'st1', 'S1', ?, 'u1'), ('w2', 'st2', 'S2', ?, 'u1')",
      now - 200,
      now - 200,
    ],
  ]);

  const userIds = (pages: Array<{ users: Array<{ sub: string }>; pending: Array<{ email: string }>; has_more: boolean; next_cursor: string | null }>) => {
    assert.equal(pages.at(-1)?.has_more, false);
    assert.equal(pages.at(-1)?.next_cursor, null);
    const out = pages.flatMap((p) => [...p.users.map((u) => u.sub), ...p.pending.map((pe) => `email:${pe.email}`)]);
    assert.equal(new Set(out).size, out.length);
    return out;
  };
  const wsIds = (pages: Array<{ workspaces: Array<{ id: string }>; has_more: boolean; next_cursor: string | null }>) => {
    assert.equal(pages.at(-1)?.has_more, false);
    assert.equal(pages.at(-1)?.next_cursor, null);
    const out = pages.flatMap((p) => p.workspaces.map((w) => w.id));
    assert.equal(new Set(out).size, out.length);
    return out;
  };

  const usersCreated = plain(await directory.adminPagesAll("users", { filter: "all", sort: "created" }, 1)) as Array<{
    users: Array<{ sub: string }>;
    pending: Array<{ email: string }>;
    has_more: boolean;
    next_cursor: string | null;
  }>;
  assert.deepEqual(userIds(usersCreated), ["u1", "u3", "u2", "u4", "email:p1@example.test"]);

  const usersSeen = plain(await directory.adminPagesAll("users", { filter: "all", sort: "seen" }, 1)) as Array<{
    users: Array<{ sub: string }>;
    pending: Array<{ email: string }>;
    has_more: boolean;
    next_cursor: string | null;
  }>;
  assert.deepEqual(userIds(usersSeen), ["u1", "u2", "u3", "u4", "email:p1@example.test"]);

  const wsCreated = plain(await directory.adminPagesAll("workspaces", { filter: "all", sort: "created" }, 1)) as Array<{
    workspaces: Array<{ id: string }>;
    has_more: boolean;
    next_cursor: string | null;
  }>;
  assert.deepEqual(wsIds(wsCreated), ["w1", "w3", "w2", "w4"]);

  const wsActive = plain(await directory.adminPagesAll("workspaces", { filter: "all", sort: "active" }, 1)) as Array<{
    workspaces: Array<{ id: string }>;
    has_more: boolean;
    next_cursor: string | null;
  }>;
  assert.deepEqual(wsIds(wsActive), ["w1", "w2", "w3", "w4"]);
});

test("adminUsersPage and adminWorkspacesPage enforce cursor monotonicity for positive k0 and p=1 cursors", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const directory = await h.object("DIRECTORY", "primary");
  const now = h.now();

  await directory.sqlBatch([
    [
      "INSERT INTO users (sub, email, email_lower, name, created_at, last_seen) VALUES ('u1', 'u1@example.test', 'u1@example.test', 'U1', ?, ?), ('u2', 'u2@example.test', 'u2@example.test', 'U2', ?, NULL)",
      now - 500,
      now - 100,
      now - 400,
    ],
    ["INSERT INTO pending (email, beta, may_create, added_by, added_at) VALUES ('p1@example.test', 0, 1, 'admin', ?)", now - 300],
    ["INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w1', 'Alpha', 'u1', ?)", now - 400],
  ]);

  // Every real seen key has k0 <= 0, so a cursor with k0 > 0 must yield an empty page (matching search mode).
  const pastAllUsers = plain(await directory.adminUsersPage({ limit: 10, cursor: cursorOf([1, -now, 0, "u0"]), q: "", filter: "all", sort: "seen" }));
  assert.deepEqual(pastAllUsers.users, []);
  assert.deepEqual(pastAllUsers.pending, []);

  // A seen cursor with p=1 sorts after all p=0 rows at (seen, created), so u1 at (now-100, now-500) must not repeat.
  const afterPending = plain(
    await directory.adminUsersPage({ limit: 10, cursor: cursorOf([-(now - 100), -(now - 500), 1, 1]), q: "", filter: "all", sort: "seen" }),
  );
  assert.deepEqual(
    afterPending.users.map((u: { sub: string }) => u.sub),
    ["u2"],
  );

  const pastAllWorkspaces = plain(
    await directory.adminWorkspacesPage({ limit: 10, cursor: cursorOf([1, -now, "w0"]), q: "", filter: "all", sort: "active" }),
  );
  assert.deepEqual(pastAllWorkspaces.workspaces, []);
});

test("adminUser normalizes mixed-case and padded pending email lookups", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const directory = await h.object("DIRECTORY", "primary");

  await directory.sqlRun("INSERT INTO pending (email, beta, may_create, added_by, added_at) VALUES ('alice@example.test', 1, 1, 'admin', 1700000000)");
  const found = plain(await directory.adminUser("email:  Alice@Example.TEST  "));
  assert.ok("pending" in found);
  assert.equal(found.pending.email, "alice@example.test");
  assert.equal(found.pending.beta, true);
});

test("adminInviteCodesPage ignores a reused rowid from a different created_at second when decoding a cursor", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const directory = await h.object("DIRECTORY", "primary");
  const now = h.now();
  const created = now - 100;

  await directory.sqlRun(
    "INSERT INTO invite_codes (rowid, code, note, created_by, created_at, expires_at) VALUES (1, 'MMMM-1111-1111', '', 'u1', ?, ?), (2, 'ZZZZ-2222-2222', '', 'u1', ?, ?)",
    created,
    now + 1000,
    created,
    now + 1000,
  );

  const page1 = plain(await directory.adminInviteCodesPage({ limit: 1, cursor: null, q: "", filter: "all", sort: "created" }, false));
  assert.deepEqual(
    page1.codes.map((c: { code: string }) => c.code),
    ["MMMM-1111-1111"],
  );
  assert.ok(page1.next_cursor);

  // Delete rowid 1 and reuse rowid 1 with a newer code whose code string sorts AFTER 'ZZZZ-...'.
  await directory.sqlBatch([
    ["DELETE FROM invite_codes WHERE rowid = 1"],
    ["INSERT INTO invite_codes (rowid, code, note, created_by, created_at, expires_at) VALUES (1, 'ZZZZ-9999-9999', '', 'u1', ?, ?)", created + 50, now + 1000],
  ]);

  // Because rowid 1 now belongs to created+50 (not created), cursor lookup must treat the original row as gone and still yield ZZZZ-2222-2222.
  const page2 = plain(await directory.adminInviteCodesPage({ limit: 10, cursor: page1.next_cursor, q: "", filter: "all", sort: "created" }, false));
  assert.deepEqual(
    page2.codes.map((c: { code: string }) => c.code),
    ["ZZZZ-2222-2222"],
  );
});

test("adminOverview next_expiry schedules when a future-created user enters the 12-week window", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const directory = await h.object("DIRECTORY", "primary");
  const now = h.now();

  // Simulate a user whose created_at lies slightly in the future after a backward wall-clock jump.
  await directory.sqlRun("INSERT INTO users (sub, email, email_lower, name, created_at) VALUES ('u1', 'u1@example.test', 'u1@example.test', 'U1', ?)", now + 120);

  const overview = plain(await directory.adminOverview());
  assert.equal(overview.weeks.at(-1)?.count, 0);
  assert.equal(overview.next_expiry, now + 120);
});
