// One Directory keeps every account and workspace, so a statement that walks a table holds everyone's calls for as long
// as that table is. Each test makes one call while the rows of others in the tables it touches go from 16 to 2048, on
// a Directory of its own that SQLite keeps no statistics of and on one it does (ANALYZE), as it may read them in another
// way: what the call leaves is the same, and SQLite reads no more rows for it (its own count: test/worker.ts `readsOf`).
// What a call has to go through one by one (the kicks due) costs as many rows for each, however many there are.
// And what it leaves is the same on one still without the indexes it is given once it started (src/directory/indexes.ts).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { after, before, describe } from "node:test";
import { LATE_INDEXES } from "../src/directory/indexes.ts";
import { harness } from "./harness.ts";
import { hubIdentityPayload, makeHubIdentityKey, signHubServiceJwt } from "./hub-identity-fixture.ts";

type Statement = [sql: string, ...bindings: (string | number | null)[]];
type Row = Record<string, string | number | null>;
type Case = {
  /** Rows of others': into which table and columns, and each row's values as SQL of its number `i`. */
  others: [into: string, values: string][];
  /** What the call is about, put there anew before each. */
  own?: Statement[];
  call: (n: number) => [name: string, ...args: unknown[]];
  /** What is there after it, by query. */
  left: (n: number) => [query: string, rows: Row[]][];
  /** What it answered. */
  answer?: (answer: any, n: number) => void;
};

const SIZES = [16, 2048];
const DAY = 86_400;
const HUB = "https://hub.example.test";

describe("a call reads no more as the rows of others grow", () => {
  const hubKey = makeHubIdentityKey();
  let h: Awaited<ReturnType<typeof harness>>;
  let now = 0;

  before(async () => {
    h = await harness({ hubIdentity: () => ({ status: 200, body: hubIdentityPayload([hubKey]) }) });
    now = h.now();
  });
  after(() => h.close());

  async function flat(title: string, { others, own = [], call, left, answer }: Case): Promise<void> {
    const grown: string[] = [];
    for (const store of ["no statistics", "ANALYZE", "no late index"]) {
      const directory = await h.object("DIRECTORY", `${title} (${store})`);
      await directory.sqlBatch([
        ...(store === "no late index" ? LATE_INDEXES.map(([name]): Statement => [`DROP INDEX ${name}`]) : []),
        ...["ann", "bob", "cat"].map((sub): Statement => ["INSERT INTO users (sub, email, email_lower, name, created_at) VALUES (?, ?, ?, ?, 1)", sub, `${sub}@example.test`, `${sub}@example.test`, sub]),
        ["INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w', 'W', 'ann', 1)"],
        ["INSERT INTO members (workspace, sub, role, added_at) VALUES ('w', 'ann', 'owner', 1)"],
      ]);
      const reads: Map<string, number>[] = [];
      let from = 0;
      for (const n of SIZES) {
        await directory.sqlBatch([
          // (what its people were last told of the workspace is made again by each call)
          ["DELETE FROM told"],
          ...others.map(([into, values]): Statement => [`WITH RECURSIVE other(i) AS (SELECT ${from} UNION ALL SELECT i + 1 FROM other WHERE i < ${n - 1}) INSERT INTO ${into} SELECT ${values} FROM other`]),
          ...own,
        ]);
        from = n;
        if (store === "ANALYZE") await directory.sqlRun("ANALYZE");
        const said = await directory.readsOf(...call(n));
        answer?.(said.answer, n);
        for (const [query, rows] of left(n)) assert.deepEqual(await directory.sqlRows(query), rows, `${store}, ${n} of others: ${query}`);
        const of = new Map<string, number>();
        for (const { sql, rows } of said.reads) of.set(sql, (of.get(sql) ?? 0) + rows);
        reads.push(of);
      }
      const total = reads.map((of) => [...of.values()].reduce((a, b) => a + b, 0));
      if (store === "no late index" || total.every((rows) => rows <= total[0]!)) continue;
      grown.push(`${store}: ${total.join(", ")} rows read with ${SIZES.join(", ")} of others`);
      for (const [sql, rows] of reads.at(-1)!) if (rows > (reads[0]!.get(sql) ?? 0)) grown.push(`  ${reads[0]!.get(sql) ?? 0} -> ${rows}: ${sql}`);
    }
    assert.ok(grown.length === 0, grown.join("\n"));
  }

  test("a member removed: the old revocations dropped", (t) => flat(t.name, {
    others: [["revocations (workspace, kind, id, at)", `'o' || i, 'sub', 'bob', ${now} - i`]],
    own: [
      ["INSERT INTO members (workspace, sub, role, added_at) VALUES ('w', 'bob', 'member', 2)"],
      ["DELETE FROM revocations WHERE workspace = 'w'"],
      ["INSERT INTO revocations (workspace, kind, id, at) VALUES ('w', 'sub', 'cat', ?), ('w', 'sid', 'over', ?), ('w', 'sid', 'kept', ?)", now - 40 * DAY, now - 31 * DAY - 1, now - 31 * DAY],
    ],
    call: () => ["removeMember", "ann", "w", "bob"],
    left: (n) => [
      ["SELECT kind, id, at FROM revocations WHERE workspace = 'w' ORDER BY kind, id", [{ kind: "sid", id: "kept", at: now - 31 * DAY }, { kind: "sub", id: "bob", at: now }]],
      ["SELECT COUNT(*) AS n FROM revocations WHERE workspace LIKE 'o%'", [{ n }]],
    ],
  }));

  test("a member removed: their unused rig enrollments dropped", (t) => flat(t.name, {
    others: [["enrollments (token_hash, workspace, name, created_by, expires_at, rig)", `'o' || i, 'o' || i, 'Rig', 'bob', ${now} + 600, 1`]],
    own: [
      ["INSERT INTO members (workspace, sub, role, added_at) VALUES ('w', 'bob', 'member', 2)"],
      ["DELETE FROM revocations"],
      ["DELETE FROM enrollments WHERE workspace = 'w'"],
      ["INSERT INTO enrollments (token_hash, workspace, name, created_by, expires_at, rig) VALUES ('bob-rig', 'w', 'Rig', 'bob', ?1, 1), ('bob-whole', 'w', 'Whole', 'bob', ?1, NULL), ('ann-rig', 'w', 'Rig', 'ann', ?1, 1)", now + 600],
    ],
    call: () => ["removeMember", "ann", "w", "bob"],
    left: (n) => [
      ["SELECT token_hash FROM enrollments WHERE workspace = 'w' ORDER BY token_hash", [{ token_hash: "ann-rig" }, { token_hash: "bob-whole" }]],
      ["SELECT COUNT(*) AS n FROM enrollments WHERE workspace != 'w'", [{ n }]],
    ],
  }));

  test("a member removed: their Live Activities in that workspace dropped", (t) => flat(t.name, {
    others: [["activity_push (sub, sid, workspace, expires, token, snapshot)", `'other' || i, 's', 'w', ${now * 1000 + 600_000}, 'other' || i, '{}'`]],
    own: [
      ["INSERT INTO members (workspace, sub, role, added_at) VALUES ('w', 'bob', 'member', 2)"],
      ["DELETE FROM revocations"],
      ["DELETE FROM activity_push WHERE sub = 'bob'"],
      ["INSERT INTO activity_push (sub, sid, workspace, expires, token, snapshot) VALUES ('bob', 'phone', 'w', ?1, 'phone', '{}'), ('bob', 'tablet', 'w', ?1, 'tablet', '{}'), ('bob', 'watch', 'elsewhere', ?1, 'watch', '{}')", now * 1000 + 600_000],
    ],
    call: () => ["removeMember", "ann", "w", "bob"],
    left: (n) => [
      ["SELECT sid FROM activity_push WHERE sub = 'bob'", [{ sid: "watch" }]],
      ["SELECT COUNT(*) AS n FROM activity_push WHERE sub != 'bob'", [{ n }]],
    ],
  }));

  test("a browser's push subscription that is gone: dropped for every account", (t) => flat(t.name, {
    others: [
      ["push (id, sub, sid, kind, endpoint, p256dh, auth, created)", "'web' || i, 'other' || i, 's', 'web', 'https://push.example.test/' || i, 'k', 'a', 1"],
      ["push (id, sub, sid, kind, token, created)", "'app' || i, 'other' || i, 's', 'fcm', 'token' || i, 1"],
    ],
    own: [["INSERT INTO push (id, sub, sid, kind, endpoint, p256dh, auth, created) VALUES ('p1', 'ann', 's', 'web', ?1, 'k', 'a', 1), ('p2', 'bob', 's', 'web', ?1, 'k', 'a', 1)", "https://push.example.test/gone"]],
    call: () => ["dropPush", [{ kind: "web", endpoint: "https://push.example.test/gone", p256dh: "k", auth: "a" }]],
    left: (n) => [
      ["SELECT COUNT(*) AS n FROM push WHERE sub IN ('ann', 'bob')", [{ n: 0 }]],
      ["SELECT COUNT(*) AS n FROM push", [{ n: 2 * n }]],
    ],
  }));

  test("an account deleted: its devices, lock requests, reports and admin keys", (t) => flat(t.name, {
    others: [
      ["devices (workspace, sub, device, first_seen, last_seen)", "'o' || i, 'other' || i, 'd', 1, 2"],
      ["lock_requests (workspace, base, sub, request, created_at)", `'o' || i, 'other' || i, 'other' || i, '{}', ${now}`],
      ["feedback (id, number, key, channel, sender, account, title, body, area, created_at, updated_at)", "'other' || i, 1000 + i, 'k' || i, 'stable', 'other' || i, 'other' || i, 'T', 'B', 'app', 1, 1"],
      ["feedback_replies (id, feedback, author, text, created_at)", "'other' || i, 'other' || i, 'team', 'T', 1"],
      ["admin_keys (id, name, prefix, key_hash, created_by, created_by_email, created_at, revoked_at)", "'other' || i, 'K', 'p', 'other' || i, 'other' || i, '', 1, CASE i % 2 WHEN 0 THEN 1 END"],
    ],
    own: [
      ["DELETE FROM admin_keys WHERE created_by = 'dan'"],
      ["INSERT INTO users (sub, email, email_lower, name, created_at) VALUES ('dan', 'dan@example.test', 'dan@example.test', 'Dan', 1)"],
      ["INSERT INTO devices (workspace, sub, device, first_seen, last_seen) VALUES ('w', 'dan', 'd1', 1, 2), ('elsewhere', 'dan', 'd2', 1, 2)"],
      ["INSERT INTO lock_requests (workspace, base, sub, request, created_at) VALUES ('w', 'dan', 'dan', '{}', ?)", now],
      ["INSERT INTO feedback (id, number, key, channel, sender, account, title, body, area, created_at, updated_at) VALUES ('dan-1', 1, 'k1', 'stable', 'dan', 'dan', 'T', 'B', 'app', 1, 1), ('dan-2', 2, 'k2', 'stable', 'dan', 'dan', 'T', 'B', 'app', 1, 1)"],
      ["INSERT INTO feedback_replies (id, feedback, author, text, created_at) VALUES ('dan-1', 'dan-1', 'team', 'T', 1)"],
      ["INSERT INTO admin_keys (id, name, prefix, key_hash, created_by, created_by_email, created_at, revoked_at) VALUES ('dan-1', 'K', 'p', 'dan-1', 'dan', '', 1, NULL), ('dan-2', 'K', 'p', 'dan-2', 'dan', '', 1, 5)"],
    ],
    call: () => ["deleteAccount", "dan"],
    left: (n) => [
      ...["users", "devices", "lock_requests"].map((table): [string, Row[]] => [`SELECT COUNT(*) AS n FROM ${table} WHERE sub = 'dan'`, [{ n: 0 }]]),
      ["SELECT id, revoked_at FROM admin_keys WHERE created_by = 'dan' ORDER BY id", [{ id: "dan-1", revoked_at: now }, { id: "dan-2", revoked_at: 5 }]],
      ...["devices", "lock_requests", "feedback", "feedback_replies"].map((table): [string, Row[]] => [`SELECT COUNT(*) AS n FROM ${table}`, [{ n }]]),
      ["SELECT COUNT(*) AS n FROM admin_keys WHERE created_by != 'dan' AND revoked_at IS NULL", [{ n: n / 2 }]],
    ],
  }));

  test("an operator noted: those not seen for a week dropped", (t) => flat(t.name, {
    others: [["operators (sub, email, seen_at)", `'other' || i, 'other' || i || '@example.test', ${now} - i`]],
    own: [["INSERT INTO operators (sub, email, seen_at) VALUES ('gone', 'gone@example.test', ?), ('kept', 'kept@example.test', ?) ON CONFLICT DO NOTHING", now - 7 * DAY - 1, now - 7 * DAY]],
    call: (n) => ["noteOperator", `ann${n}`, "ann@example.test"],
    left: (n) => [
      ["SELECT sub FROM operators WHERE sub IN ('gone', 'kept')", [{ sub: "kept" }]],
      ["SELECT COUNT(*) AS n FROM operators WHERE sub LIKE 'other%'", [{ n }]],
      [`SELECT seen_at FROM operators WHERE sub = 'ann${n}'`, [{ seen_at: now }]],
    ],
  }));

  test("the Directory started: an L4ES token from before they were sealed is sealed", (t) => flat(t.name, {
    others: [["workspace_l4es (workspace, l4es_url, l4es_org_id, l4es_org_name, token_prefix, token, updated_at, updated_by)", "'o' || i, 'https://l4es.example.test', 1, 'L', 'p', 'sealed1:other' || i, 1, 'ann'"]],
    own: [
      ["DELETE FROM workspace_l4es WHERE workspace = 'w'"],
      ["INSERT INTO workspace_l4es (workspace, l4es_url, l4es_org_id, l4es_org_name, token_prefix, token, updated_at, updated_by) VALUES ('w', 'https://l4es.example.test', 1, 'L', 'p', 'plain', 1, 'ann')"],
    ],
    call: () => ["startAgain"],
    left: (n) => [
      ["SELECT COUNT(*) AS n FROM workspace_l4es WHERE token LIKE 'sealed1:other%'", [{ n }]],
      ["SELECT COUNT(*) AS n FROM workspace_l4es WHERE workspace = 'w' AND token LIKE 'sealed1:%'", [{ n: 1 }]],
    ],
  }));

  test("retired L4ES tokens read: the oldest first", (t) => flat(t.name, {
    others: [["l4es_retired (token, url, at)", `'other' || i, 'https://l4es.example.test', ${now} - i`]],
    own: [
      ["DELETE FROM l4es_retired WHERE token = 'c'"],
      ["INSERT INTO l4es_retired (token, url, at) VALUES ('c', 'https://l4es.example.test', 3), ('b', 'https://l4es.example.test', 2), ('a', 'https://l4es.example.test', 2), ('d', 'https://l4es.example.test', 1)"],
    ],
    // (none unseals, so each that is read is dropped)
    call: () => ["l4esRetired", 3],
    left: (n) => [
      ["SELECT token FROM l4es_retired WHERE token NOT LIKE 'other%'", [{ token: "c" }]],
      ["SELECT COUNT(*) AS n FROM l4es_retired WHERE token LIKE 'other%'", [{ n }]],
    ],
  }));

  test("a workspace deleted: its enrollments and L4ES authorizations", (t) => flat(t.name, {
    others: [
      ["enrollments (token_hash, workspace, name, created_by, expires_at, rig)", `'x' || i, 'x' || i, 'S', 'ann', ${now} + 600, CASE i % 2 WHEN 0 THEN 1 END`],
      ["l4es_grants (state, workspace, sub, url, verifier, expires_at)", `'x' || i, 'x' || i, 'ann', 'https://l4es.example.test', 'v', ${now} + 600`],
    ],
    own: [
      ["INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('gone', 'Gone', 'ann', 1)"],
      ["INSERT INTO members (workspace, sub, role, added_at) VALUES ('gone', 'ann', 'owner', 1)"],
      ["INSERT INTO enrollments (token_hash, workspace, name, created_by, expires_at, rig) VALUES ('gone-1', 'gone', 'S', 'ann', ?1, NULL), ('gone-2', 'gone', 'S', 'cat', ?1, 1)", now + 600],
      ["INSERT INTO l4es_grants (state, workspace, sub, url, verifier, expires_at) VALUES ('gone', 'gone', 'ann', 'https://l4es.example.test', 'v', ?)", now + 600],
    ],
    call: () => ["deleteWorkspace", "ann", "gone"],
    left: (n) => [
      ...["enrollments", "l4es_grants", "members"].map((table): [string, Row[]] => [`SELECT COUNT(*) AS n FROM ${table} WHERE workspace = 'gone'`, [{ n: 0 }]]),
      ...["enrollments", "l4es_grants"].map((table): [string, Row[]] => [`SELECT COUNT(*) AS n FROM ${table} WHERE workspace LIKE 'x%'`, [{ n }]]),
    ],
  }));

  test("an account renamed: those it invited are told", (t) => flat(t.name, {
    others: [["invitations (id, workspace, token_hash, role, email, created_by, expires_at)", `'other' || i, 'o' || i, 'other' || i, 'member', 'cat@example.test', 'other' || i, ${now} + 600`]],
    own: [
      ["DELETE FROM invitations WHERE created_by = 'ann'"],
      ["INSERT INTO invitations (id, workspace, token_hash, role, email, created_by, expires_at) VALUES ('open', 'elsewhere', 'open', 'member', 'bob@example.test', 'ann', ?), ('over', 'elsewhere', 'over', 'member', 'cat@example.test', 'ann', ?)", now + 600, now - 1],
      // (told, it holds no socket: no longer live)
      ["INSERT INTO live (kind, key, gen) VALUES ('account', 'bob', 1), ('account', 'cat', 1) ON CONFLICT DO NOTHING"],
    ],
    call: (n) => ["upsertUser", { sub: "ann", email: "ann@example.test", name: `Ann ${n}`, picture: "" }],
    left: (n) => [
      ["SELECT key FROM live WHERE kind = 'account'", [{ key: "cat" }]],
      ["SELECT COUNT(*) AS n FROM invitations", [{ n: n + 2 }]],
    ],
  }));

  test("a referral claimed: by an account that enrolled no whole station", (t) => flat(t.name, {
    others: [["station_members (workspace, station, name, enrolled_at, enrolled_by)", "'o' || i, 'other' || i, 'S', 1, 'other' || i"]],
    own: [
      ["DELETE FROM referrals"],
      ["UPDATE users SET referral_code = 'ANNSCARD' WHERE sub = 'ann'"],
      ["INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig) VALUES ('w', 'rig', 'Rig', 1, 'cat', 1) ON CONFLICT DO NOTHING"],
    ],
    call: () => ["claimReferral", "cat", "ANNSCARD", false],
    answer: (said) => assert.deepEqual(said, { ok: true, inviter_name: "ann" }),
    left: (n) => [
      ["SELECT invitee_sub, inviter_sub, claimed_at, activated_at FROM referrals", [{ invitee_sub: "cat", inviter_sub: "ann", claimed_at: now, activated_at: null }]],
      ["SELECT COUNT(*) AS n FROM station_members WHERE rig IS NULL", [{ n }]],
    ],
  }));

  test("someone signed in by the provider: in each workspace open to it", (t) => flat(t.name, {
    others: [["workspaces (id, name, created_by, created_at)", "'closed' || i, 'W', 'other' || i, i"]],
    own: [
      ["DELETE FROM added"],
      ["INSERT INTO workspaces (id, name, created_by, created_at, sign_in_joins) VALUES ('open-b', 'B', 'ann', 2, 1), ('open-a', 'A', 'ann', 1, 1) ON CONFLICT DO NOTHING"],
    ],
    call: () => ["joinBySignIn", "eve@example.test"],
    left: () => [["SELECT workspace, email, role FROM added ORDER BY rowid", ["open-b", "open-a"].map((workspace) => ({ workspace, email: "eve@example.test", role: "member" }))]],
  }));

  test("the Hub's settings read and changed: the workspaces it is on for", (t) => flat(t.name, {
    others: [["workspaces (id, name, created_by, created_at)", "'off' || i, 'W', 'other' || i, i"], ["members (workspace, sub, role, added_at)", "'off' || i, 'cat', 'owner', 1"]],
    own: [
      ["INSERT INTO workspaces (id, name, created_by, created_at, hub_enabled) VALUES ('hub-1', 'H', 'bob', 1, 1), ('hub-2', 'H', 'bob', 1, 1) ON CONFLICT DO NOTHING"],
      ["INSERT INTO members (workspace, sub, role, added_at) VALUES ('hub-1', 'bob', 'owner', 1) ON CONFLICT DO NOTHING"],
      ["UPDATE hub_config SET mode = 'allowlist'"],
      ["INSERT INTO live (kind, key, gen) VALUES ('account', 'bob', 1), ('account', 'cat', 1) ON CONFLICT DO NOTHING"],
    ],
    call: () => ["adminSetHubConfig", "ops@example.test", { mode: "off" }],
    answer: (said) => assert.deepEqual([said.mode, said.enabled_workspaces], ["off", 2]),
    left: () => [["SELECT key FROM live WHERE kind = 'account'", [{ key: "cat" }]]],
  }));

  test("a serverless station woken: the Hub's old requests forgotten", (t) => flat(t.name, {
    others: [["hub_wake_jtis (jti, expires_at)", `'other' || i, ${now} + 60`]],
    own: [
      ["INSERT INTO hub_config (id, url, mode, signing_seed, key_id, updated_at) VALUES (1, ?1, 'allowlist', 's', 'k', 1) ON CONFLICT DO UPDATE SET url = ?1", `${HUB}/v1/hub/ws`],
      ["DELETE FROM hub_wake_jtis WHERE jti NOT LIKE 'other%'"],
      ["INSERT INTO hub_wake_jtis (jti, expires_at) VALUES ('over', ?), ('open', ?)", now, now + 1],
    ],
    call: (n) => {
      const body = "{}";
      const jwt = signHubServiceJwt(hubKey, { aud: h.origin, htm: "POST", htu: "/v1/hub/wake", body, now, jti: `wake-request-${n}-of-this-test` });
      return ["hubWakeTarget", jwt, createHash("sha256").update(body).digest("base64url"), "w", "station"];
    },
    answer: (said) => assert.deepEqual(said, { error: "station_not_member" }),
    left: (n) => [
      ["SELECT jti FROM hub_wake_jtis WHERE jti NOT LIKE 'other%' ORDER BY jti", [{ jti: "open" }, { jti: `wake-request-${n}-of-this-test` }]],
      ["SELECT COUNT(*) AS n FROM hub_wake_jtis WHERE jti LIKE 'other%'", [{ n }]],
    ],
  }));

  test("an L4ES authorization begun: those run out dropped", (t) => flat(t.name, {
    others: [["l4es_grants (state, workspace, sub, url, verifier, expires_at)", `'b' || i, 'b' || i, 'cat', 'https://l4es.example.test', 'v', ${now} + 600`]],
    own: [
      ["UPDATE workspaces SET l4es_enabled = 1 WHERE id = 'w'"],
      ["DELETE FROM l4es_grants WHERE workspace = 'w'"],
      ["INSERT INTO l4es_grants (state, workspace, sub, url, verifier, expires_at) VALUES ('over', 'w', 'ann', 'https://l4es.example.test', 'v', ?), ('open', 'w', 'ann', 'https://l4es.example.test', 'v', ?)", now, now + 1],
    ],
    call: () => ["l4esBeginGrant", "ann", "w", "https://l4es.example.test", "begun", "v"],
    left: (n) => [
      ["SELECT state FROM l4es_grants WHERE workspace = 'w' ORDER BY state", [{ state: "begun" }, { state: "open" }]],
      ["SELECT COUNT(*) AS n FROM l4es_grants WHERE workspace LIKE 'b%'", [{ n }]],
    ],
  }));

  test("an L4ES authorization come back: taken, those run out dropped", (t) => flat(t.name, {
    others: [["l4es_grants (state, workspace, sub, url, verifier, expires_at)", `'t' || i, 't' || i, 'cat', 'https://l4es.example.test', 'v', ${now} + 600`]],
    own: [
      ["UPDATE workspaces SET l4es_enabled = 1 WHERE id = 'w'"],
      ["DELETE FROM l4es_grants WHERE workspace = 'w'"],
      ["INSERT INTO l4es_grants (state, workspace, sub, url, verifier, expires_at) VALUES ('over', 'w', 'ann', 'https://l4es.example.test', 'v', ?), ('open', 'w', 'ann', 'https://l4es.example.test', 'v', ?), ('back', 'w', 'ann', 'https://l4es.example.test', 'mine', ?)", now, now + 1, now + 1],
    ],
    call: () => ["l4esTakeGrant", "ann", "w", "back"],
    answer: (said) => assert.deepEqual(said, { url: "https://l4es.example.test", verifier: "mine" }),
    left: (n) => [
      ["SELECT state FROM l4es_grants WHERE workspace = 'w'", [{ state: "open" }]],
      ["SELECT COUNT(*) AS n FROM l4es_grants WHERE workspace LIKE 't%'", [{ n }]],
    ],
  }));

  test("a Monoid Garden authorization begun: those run out dropped", (t) => flat(t.name, {
    others: [["garden_grants (workspace, sub, origin, device_code, user_code, expires_at)", `'o' || i, 'cat', 'https://garden.example.test', 'd', 'u', ${now} + 600`]],
    own: [
      ["DELETE FROM garden_grants WHERE workspace NOT LIKE 'o%'"],
      ["INSERT INTO garden_grants (workspace, sub, origin, device_code, user_code, expires_at) VALUES ('w', 'ann', 'https://garden.example.test', 'd', 'before', ?1), ('run-out', 'ann', 'https://garden.example.test', 'd', 'u', ?1), ('waits', 'ann', 'https://garden.example.test', 'd', 'u', ?2)", now - 3600, now - 3599],
    ],
    call: () => ["gardenBeginGrant", "ann", "w", { origin: "https://garden.example.test", device_code: "d", user_code: "begun", expires_at: now + 600, expected_grant: null, expected_token_id: null }],
    answer: (said) => assert.deepEqual(said, { saved: true }),
    left: (n) => [
      ["SELECT workspace, user_code FROM garden_grants WHERE workspace NOT LIKE 'o%' ORDER BY workspace", [{ workspace: "w", user_code: "begun" }, { workspace: "waits", user_code: "u" }]],
      ["SELECT COUNT(*) AS n FROM garden_grants WHERE workspace LIKE 'o%'", [{ n }]],
    ],
  }));

  test("the changelog's fixes marked: on the reports it names", (t) => flat(t.name, {
    others: [["feedback (id, number, key, channel, sender, title, body, area, created_at, updated_at)", "'fix' || i, 10000 + i, 'k' || i, 'stable', 'fix' || i, 'T', 'B', 'app', 1, 1"]],
    own: [
      ["DELETE FROM feedback WHERE number < 10"],
      [`INSERT INTO feedback (id, number, key, channel, sender, title, body, area, created_at, updated_at, status, fixed_in, fixed_parts, told_at) VALUES
        ('r1', 1, 'k', 'stable', 'r1', 'T', 'B', 'app', 1, 1, 'new', NULL, NULL, NULL), ('r2', 2, 'k', 'stable', 'r2', 'T', 'B', 'app', 1, 1, 'fixed', 10, '["web"]', 5),
        ('r3', 3, 'k', 'stable', 'r3', 'T', 'B', 'app', 1, 1, 'wontfix', NULL, NULL, NULL), ('r4', 4, 'k', 'stable', 'r4', 'T', 'B', 'app', 1, 1, 'fixed', 99999, '["web"]', NULL),
        ('r5', 5, 'k', 'stable', 'r5', 'T', 'B', 'app', 1, 1, 'fixed', 10, '["web"]', NULL), ('r6', 6, 'k', 'stable', 'r6', 'T', 'B', 'app', 1, 1, 'new', NULL, NULL, NULL)`],
    ],
    call: (n) => ["markFixed", [
      ...[1, 2, 3, 4, 5, 9].map((number) => ({ number, version: 1000 + n, parts: ["cloud"] })),
      { number: 1, version: 500, parts: ["station"] },
    ]],
    left: (n) => [
      ["SELECT number, status, fixed_in, fixed_parts, updated_at FROM feedback WHERE number < 10 ORDER BY number", [
        { number: 1, status: "fixed", fixed_in: 1000 + n, fixed_parts: '["cloud"]', updated_at: now },
        { number: 2, status: "fixed", fixed_in: 10, fixed_parts: '["web"]', updated_at: 1 },
        { number: 3, status: "wontfix", fixed_in: 1000 + n, fixed_parts: '["cloud"]', updated_at: now },
        { number: 4, status: "fixed", fixed_in: 99999, fixed_parts: '["web"]', updated_at: 1 },
        { number: 5, status: "fixed", fixed_in: 1000 + n, fixed_parts: '["cloud"]', updated_at: now },
        { number: 6, status: "new", fixed_in: null, fixed_parts: null, updated_at: 1 },
      ]],
      ["SELECT COUNT(*) AS n FROM feedback WHERE id LIKE 'fix%' AND status = 'new'", [{ n }]],
    ],
  }));

  test("the Hub told who is out: the kicks due sent, those run out given up", (t) => {
    const aud = `${HUB}/v1/hub/kick`;
    const kick = (sub: string, state: string, cutoff: number, next: number, updated: number): Statement =>
      ["INSERT INTO hub_kick_outbox (aud, sub, workspace, device, cutoff, state, tries, next_at, created_at, updated_at) VALUES (?, ?, 'w', '*', ?, ?, 0, ?, ?, ?)", aud, sub, cutoff, state, next, cutoff, updated];
    return flat(t.name, {
      others: [
        ["hub_kick_outbox (aud, sub, workspace, device, cutoff, state, tries, next_at, created_at, updated_at)", `'${aud}', 'later' || i, 'o', '*', ${now} - 60, 'pending', 1, ${now} + 300, ${now} - 60, ${now} - 60`],
        ["hub_kick_outbox (aud, sub, workspace, device, cutoff, state, tries, next_at, created_at, updated_at)", `'${aud}', 'refused' || i, 'o', '*', ${now} - 60, 'failed', 1, 0, ${now} - 60, ${now} - 60`],
      ],
      own: [
        ["DELETE FROM hub_config"],
        ["DELETE FROM hub_kick_outbox WHERE workspace = 'w'"],
        kick("due-2", "pending", now - 60, now - 5, now - 60),
        kick("due-0", "pending", now, 0, now),
        kick("due-1", "pending", now - 60, now, now - 60),
        kick("run-out", "pending", now - DAY - 1, now + 300, now - 60),
        kick("forgotten", "failed", now - 8 * DAY, 0, now - 7 * DAY - 1),
        kick("remembered", "failed", now - 7 * DAY, 0, now - 7 * DAY),
      ],
      call: () => ["alarm"],
      left: (n) => [
        ["SELECT sub, state, last_error FROM hub_kick_outbox WHERE workspace = 'w' ORDER BY id", [
          // (no key to sign with: each due is given up in its turn)
          ...["due-2", "due-0", "due-1"].map((sub) => ({ sub, state: "failed", last_error: "hub_key_missing" })),
          { sub: "run-out", state: "failed", last_error: "expired" },
          { sub: "remembered", state: "failed", last_error: null },
        ]],
        ["SELECT state, COUNT(*) AS n FROM hub_kick_outbox WHERE workspace = 'o' GROUP BY state ORDER BY state", [{ state: "failed", n }, { state: "pending", n }]],
      ],
    });
  });

  test("the kicks due, each at a time of its own: as many rows read for each, however many there are", async (t) => {
    for (const statistics of ["no statistics", "ANALYZE"]) {
      const each: number[] = [];
      for (const n of [64, 256]) {
        const directory = await h.object("DIRECTORY", `${t.name} (${statistics}, ${n})`);
        await directory.sqlBatch([[
          `WITH RECURSIVE kick(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM kick WHERE i < ${n})
           INSERT INTO hub_kick_outbox (aud, sub, workspace, device, cutoff, state, tries, next_at, created_at, updated_at)
           SELECT '${HUB}/v1/hub/kick', 'out' || i, 'o', '*', ${now} - 60, 'pending', 1, ${now} - i, ${now} - 60, ${now} - 60 FROM kick`,
        ]]);
        if (statistics === "ANALYZE") await directory.sqlRun("ANALYZE");
        const { reads } = await directory.readsOf("alarm") as { reads: { rows: number }[] };
        assert.deepEqual(await directory.sqlRows("SELECT state, last_error, COUNT(*) AS n FROM hub_kick_outbox GROUP BY state, last_error"), [{ state: "failed", last_error: "hub_key_missing", n }]);
        each.push(reads.reduce((sum, { rows }) => sum + rows, 0) / n);
      }
      assert.ok(each[1]! <= each[0]!, `${statistics}: ${each.map((rows) => rows.toFixed(1)).join(", ")} rows read for each kick, of 64 and of 256`);
    }
  });
});
