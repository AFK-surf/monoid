import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";

// Moving one cloud's accounts into another (src/move.ts).

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
async function key() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (message: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));
  return { id, sign };
}

test("a cloud's accounts, workspaces, stations and sessions go whole into another that is moving, and only into one", async () => {
  const from = await harness();
  const into = await harness({ moving: true, signingKey: from.signingKey });
  try {
    // Alice's workspace, Bob in it, a station enrolled: what there is to move.
    const aliceTokens = await from.login("alice");
    await from.login("bob");
    const alice = from.as(aliceTokens);
    const id = ((await (await alice("POST", "/v1/workspaces", { name: "Home" })).json()) as { id: string }).id;
    assert.equal((await alice("POST", `/v1/workspaces/${id}/members`, { role: "member", emails: ["bob@example.test"] })).status, 200);
    const enrollment = (await (await alice("POST", `/v1/workspaces/${id}/enrollments`, { name: "willow" })).json()) as { token: string };
    const station = await key();
    const enrolled = await from.fetch("/v1/stations/enroll", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: enrollment.token, station: station.id, signature: await station.sign(`stillfail-station-enroll-v1:${from.origin}:${enrollment.token}:${station.id}`) }),
    });
    assert.equal(enrolled.status, 200);

    const admin = (h: typeof from, token = h.adminToken) => ({ authorization: `Bearer ${token}` });
    assert.equal((await from.fetch("/v1/admin/move/export", { method: "POST" })).status, 401, "the admin's token only");
    // A cloud in use is neither exported nor written over until MOVING is enabled.
    const notMovingExport = await from.fetch("/v1/admin/move/export", { method: "POST", headers: admin(from) });
    assert.equal(notMovingExport.status, 409);
    assert.deepEqual(await notMovingExport.json(), { error: "not_moving" });
    await from.setMoving(true);
    const exported = await (await from.fetch("/v1/admin/move/export", { method: "POST", headers: admin(from) })).json() as { directory: Record<string, Record<string, unknown>[]>; accounts: Record<string, Record<string, unknown>> };
    assert.equal(exported.directory.users!.length, 2);
    assert.equal(exported.directory.workspaces!.length, 1);
    assert.equal(exported.directory.station_members!.length, 1);
    assert.ok(!("outbox" in exported.directory) && !("live" in exported.directory) && !("hits" in exported.directory), "what is the object's own stays");
    assert.equal(Object.keys(exported.accounts).length, 2);
    assert.ok(Object.values(exported.accounts).every((a) => (a.account as { sessions: unknown[] }).sessions.length === 1), "each account's session goes with it");

    // A cloud in use is never written over.
    await from.setMoving(false);
    assert.equal((await from.fetch("/v1/admin/move/import", { method: "POST", headers: { ...admin(from), "content-type": "application/json" }, body: JSON.stringify(exported) })).status, 409);

    // The one moving takes it whole, and gives back the same.
    const written = await into.fetch("/v1/admin/move/import", { method: "POST", headers: { ...admin(into), "content-type": "application/json" }, body: JSON.stringify(exported) });
    assert.equal(written.status, 200);
    assert.equal(((await written.json()) as { accounts: number }).accounts, 2);
    const again = await (await into.fetch("/v1/admin/move/export", { method: "POST", headers: admin(into) })).json();
    assert.deepEqual(again, exported);

    // While moving, everything else waits (503, never a 401 that signs anyone out); installing a station does not.
    const me = await into.fetch("/v1/me", { headers: { authorization: `Bearer ${aliceTokens.access_token}` } });
    assert.equal(me.status, 503);
    assert.equal(((await me.json()) as { error: string }).error, "moving");
    // (its body read: the installer is past 64 KiB, and a body left unread holds workerd's stream open, so close() waits)
    const installer = await into.fetch("/install.sh");
    assert.equal(installer.status, 200);
    await installer.text();
  } finally {
    await from.close();
    await into.close();
  }
});

test("an icon moved or listed while the bucket fails once is tried again; failing twice, it is unavailable", async () => {
  const h = await harness({ moving: true });
  try {
    const name = `${"a".repeat(32)}.png`;
    const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const headers = { authorization: `Bearer ${h.adminToken}` };
    const put = () => h.fetch(`/v1/admin/move/icons/${name}`, { method: "PUT", headers: { ...headers, "content-type": "image/png" }, body: bytes });
    const list = () => h.fetch("/v1/admin/move/icons", { headers });
    const unavailable = async (answer: Awaited<ReturnType<typeof put>>) => {
      assert.deepEqual([answer.status, answer.headers.get("retry-after"), answer.headers.get("cache-control")], [503, "5", "no-store"]);
      assert.deepEqual(await answer.json(), { error: "release_unavailable" });
    };
    await h.failBucket({ put: 2, list: 2 });
    await unavailable(await put());
    await unavailable(await list());
    assert.deepEqual(await h.failBucket({ put: 1, list: 1 }), [`put icons/${name}`, `put icons/${name}`, "list", "list"]);
    assert.equal((await put()).status, 200);
    assert.deepEqual(await (await list()).json(), { icons: [name] });
    assert.equal((await h.failBucket()).length, 4);
    const kept = await h.fetch(`/v1/icons/${name}`);
    assert.deepEqual(new Uint8Array(await kept.arrayBuffer()), bytes, "the second put had the same bytes");
  } finally {
    await h.close();
  }
});

test("moveImport resets cached relay, lock and presence state and arms Directory and Account alarms", async () => {
  const fromRelay = "https://203.0.113.10";
  const destRelay = "https://203.0.113.20";
  const from = await harness({ relayUrls: fromRelay });
  const into = await harness({ signingKey: from.signingKey, relayUrls: destRelay });
  try {
    const aliceTokens = await from.login("alice");
    const bobTokens = await from.login("bob");
    const alice = from.as(aliceTokens);
    const wsId = ((await (await alice("POST", "/v1/workspaces", { name: "Migrated" })).json()) as { id: string }).id;

    // Seed source state: quarantined relay, ActivityKit registration, and an unverified lock row.
    const fromDir = await from.object("DIRECTORY", "primary");
    await fromDir.relaySetQuarantined([{ url: fromRelay, quarantined_at: from.now() }]);
    const activityExpires = from.now() * 1000 + 300_000;
    await fromDir.sqlRun(
      "INSERT INTO activity_push (sub, sid, workspace, expires, token, snapshot) VALUES (?, ?, ?, ?, ?, ?)",
      aliceTokens.subject, aliceTokens.session_id, wsId, activityExpires, "ab".repeat(32), "{}",
    );
    await fromDir.sqlRun(
      "INSERT INTO lock_entries (workspace, seq, hash, entry) VALUES (?, 0, 'badhash', '{not-json')",
      wsId,
    );

    // Warm destination caches before enabling MOVING: lockSeen set and Account presence.
    const intoDir = await into.object("DIRECTORY", "primary");
    const destAliceTokens = await into.login("alice");
    await intoDir.sqlRun("INSERT INTO workspaces (id, name, created_by, created_at) VALUES (?, 'Pre', ?, ?)", wsId, destAliceTokens.subject, into.now());
    await intoDir.sqlRun("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, ?, 'owner', ?)", wsId, destAliceTokens.subject, into.now());
    assert.equal((await intoDir.lock(destAliceTokens.subject, wsId, -1)).head, null);
    const destPresence = await into.as(destAliceTokens)("POST", "/v1/presence", { focused: true, app: "desktop", workspace: null, chat: null });
    assert.equal(destPresence.status, 204);
    const intoAlice = await into.object("ACCOUNTS", aliceTokens.subject);
    assert.equal((await intoAlice.activePresence()).length, 1);

    // Export from source and import into destination while both are MOVING.
    await from.setMoving(true);
    await into.setMoving(true);
    const exported = await (await from.fetch("/v1/admin/move/export", {
      method: "POST",
      headers: { authorization: `Bearer ${from.adminToken}` },
    })).json() as { directory: Record<string, Record<string, unknown>[]>; accounts: Record<string, Record<string, unknown>> };
    const imported = await into.fetch("/v1/admin/move/import", {
      method: "POST",
      headers: { authorization: `Bearer ${into.adminToken}`, "content-type": "application/json" },
      body: JSON.stringify(exported),
    });
    assert.equal(imported.status, 200);
    await into.setMoving(false);

    // 1. Imported quarantined relay keeps its quarantined_at after moveImport.
    const beforeLoad = (await intoDir.relayList()) as { relays: { url: string; quarantined_at: number | null }[] };
    assert.notEqual(beforeLoad.relays.find((r) => r.url === fromRelay)?.quarantined_at, null);

    // 2. Imported lock_entries are re-validated instead of skipped by pre-import lockSeen cache.
    assert.equal((await intoDir.lock(aliceTokens.subject, wsId, -1)).head, null, "lockSeen must reset on moveImport so corrupt imported entries are cut");

    // 3. Directory arms its alarm for imported activity_push rows.
    const dirAlarm = await intoDir.alarmAt();
    assert.notEqual(dirAlarm, null, "Directory must arm alarm for imported activity_push expiry");
    assert.ok(dirAlarm! <= activityExpires, `expected Directory alarm <= ${activityExpires}, got ${dirAlarm}`);

    // 4. Account clears stale presence and arms session-expiry alarm on both warmed and fresh destination DOs,
    //    and clears the alarm when imported without sessions.
    assert.deepEqual(await intoAlice.activePresence(), [], "Account must clear stale in-memory presence on moveImport");
    const intoBob = await into.object("ACCOUNTS", bobTokens.subject);
    assert.notEqual(await intoBob.alarmAt(), null, "fresh destination Account DO must arm session-expiry alarm after moveImport");
    const acctAlarm = await intoAlice.alarmAt();
    assert.notEqual(acctAlarm, null, "Account must arm session-expiry alarm after moveImport");
    await intoAlice.moveImport({});
    assert.equal(await intoAlice.alarmAt(), null, "Account must clear stale alarm when moveImport leaves no sessions");
  } finally {
    await from.close();
    await into.close();
  }
});

test("move/import rejects null, array, and non-object payloads with 400 without wiping Directory", async () => {
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const alice = h.as(aliceTokens);
    assert.equal((await alice("POST", "/v1/workspaces", { name: "Kept" })).status, 200);
    await h.setMoving(true);

    const headers = { authorization: `Bearer ${h.adminToken}`, "content-type": "application/json" };
    const before = await (await h.fetch("/v1/admin/move/export", { method: "POST", headers })).json() as {
      directory: { users: unknown[]; workspaces: unknown[] };
      accounts: Record<string, unknown>;
    };
    assert.equal(before.directory.users.length, 1);
    assert.equal(before.directory.workspaces.length, 1);

    const invalidPayloads: unknown[] = [
      { directory: { users: [] }, accounts: null },
      { directory: { users: [] }, accounts: [] },
      { directory: { users: [] }, accounts: { [aliceTokens.subject]: null } },
      { directory: { users: [] }, accounts: { [aliceTokens.subject]: [] } },
      { directory: { users: [] }, accounts: { "": {} } },
      { directory: null, accounts: {} },
      { directory: [], accounts: {} },
      { directory: { users: "not-an-array" }, accounts: {} },
      { directory: { users: [null] }, accounts: {} },
      { directory: { users: [[]] }, accounts: {} },
      null,
      [],
    ];
    for (const payload of invalidPayloads) {
      const response = await h.fetch("/v1/admin/move/import", {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });
      assert.equal(response.status, 400, JSON.stringify(payload));
      assert.deepEqual(await response.json(), { error: "invalid_request" });
    }

    const after = await (await h.fetch("/v1/admin/move/export", { method: "POST", headers })).json() as {
      directory: { users: unknown[]; workspaces: unknown[] };
      accounts: Record<string, unknown>;
    };
    assert.deepEqual(after.directory.users, before.directory.users, "Directory users must survive malformed move/import");
    assert.deepEqual(after.directory.workspaces, before.directory.workspaces, "Directory workspaces must survive malformed move/import");
    assert.deepEqual(after.accounts, before.accounts, "Account data must survive malformed move/import");
  } finally {
    await h.close();
  }
});

test("move/import rejects malformed account.sessions on a second account with 400 leaving Directory and first account untouched", async () => {
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const bobTokens = await h.login("bob");
    const alice = h.as(aliceTokens);
    assert.equal((await alice("POST", "/v1/workspaces", { name: "Kept" })).status, 200);
    await h.setMoving(true);

    const headers = { authorization: `Bearer ${h.adminToken}`, "content-type": "application/json" };
    const before = await (await h.fetch("/v1/admin/move/export", { method: "POST", headers })).json() as {
      directory: { users: unknown[]; workspaces: unknown[] };
      accounts: Record<string, Record<string, unknown>>;
    };
    assert.equal(before.directory.users.length, 2);
    assert.equal(before.directory.workspaces.length, 1);

    const validModifiedFirst = {
      ...before.accounts[aliceTokens.subject],
      beta: true,
    };
    const badSecondAccounts: unknown[] = [
      { account: { sub: bobTokens.subject, sessions: [null] } },
      { account: { sub: bobTokens.subject, sessions: [{}] } },
      { account: { sub: bobTokens.subject, sessions: [{ expires: 123 }] } },
      { account: { sub: bobTokens.subject, sessions: [{ idle: 456 }] } },
      { account: { sub: bobTokens.subject, sessions: [{ expires: "123", idle: 456 }] } },
      { account: { sub: bobTokens.subject, sessions: [{ expires: 123, idle: "456" }] } },
      { account: { sub: bobTokens.subject, sessions: [[]] } },
      { account: { sub: bobTokens.subject, sessions: null } },
      { account: { sub: bobTokens.subject, sessions: {} } },
      { account: null },
      { account: [] },
    ];
    for (const badSecond of badSecondAccounts) {
      const response = await h.fetch("/v1/admin/move/import", {
        method: "POST",
        headers,
        body: JSON.stringify({
          directory: { workspaces: [] },
          accounts: {
            [aliceTokens.subject]: validModifiedFirst,
            [bobTokens.subject]: badSecond,
          },
        }),
      });
      assert.equal(response.status, 400, JSON.stringify(badSecond));
      assert.deepEqual(await response.json(), { error: "invalid_request" });
    }

    const after = await (await h.fetch("/v1/admin/move/export", { method: "POST", headers })).json() as {
      directory: { users: unknown[]; workspaces: unknown[] };
      accounts: Record<string, Record<string, unknown>>;
    };
    assert.deepEqual(after.directory.users, before.directory.users, "Directory users must survive malformed second account");
    assert.deepEqual(after.directory.workspaces, before.directory.workspaces, "Directory workspaces must survive malformed second account");
    assert.deepEqual(after.accounts[aliceTokens.subject], before.accounts[aliceTokens.subject], "First account must stay untouched");
    assert.deepEqual(after.accounts[bobTokens.subject], before.accounts[bobTokens.subject], "Second account must stay untouched");
  } finally {
    await h.close();
  }
});

test("move/import rejects a real export whose present account omits sessions with 400 and no writes", async () => {
  const from = await harness();
  const into = await harness({ signingKey: from.signingKey });
  try {
    const aliceTokens = await from.login("alice");
    const alice = from.as(aliceTokens);
    assert.equal((await alice("POST", "/v1/workspaces", { name: "FromWs" })).status, 200);
    await from.setMoving(true);

    const fromHeaders = { authorization: `Bearer ${from.adminToken}`, "content-type": "application/json" };
    const exported = await (await from.fetch("/v1/admin/move/export", { method: "POST", headers: fromHeaders })).json() as {
      directory: Record<string, Record<string, unknown>[]>;
      accounts: Record<string, Record<string, unknown>>;
    };
    const rawAccount = exported.accounts[aliceTokens.subject]!.account as Record<string, unknown>;
    assert.ok(Array.isArray(rawAccount.sessions));
    const { sessions: _dropped, ...accountWithoutSessions } = rawAccount;
    const broken = {
      ...exported,
      accounts: {
        ...exported.accounts,
        [aliceTokens.subject]: {
          ...exported.accounts[aliceTokens.subject],
          account: accountWithoutSessions,
        },
      },
    };

    const destTokens = await into.login("bob");
    assert.equal((await into.as(destTokens)("POST", "/v1/workspaces", { name: "DestKept" })).status, 200);
    await into.setMoving(true);
    const intoHeaders = { authorization: `Bearer ${into.adminToken}`, "content-type": "application/json" };
    const before = await (await into.fetch("/v1/admin/move/export", { method: "POST", headers: intoHeaders })).json() as {
      directory: { users: unknown[]; workspaces: unknown[] };
      accounts: Record<string, unknown>;
    };

    const res = await into.fetch("/v1/admin/move/import", {
      method: "POST",
      headers: intoHeaders,
      body: JSON.stringify(broken),
    });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: "invalid_request" });

    const after = await (await into.fetch("/v1/admin/move/export", { method: "POST", headers: intoHeaders })).json() as {
      directory: { users: unknown[]; workspaces: unknown[] };
      accounts: Record<string, unknown>;
    };
    assert.deepEqual(after.directory.users, before.directory.users, "Directory users must survive account without sessions");
    assert.deepEqual(after.directory.workspaces, before.directory.workspaces, "Directory workspaces must survive account without sessions");
    assert.deepEqual(after.accounts, before.accounts, "Destination accounts must survive account without sessions");
  } finally {
    await from.close();
    await into.close();
  }
});

test("move/import rejects a real export whose present account.sub mismatches its key with 400 and no writes", async () => {
  const from = await harness();
  const into = await harness({ signingKey: from.signingKey });
  try {
    const aliceTokens = await from.login("alice");
    const alice = from.as(aliceTokens);
    assert.equal((await alice("POST", "/v1/workspaces", { name: "FromWs" })).status, 200);
    await from.setMoving(true);

    const fromHeaders = { authorization: `Bearer ${from.adminToken}`, "content-type": "application/json" };
    const exported = await (await from.fetch("/v1/admin/move/export", { method: "POST", headers: fromHeaders })).json() as {
      directory: Record<string, Record<string, unknown>[]>;
      accounts: Record<string, Record<string, unknown>>;
    };
    const rawAccount = exported.accounts[aliceTokens.subject]!.account as Record<string, unknown>;
    const broken = {
      ...exported,
      accounts: {
        ...exported.accounts,
        [aliceTokens.subject]: {
          ...exported.accounts[aliceTokens.subject],
          account: { ...rawAccount, sub: "different-sub" },
        },
      },
    };

    const destTokens = await into.login("bob");
    assert.equal((await into.as(destTokens)("POST", "/v1/workspaces", { name: "DestKept" })).status, 200);
    await into.setMoving(true);
    const intoHeaders = { authorization: `Bearer ${into.adminToken}`, "content-type": "application/json" };
    const before = await (await into.fetch("/v1/admin/move/export", { method: "POST", headers: intoHeaders })).json() as {
      directory: { users: unknown[]; workspaces: unknown[] };
      accounts: Record<string, unknown>;
    };

    const res = await into.fetch("/v1/admin/move/import", {
      method: "POST",
      headers: intoHeaders,
      body: JSON.stringify(broken),
    });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: "invalid_request" });

    const after = await (await into.fetch("/v1/admin/move/export", { method: "POST", headers: intoHeaders })).json() as {
      directory: { users: unknown[]; workspaces: unknown[] };
      accounts: Record<string, unknown>;
    };
    assert.deepEqual(after.directory.users, before.directory.users, "Directory users must survive mismatched account.sub");
    assert.deepEqual(after.directory.workspaces, before.directory.workspaces, "Directory workspaces must survive mismatched account.sub");
    assert.deepEqual(after.accounts, before.accounts, "Destination accounts must survive mismatched account.sub");

    // Still allow a real export with empty sessions: [] and with account omitted.
    const emptySessions = {
      ...exported,
      accounts: {
        ...exported.accounts,
        [aliceTokens.subject]: {
          ...exported.accounts[aliceTokens.subject],
          account: { ...rawAccount, sessions: [] },
        },
      },
    };
    assert.equal((await into.fetch("/v1/admin/move/import", { method: "POST", headers: intoHeaders, body: JSON.stringify(emptySessions) })).status, 200);

    const { account: _omitted, ...withoutAccount } = exported.accounts[aliceTokens.subject]!;
    const omittedAccount = {
      ...exported,
      accounts: {
        ...exported.accounts,
        [aliceTokens.subject]: withoutAccount,
      },
    };
    assert.equal((await into.fetch("/v1/admin/move/import", { method: "POST", headers: intoHeaders, body: JSON.stringify(omittedAccount) })).status, 200);
  } finally {
    await from.close();
    await into.close();
  }
});

test("move/export uses MOVE_TABLES allowlist and move/import fails closed on non-empty retired tables or non-null unknown columns", async () => {
  const from = await harness();
  const into = await harness({ moving: true });
  try {
    const aliceTokens = await from.login("alice");
    const alice = from.as(aliceTokens);
    const ws = ((await (await alice("POST", "/v1/workspaces", { name: "Legacy" })).json()) as { id: string }).id;
    const fromDir = await from.object("DIRECTORY", "primary");
    const intoDir = await into.object("DIRECTORY", "primary");

    // Source DB with a retired table containing digits: moveExport must omit it.
    await fromDir.sqlRows("CREATE TABLE workspace_l4es (workspace TEXT PRIMARY KEY, org_id INTEGER)");
    await fromDir.sqlRows("INSERT INTO workspace_l4es (workspace, org_id) VALUES (?, 7)", ws);
    await from.setMoving(true);
    const exported = (await (await from.fetch("/v1/admin/move/export", {
      method: "POST",
      headers: { authorization: `Bearer ${from.adminToken}` },
    })).json()) as { directory: Record<string, Record<string, unknown>[]>; accounts: Record<string, Record<string, unknown>> };
    assert.equal("workspace_l4es" in exported.directory, false, "moveExport must exclude retired tables");

    // Target DB with a pre-existing retired table: an empty retired table in the import payload must not clear it.
    await intoDir.sqlRows("CREATE TABLE workspace_l4es (workspace TEXT PRIMARY KEY, org_id INTEGER)");
    await intoDir.sqlRows("INSERT INTO workspace_l4es (workspace, org_id) VALUES ('keep', 99)");

    // 1. Empty retired tables (including digit names) and null unknown columns succeed and match move-cloud.ts counts.
    const emptyLegacy = {
      ...exported,
      directory: {
        ...exported.directory,
        workspace_l4es: [],
        feedback: [],
        billing_customers: [],
        workspaces: exported.directory.workspaces!.map((row) => ({ ...row, l4es_enabled: null })),
      },
    };
    const okRes = await into.fetch("/v1/admin/move/import", {
      method: "POST",
      headers: { authorization: `Bearer ${into.adminToken}`, "content-type": "application/json" },
      body: JSON.stringify(emptyLegacy),
    });
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as { tables: Record<string, number> };
    for (const [table, rows] of Object.entries(emptyLegacy.directory)) {
      assert.equal(okBody.tables[table], rows.length, `count mismatch for ${table}`);
    }
    assert.deepEqual(await intoDir.sqlRows("SELECT workspace, org_id FROM workspace_l4es"), [{ workspace: "keep", org_id: 99 }]);
    assert.deepEqual(await intoDir.sqlRows("SELECT name FROM workspaces WHERE id = ?", ws), [{ name: "Legacy" }]);

    // 2. Non-empty retired table fails closed without touching target data.
    const nonEmptyTable = {
      ...exported,
      directory: {
        ...exported.directory,
        feedback: [{ id: "fb1", body: "legacy report" }],
      },
    };
    const badTableRes = await into.fetch("/v1/admin/move/import", {
      method: "POST",
      headers: { authorization: `Bearer ${into.adminToken}`, "content-type": "application/json" },
      body: JSON.stringify(nonEmptyTable),
    });
    assert.equal(badTableRes.status >= 400, true, "non-empty retired table must be rejected");
    assert.deepEqual(await intoDir.sqlRows("SELECT name FROM workspaces WHERE id = ?", ws), [{ name: "Legacy" }]);

    // 3. Non-null unknown column fails closed without touching target data.
    const nonNullCol = {
      ...exported,
      directory: {
        ...exported.directory,
        workspaces: exported.directory.workspaces!.map((row) => ({ ...row, l4es_enabled: 1 })),
      },
    };
    const badColRes = await into.fetch("/v1/admin/move/import", {
      method: "POST",
      headers: { authorization: `Bearer ${into.adminToken}`, "content-type": "application/json" },
      body: JSON.stringify(nonNullCol),
    });
    assert.equal(badColRes.status >= 400, true, "non-null unknown column must be rejected");
    assert.deepEqual(await intoDir.sqlRows("SELECT name FROM workspaces WHERE id = ?", ws), [{ name: "Legacy" }]);
  } finally {
    await from.close();
    await into.close();
  }
});

test("move/export and move/import enforce MOVE_COLUMNS strictly, drop legacy historical fields, and reject empty row projections", async () => {
  const { MOVE_COLUMNS, MOVE_SKIPPED } = await import("../src/directory/types.ts");
  const from = await harness();
  const into = await harness({ moving: true });
  try {
    const aliceTokens = await from.login("alice");
    const alice = from.as(aliceTokens);
    const ws = ((await (await alice("POST", "/v1/workspaces", { name: "StrictCols" })).json()) as { id: string }).id;
    const fromDir = await from.object("DIRECTORY", "primary");
    const intoDir = await into.object("DIRECTORY", "primary");

    // 1. MOVE_COLUMNS must match every non-skipped table and column in a fresh schema (minus derived columns).
    const derived = new Map([["users", new Set(["email_lower"])], ["workspaces", new Set(["latest_seen"])]]);
    const freshTables = ((await fromDir.sqlRows("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite_%' ORDER BY name")) as { name: string }[])
      .map((r) => r.name)
      .filter((t) => !MOVE_SKIPPED.has(t));
    assert.deepEqual([...freshTables].sort(), Object.keys(MOVE_COLUMNS).sort(), "MOVE_COLUMNS tables must match fresh schema");
    for (const table of freshTables) {
      const skip = derived.get(table);
      const cols = ((await fromDir.sqlRows(`PRAGMA table_info("${table}")`)) as { name: string }[])
        .map((r) => r.name)
        .filter((c) => !skip?.has(c));
      assert.deepEqual([...cols].sort(), [...MOVE_COLUMNS[table]!].sort(), `MOVE_COLUMNS.${table} must match fresh schema`);
    }

    // 2. Source DB with legacy users.first_station_at exports cleanly without leaking it, in fixed MOVE_COLUMNS key order.
    await fromDir.sqlRows("ALTER TABLE users ADD COLUMN first_station_at INTEGER");
    await fromDir.sqlRows("UPDATE users SET first_station_at = 1700000000 WHERE sub = ?", aliceTokens.subject);
    await from.setMoving(true);
    const exported = (await (await from.fetch("/v1/admin/move/export", {
      method: "POST",
      headers: { authorization: `Bearer ${from.adminToken}` },
    })).json()) as { directory: Record<string, Record<string, unknown>[]>; accounts: Record<string, Record<string, unknown>> };
    assert.deepEqual(Object.keys(exported.directory), Object.keys(MOVE_COLUMNS), "moveExport must emit fixed MOVE_COLUMNS order");
    assert.equal("first_station_at" in exported.directory.users![0]!, false, "moveExport must not leak users.first_station_at");

    // 3. Target DB upgraded in-place with an extra legacy column still enforces MOVE_COLUMNS strictly.
    await intoDir.sqlRows("ALTER TABLE workspaces ADD COLUMN l4es_enabled INTEGER");
    const withDroppable = {
      ...exported,
      directory: {
        ...exported.directory,
        users: exported.directory.users!.map((u) => ({ ...u, first_station_at: 1700000000 })),
      },
    };
    const okRes = await into.fetch("/v1/admin/move/import", {
      method: "POST",
      headers: { authorization: `Bearer ${into.adminToken}`, "content-type": "application/json" },
      body: JSON.stringify(withDroppable),
    });
    assert.equal(okRes.status, 200);
    assert.deepEqual(await intoDir.sqlRows("SELECT name FROM workspaces WHERE id = ?", ws), [{ name: "StrictCols" }]);

    const badTargetCol = {
      ...exported,
      directory: {
        ...exported.directory,
        workspaces: exported.directory.workspaces!.map((w) => ({ ...w, l4es_enabled: 1 })),
      },
    };
    const badTargetRes = await into.fetch("/v1/admin/move/import", {
      method: "POST",
      headers: { authorization: `Bearer ${into.adminToken}`, "content-type": "application/json" },
      body: JSON.stringify(badTargetCol),
    });
    assert.equal(badTargetRes.status >= 400, true, "target legacy column must not weaken MOVE_COLUMNS allowlist");
    assert.deepEqual(await intoDir.sqlRows("SELECT l4es_enabled FROM workspaces WHERE id = ?", ws), [{ l4es_enabled: null }]);

    // 4. Empty row projection (users: [{}]) fails closed before any DELETE and preserves existing target users.
    const emptyRowRes = await into.fetch("/v1/admin/move/import", {
      method: "POST",
      headers: { authorization: `Bearer ${into.adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ directory: { users: [{}] }, accounts: {} }),
    });
    assert.equal(emptyRowRes.status >= 400, true, "users: [{}] must fail closed");
    assert.equal((await intoDir.sqlRows("SELECT sub FROM users")).length, 1, "existing target user must survive empty row rejection");

    // 5. Target DB with non-null legacy column data must refuse an import that omits that column without clearing target rows.
    await intoDir.sqlRows("UPDATE workspaces SET l4es_enabled = 1 WHERE id = ?", ws);
    const wipeLegacyRes = await into.fetch("/v1/admin/move/import", {
      method: "POST",
      headers: { authorization: `Bearer ${into.adminToken}`, "content-type": "application/json" },
      body: JSON.stringify(exported),
    });
    assert.equal(wipeLegacyRes.status >= 400, true, "target non-null legacy column must prevent clearing target table");
    assert.deepEqual(await intoDir.sqlRows("SELECT l4es_enabled FROM workspaces WHERE id = ?", ws), [{ l4es_enabled: 1 }]);
    await intoDir.sqlRows("UPDATE workspaces SET l4es_enabled = NULL WHERE id = ?", ws);

    // 6. Non-empty skipped tables (outbox, lock_aside) must fail closed before any DELETE.
    for (const skipped of ["outbox", "lock_aside"] as const) {
      const badSkipRes = await into.fetch("/v1/admin/move/import", {
        method: "POST",
        headers: { authorization: `Bearer ${into.adminToken}`, "content-type": "application/json" },
        body: JSON.stringify({ directory: { [skipped]: [{ id: 1 }] }, accounts: {} }),
      });
      assert.equal(badSkipRes.status >= 400, true, `non-empty ${skipped} must fail closed`);
      assert.equal((await intoDir.sqlRows("SELECT sub FROM users")).length, 1, `existing target user must survive non-empty ${skipped} rejection`);
    }
  } finally {
    await from.close();
    await into.close();
  }
});

test("move/import clears all tables before inserting so station_caps ordered before stations is not wiped by ON DELETE trigger", async () => {
  const h = await harness({ moving: true });
  try {
    const dir = await h.object("DIRECTORY", "primary");
    const stationId = "st-trigger-order";
    const capsJson = JSON.stringify({ max_sessions: 4 });
    await dir.sqlRows("INSERT INTO stations (id, last_seen, version) VALUES (?, 100, '1.0.0')", stationId);
    await dir.sqlRows("INSERT INTO station_caps (station, caps, updated_at) VALUES (?, ?, 100)", stationId, capsJson);

    // Intentionally place station_caps BEFORE stations in the import payload.
    const payload = {
      directory: {
        station_caps: [{ station: stationId, caps: capsJson, updated_at: 200 }],
        stations: [{ id: stationId, last_seen: 200, version: "2.0.0" }],
      },
      accounts: {},
    };
    const res = await h.fetch("/v1/admin/move/import", {
      method: "POST",
      headers: { authorization: `Bearer ${h.adminToken}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { tables: Record<string, number> };
    assert.equal(body.tables.station_caps, 1);
    assert.equal(body.tables.stations, 1);
    assert.deepEqual(await dir.sqlRows("SELECT station, caps, updated_at FROM station_caps"), [{ station: stationId, caps: capsJson, updated_at: 200 }]);
    assert.deepEqual(await dir.sqlRows("SELECT id, last_seen, version FROM stations"), [{ id: stationId, last_seen: 200, version: "2.0.0" }]);
  } finally {
    await h.close();
  }
});
