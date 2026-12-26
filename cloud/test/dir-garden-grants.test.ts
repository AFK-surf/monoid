import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { clock } from "../src/auth.ts";
import { DirectoryDb, type DirectoryHost } from "../src/directory/db.ts";
import { DirectoryGarden, type GardenSealer } from "../src/directory/garden.ts";
import { initSchema } from "../src/directory/schema.ts";
import { DirectoryError } from "../src/directory/types.ts";
import type { Env } from "../src/env.ts";

function makeFixture(opts?: { unsealGrant?: (sealed: string) => Promise<string | null> }) {
  const sqlite = new DatabaseSync(":memory:");
  const ctx = {
    storage: {
      sql: {
        exec(query: string, ...args: unknown[]) {
          if (args.length === 0 && query.includes(";") && !/^\s*(?:SELECT|PRAGMA|WITH)\b/i.test(query)) {
            sqlite.exec(query);
            return { toArray: () => [], rowsWritten: 0 };
          }
          const stmt = sqlite.prepare(query);
          if (/^\s*(?:SELECT|PRAGMA|WITH)\b/i.test(query) || /\bRETURNING\b/i.test(query)) {
            const rows = stmt.all(...(args as never[]));
            return { toArray: () => rows, rowsWritten: rows.length };
          }
          const res = stmt.run(...(args as never[]));
          return { toArray: () => [], rowsWritten: Number(res.changes) };
        },
      },
      transactionSync<T>(fn: () => T): T {
        sqlite.exec("BEGIN");
        try {
          const out = fn();
          sqlite.exec("COMMIT");
          return out;
        } catch (err) {
          sqlite.exec("ROLLBACK");
          throw err;
        }
      },
    },
  } as unknown as DurableObjectState;

  const db = new DirectoryDb(ctx, { PUBLIC_ORIGIN: "https://app.still.fail" } as Env);
  initSchema(db, {
    freePlan() {},
    stationMembers() {},
    stationCapFloor() {},
  });

  const changedCalls: Array<{ workspace: string; list: boolean; stations?: string }> = [];
  const host = {
    changed(workspace: string, list: boolean, _also?: Iterable<string>, _only?: "lock" | "requests" | null, stations?: "all" | "full" | "none") {
      changedCalls.push({ workspace, list, stations });
      return null;
    },
  } as unknown as DirectoryHost;

  const sealer: GardenSealer = {
    async sealToken(token: string) {
      return `sealed1:tok:${token}`;
    },
    async unsealToken(sealed: string) {
      return sealed.startsWith("sealed1:tok:") ? sealed.slice("sealed1:tok:".length) : null;
    },
    async sealGrant(code: string) {
      return `sealed1:grant:${code}`;
    },
    unsealGrant:
      opts?.unsealGrant ??
      (async (sealed: string) => (sealed.startsWith("sealed1:grant:") ? sealed.slice("sealed1:grant:".length) : null)),
  };

  const garden = new DirectoryGarden(db, host, sealer);

  function addWorkspace(id: string, name: string, managers: string[]): void {
    db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES (?, ?, ?, ?)", id, name, managers[0]!, 100);
    for (let i = 0; i < managers.length; i += 1) {
      const sub = managers[i]!;
      const role = i === 0 ? "owner" : "admin";
      db.run("INSERT OR IGNORE INTO users (sub, email, name, created_at) VALUES (?, ?, ?, ?)", sub, `${sub}@example.test`, sub, 100);
      db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, ?, ?, ?)", id, sub, role, 100);
    }
  }

  return { sqlite, db, garden, changedCalls, addWorkspace };
}

function setClockSec(t: test.TestContext, initialSec: number): (sec: number) => void {
  const orig = clock.now;
  let currentMs = initialSec * 1000;
  clock.now = () => currentMs;
  t.after(() => {
    clock.now = orig;
  });
  return (sec: number) => {
    currentMs = sec * 1000;
  };
}

test("cross-workspace beginGrant does not sweep another workspace's in-flight grant at expires_at boundary before connect", async (t) => {
  const setSec = setClockSec(t, 1000);
  const f = makeFixture();
  t.after(() => f.sqlite.close());

  f.addWorkspace("ws_a", "Alpha", ["owner_a"]);
  f.addWorkspace("ws_b", "Beta", ["owner_b"]);

  const prepA = f.garden.workspaceName("owner_a", "ws_a");
  assert.deepEqual(
    await f.garden.beginGrant("owner_a", "ws_a", {
      origin: "https://monoid.garden",
      device_code: "dev_a",
      user_code: "AAAA-1111",
      expires_at: 1600,
      expected_grant: prepA.expected_grant,
      expected_token_id: prepA.expected_token_id,
    }),
    { saved: true },
  );

  // Manager A starts /garden/finish just before expires_at: readGrant succeeds.
  setSec(1599);
  const grantA = await f.garden.readGrant("owner_a", "ws_a");
  assert.equal(grantA.device_code, "dev_a");

  // While /api/v1/auth/device/token is in flight, clock reaches expires_at and unrelated workspace B starts connecting.
  setSec(1600);
  const prepB = f.garden.workspaceName("owner_b", "ws_b");
  assert.deepEqual(
    await f.garden.beginGrant("owner_b", "ws_b", {
      origin: "https://monoid.garden",
      device_code: "dev_b",
      user_code: "BBBB-2222",
      expires_at: 2200,
      expected_grant: prepB.expected_grant,
      expected_token_id: prepB.expected_token_id,
    }),
    { saved: true },
  );

  // Garden approved workspace A's token: connect must still consume workspace A's in-flight grant and bind.
  const bound = await f.garden.connect("owner_a", "ws_a", {
    origin: "https://monoid.garden",
    tenant_id: "ten_a",
    tenant_slug: "alpha",
    principal_id: "prn_a",
    handle: "alpha-bot",
    token_id: "tok_a",
    token: "mg_tok_a",
    expected_sealed: grantA.sealed,
  });
  assert.equal(bound.saved, true);
  assert.equal(f.garden.stationGarden("ws_a")?.token, "mg_tok_a");
  assert.deepEqual(f.changedCalls, [{ workspace: "ws_a", list: true, stations: "full" }]);
});

test("same-workspace expired readGrant poll does not delete an in-flight connect grant and keeps returning garden_expired", async (t) => {
  const setSec = setClockSec(t, 1000);
  const f = makeFixture();
  t.after(() => f.sqlite.close());

  f.addWorkspace("ws_a", "Alpha", ["owner_a"]);
  const prepA = f.garden.workspaceName("owner_a", "ws_a");
  assert.deepEqual(
    await f.garden.beginGrant("owner_a", "ws_a", {
      origin: "https://monoid.garden",
      device_code: "dev_a",
      user_code: "AAAA-1111",
      expires_at: 1600,
      expected_grant: prepA.expected_grant,
      expected_token_id: prepA.expected_token_id,
    }),
    { saved: true },
  );

  // Tab 1 reads the grant before expires_at and awaits Garden /device/token.
  setSec(1599);
  const grantA = await f.garden.readGrant("owner_a", "ws_a");

  // At expires_at, Tab 2 polls readGrant twice: both must fail garden_expired without deleting Tab 1's row.
  setSec(1600);
  await assert.rejects(() => f.garden.readGrant("owner_a", "ws_a"), (err: unknown) => err instanceof DirectoryError && err.status === 409 && err.code === "garden_expired");
  await assert.rejects(() => f.garden.readGrant("owner_a", "ws_a"), (err: unknown) => err instanceof DirectoryError && err.status === 409 && err.code === "garden_expired");

  // Tab 1 finishes with the approved token and still binds cleanly.
  const bound = await f.garden.connect("owner_a", "ws_a", {
    origin: "https://monoid.garden",
    tenant_id: "ten_a",
    tenant_slug: "alpha",
    principal_id: "prn_a",
    handle: "alpha-bot",
    token_id: "tok_a",
    token: "mg_tok_a",
    expected_sealed: grantA.sealed,
  });
  assert.equal(bound.saved, true);
  assert.equal(f.garden.stationGarden("ws_a")?.handle, "alpha-bot");
  assert.deepEqual(f.changedCalls, [{ workspace: "ws_a", list: true, stations: "full" }]);
});

test("retrying beginGrant after an already-expired grant ignores expired cipher and survives cross-workspace sweep", async (t) => {
  const setSec = setClockSec(t, 1000);
  const f = makeFixture();
  t.after(() => f.sqlite.close());

  f.addWorkspace("ws_a", "Alpha", ["owner_a"]);
  f.addWorkspace("ws_b", "Beta", ["owner_b"]);

  const initialA = f.garden.workspaceName("owner_a", "ws_a");
  assert.deepEqual(
    await f.garden.beginGrant("owner_a", "ws_a", {
      origin: "https://monoid.garden",
      device_code: "dev_expired",
      user_code: "OLD0-0000",
      expires_at: 1600,
      expected_grant: initialA.expected_grant,
      expected_token_id: initialA.expected_token_id,
    }),
    { saved: true },
  );

  // Move past the sweep grace window so workspace B actually sweeps workspace A's old expired row.
  setSec(6000);
  const retryPrepA = f.garden.workspaceName("owner_a", "ws_a");
  assert.equal(retryPrepA.expected_grant, null);

  const prepB = f.garden.workspaceName("owner_b", "ws_b");
  assert.deepEqual(
    await f.garden.beginGrant("owner_b", "ws_b", {
      origin: "https://monoid.garden",
      device_code: "dev_b",
      user_code: "BBBB-2222",
      expires_at: 6600,
      expected_grant: prepB.expected_grant,
      expected_token_id: prepB.expected_token_id,
    }),
    { saved: true },
  );

  // Workspace A's retry must succeed even though workspace B swept its old expired row in between.
  assert.deepEqual(
    await f.garden.beginGrant("owner_a", "ws_a", {
      origin: "https://monoid.garden",
      device_code: "dev_new_a",
      user_code: "NEW1-1111",
      expires_at: 6600,
      expected_grant: retryPrepA.expected_grant,
      expected_token_id: retryPrepA.expected_token_id,
    }),
    { saved: true },
  );
  const readNew = await f.garden.readGrant("owner_a", "ws_a");
  assert.equal(readNew.device_code, "dev_new_a");
});

test("in-flight beginGrant succeeds when the expected grant expires during /device/start alongside another workspace beginGrant and local readGrant", async (t) => {
  const setSec = setClockSec(t, 1000);
  const f = makeFixture();
  t.after(() => f.sqlite.close());

  f.addWorkspace("ws_a", "Alpha", ["owner_a"]);
  f.addWorkspace("ws_b", "Beta", ["owner_b"]);

  const prep1 = f.garden.workspaceName("owner_a", "ws_a");
  assert.deepEqual(
    await f.garden.beginGrant("owner_a", "ws_a", {
      origin: "https://monoid.garden",
      device_code: "dev_live",
      user_code: "LIVE-1111",
      expires_at: 1600,
      expected_grant: prep1.expected_grant,
      expected_token_id: prep1.expected_token_id,
    }),
    { saved: true },
  );

  // Manager A starts a reconnect while dev_live is still unexpired.
  setSec(1599);
  const prep2 = f.garden.workspaceName("owner_a", "ws_a");
  assert.equal(prep2.expected_grant, "sealed1:grant:dev_live");

  // During /device/start, dev_live expires, workspace B starts a connect, and another tab polls readGrant on ws_a.
  setSec(1600);
  const prepB = f.garden.workspaceName("owner_b", "ws_b");
  assert.deepEqual(
    await f.garden.beginGrant("owner_b", "ws_b", {
      origin: "https://monoid.garden",
      device_code: "dev_b",
      user_code: "BBBB-2222",
      expires_at: 2200,
      expected_grant: prepB.expected_grant,
      expected_token_id: prepB.expected_token_id,
    }),
    { saved: true },
  );
  await assert.rejects(() => f.garden.readGrant("owner_a", "ws_a"), (err: unknown) => err instanceof DirectoryError && err.status === 409 && err.code === "garden_expired");

  // Manager A's beginGrant still matches dev_live and succeeds.
  assert.deepEqual(
    await f.garden.beginGrant("owner_a", "ws_a", {
      origin: "https://monoid.garden",
      device_code: "dev_replacement",
      user_code: "REPL-2222",
      expires_at: 2200,
      expected_grant: prep2.expected_grant,
      expected_token_id: prep2.expected_token_id,
    }),
    { saved: true },
  );
  const readRepl = await f.garden.readGrant("owner_a", "ws_a");
  assert.equal(readRepl.device_code, "dev_replacement");
});

test("CAS still blocks stale beginGrant when a newer live grant or disconnect races, and sweeps stale grants past grace window", async (t) => {
  const setSec = setClockSec(t, 1000);
  const f = makeFixture();
  t.after(() => f.sqlite.close());

  f.addWorkspace("ws_a", "Alpha", ["owner_a", "admin_a"]);
  assert.equal(f.db.one("SELECT role FROM members WHERE workspace = 'ws_a' AND sub = 'admin_a'")?.role, "admin");
  f.addWorkspace("ws_b", "Beta", ["owner_b"]);
  f.addWorkspace("ws_c", "Gamma", ["owner_c"]);

  // 1. Seed expired grant on ws_a; both owner_a and admin_a read expected_grant = null; admin_a wins, owner_a is rejected.
  const seed = f.garden.workspaceName("owner_a", "ws_a");
  assert.deepEqual(
    await f.garden.beginGrant("owner_a", "ws_a", {
      origin: "https://monoid.garden",
      device_code: "dev_old",
      user_code: "OLD1-1111",
      expires_at: 1100,
      expected_grant: seed.expected_grant,
      expected_token_id: seed.expected_token_id,
    }),
    { saved: true },
  );

  setSec(1200);
  const slowOwner = f.garden.workspaceName("owner_a", "ws_a");
  const fastAdmin = f.garden.workspaceName("admin_a", "ws_a");
  assert.equal(slowOwner.expected_grant, null);
  assert.equal(fastAdmin.expected_grant, null);

  assert.deepEqual(
    await f.garden.beginGrant("admin_a", "ws_a", {
      origin: "https://monoid.garden",
      device_code: "dev_fast",
      user_code: "FAST-1111",
      expires_at: 1800,
      expected_grant: fastAdmin.expected_grant,
      expected_token_id: fastAdmin.expected_token_id,
    }),
    { saved: true },
  );
  assert.deepEqual(
    await f.garden.beginGrant("owner_a", "ws_a", {
      origin: "https://monoid.garden",
      device_code: "dev_slow",
      user_code: "SLOW-1111",
      expires_at: 1800,
      expected_grant: slowOwner.expected_grant,
      expected_token_id: slowOwner.expected_token_id,
    }),
    { saved: false },
  );
  assert.equal((await f.garden.readGrant("admin_a", "ws_a")).device_code, "dev_fast");

  // 2. Explicit disconnect cancelling a live grant rejects a stale beginGrant that captured that live grant.
  const beforeDisconnect = f.garden.workspaceName("owner_a", "ws_a");
  assert.equal(beforeDisconnect.expected_grant, "sealed1:grant:dev_fast");
  await f.garden.disconnect("admin_a", "ws_a");
  assert.deepEqual(f.changedCalls, []);
  assert.deepEqual(
    await f.garden.beginGrant("owner_a", "ws_a", {
      origin: "https://monoid.garden",
      device_code: "dev_after_cancel",
      user_code: "CANC-1111",
      expires_at: 1800,
      expected_grant: beforeDisconnect.expected_grant,
      expected_token_id: beforeDisconnect.expected_token_id,
    }),
    { saved: false },
  );

  // 3. Garbage collection: grants expired > 1 hour ago are swept by another workspace's beginGrant,
  //    while freshly expired grants remain protected during the grace window.
  setSec(2000);
  const prepB = f.garden.workspaceName("owner_b", "ws_b");
  await f.garden.beginGrant("owner_b", "ws_b", {
    origin: "https://monoid.garden",
    device_code: "dev_b_stale",
    user_code: "STAL-1111",
    expires_at: 2100,
    expected_grant: prepB.expected_grant,
    expected_token_id: prepB.expected_token_id,
  });
  const prepC = f.garden.workspaceName("owner_c", "ws_c");
  await f.garden.beginGrant("owner_c", "ws_c", {
    origin: "https://monoid.garden",
    device_code: "dev_c_recent",
    user_code: "RECN-1111",
    expires_at: 5699,
    expected_grant: prepC.expected_grant,
    expected_token_id: prepC.expected_token_id,
  });

  // At t = 5700: ws_b expired 3600s ago (swept), ws_c expired 1s ago (kept).
  setSec(5700);
  const prepA = f.garden.workspaceName("owner_a", "ws_a");
  assert.deepEqual(
    await f.garden.beginGrant("owner_a", "ws_a", {
      origin: "https://monoid.garden",
      device_code: "dev_a_sweep",
      user_code: "SWP1-1111",
      expires_at: 6300,
      expected_grant: prepA.expected_grant,
      expected_token_id: prepA.expected_token_id,
    }),
    { saved: true },
  );
  const remaining = f.db.rows("SELECT workspace FROM garden_grants ORDER BY workspace").map((r) => r.workspace);
  assert.deepEqual(remaining, ["ws_a", "ws_c"]);

  // 4. Stale beginGrant expecting live g1 is rejected when another manager replaces g1 with g2.
  const prepLive1 = f.garden.workspaceName("owner_a", "ws_a");
  assert.equal(prepLive1.expected_grant, "sealed1:grant:dev_a_sweep");
  assert.deepEqual(
    await f.garden.beginGrant("admin_a", "ws_a", {
      origin: "https://monoid.garden",
      device_code: "dev_a_newer",
      user_code: "NEW2-2222",
      expires_at: 6300,
      expected_grant: prepLive1.expected_grant,
      expected_token_id: prepLive1.expected_token_id,
    }),
    { saved: true },
  );
  assert.deepEqual(
    await f.garden.beginGrant("owner_a", "ws_a", {
      origin: "https://monoid.garden",
      device_code: "dev_a_stale",
      user_code: "STL2-2222",
      expires_at: 6300,
      expected_grant: prepLive1.expected_grant,
      expected_token_id: prepLive1.expected_token_id,
    }),
    { saved: false },
  );

  // 5. Bound workspace with an expired reconnect grant: disconnect clears both binding and expired grant,
  //    and rejects a stale reconnect beginGrant captured before disconnect.
  const readNewer = await f.garden.readGrant("admin_a", "ws_a");
  const bound = await f.garden.connect("admin_a", "ws_a", {
    origin: "https://monoid.garden",
    tenant_id: "ten_a",
    tenant_slug: "alpha",
    principal_id: "prn_a",
    handle: "alpha-bot",
    token_id: "tok_bound",
    token: "mg_tok_bound",
    expected_sealed: readNewer.sealed,
  });
  assert.equal(bound.saved, true);
  assert.deepEqual(f.changedCalls, [{ workspace: "ws_a", list: true, stations: "full" }]);

  // Seed a reconnect grant on the bound workspace and let it expire.
  const prepReconnect = f.garden.workspaceName("owner_a", "ws_a");
  assert.equal(prepReconnect.expected_grant, null);
  assert.equal(prepReconnect.expected_token_id, "tok_bound");
  assert.deepEqual(
    await f.garden.beginGrant("owner_a", "ws_a", {
      origin: "https://monoid.garden",
      device_code: "dev_bound_expired",
      user_code: "EXP1-1111",
      expires_at: 6400,
      expected_grant: prepReconnect.expected_grant,
      expected_token_id: prepReconnect.expected_token_id,
    }),
    { saved: true },
  );
  setSec(6500);
  assert.ok(f.db.one("SELECT 1 AS x FROM garden_grants WHERE workspace = 'ws_a'"));

  const prepBound = f.garden.workspaceName("owner_a", "ws_a");
  assert.equal(prepBound.expected_grant, null);
  assert.equal(prepBound.expected_token_id, "tok_bound");
  await f.garden.disconnect("admin_a", "ws_a");
  assert.equal(f.db.one("SELECT 1 AS x FROM garden_grants WHERE workspace = 'ws_a'"), undefined);
  assert.deepEqual(f.changedCalls, [
    { workspace: "ws_a", list: true, stations: "full" },
    { workspace: "ws_a", list: true, stations: "full" },
  ]);
  assert.deepEqual(
    await f.garden.beginGrant("owner_a", "ws_a", {
      origin: "https://monoid.garden",
      device_code: "dev_after_disconnect_bound",
      user_code: "BND1-1111",
      expires_at: 7100,
      expected_grant: prepBound.expected_grant,
      expected_token_id: prepBound.expected_token_id,
    }),
    { saved: false },
  );
});

test("readGrant still deletes corrupt unsealable grants and throws garden_expired", async (t) => {
  setClockSec(t, 1000);
  const f = makeFixture({
    unsealGrant: async () => null,
  });
  t.after(() => f.sqlite.close());

  f.addWorkspace("ws_a", "Alpha", ["owner_a"]);
  const prep = f.garden.workspaceName("owner_a", "ws_a");
  assert.deepEqual(
    await f.garden.beginGrant("owner_a", "ws_a", {
      origin: "https://monoid.garden",
      device_code: "dev_corrupt",
      user_code: "CRPT-1111",
      expires_at: 1600,
      expected_grant: prep.expected_grant,
      expected_token_id: prep.expected_token_id,
    }),
    { saved: true },
  );
  await assert.rejects(() => f.garden.readGrant("owner_a", "ws_a"), (err: unknown) => err instanceof DirectoryError && err.status === 409 && err.code === "garden_expired");
  assert.equal(f.db.one("SELECT 1 AS x FROM garden_grants WHERE workspace = 'ws_a'"), undefined);
});
