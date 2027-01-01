// One Directory keeps every account and workspace, so a statement that walks a table holds everyone's calls for as long
// as that table is. Each test makes one call while the rows of others in the tables it touches go from 16 to 2048, on
// a Directory of its own that SQLite keeps no statistics of and on one it does (ANALYZE), as it may read them in another
// way: what the call leaves is the same, and SQLite reads no more rows for it (its own count: test/worker.ts `readsOf`).
// What a call has to go through one by one (the kicks due) costs as many rows for each, however many there are.
// And what it leaves is the same on one still without the indexes it is given once it started (src/directory/indexes.ts).
import assert from "node:assert/strict";
import test, { after, before, describe } from "node:test";
import { LATE_INDEXES } from "../src/directory/indexes.ts";
import { harness } from "./harness.ts";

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

describe("a call reads no more as the rows of others grow", () => {
  let h: Awaited<ReturnType<typeof harness>>;
  let now = 0;

  before(async () => {
    h = await harness();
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

  test("an account deleted: its devices and lock requests", (t) => flat(t.name, {
    others: [
      ["devices (workspace, sub, device, first_seen, last_seen)", "'o' || i, 'other' || i, 'd', 1, 2"],
      ["lock_requests (workspace, base, sub, request, created_at)", `'o' || i, 'other' || i, 'other' || i, '{}', ${now}`],
    ],
    own: [
      ["INSERT INTO users (sub, email, email_lower, name, created_at) VALUES ('dan', 'dan@example.test', 'dan@example.test', 'Dan', 1)"],
      ["INSERT INTO devices (workspace, sub, device, first_seen, last_seen) VALUES ('w', 'dan', 'd1', 1, 2), ('elsewhere', 'dan', 'd2', 1, 2)"],
      ["INSERT INTO lock_requests (workspace, base, sub, request, created_at) VALUES ('w', 'dan', 'dan', '{}', ?)", now],
    ],
    call: () => ["deleteAccount", "dan"],
    left: (n) => [
      ...["users", "devices", "lock_requests"].map((table): [string, Row[]] => [`SELECT COUNT(*) AS n FROM ${table} WHERE sub = 'dan'`, [{ n: 0 }]]),
      ...["devices", "lock_requests"].map((table): [string, Row[]] => [`SELECT COUNT(*) AS n FROM ${table}`, [{ n }]]),
    ],
  }));

  test("a workspace deleted: its enrollments", (t) => flat(t.name, {
    others: [
      ["enrollments (token_hash, workspace, name, created_by, expires_at, rig)", `'x' || i, 'x' || i, 'S', 'ann', ${now} + 600, CASE i % 2 WHEN 0 THEN 1 END`],
    ],
    own: [
      ["INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('gone', 'Gone', 'ann', 1)"],
      ["INSERT INTO members (workspace, sub, role, added_at) VALUES ('gone', 'ann', 'owner', 1)"],
      ["INSERT INTO enrollments (token_hash, workspace, name, created_by, expires_at, rig) VALUES ('gone-1', 'gone', 'S', 'ann', ?1, NULL), ('gone-2', 'gone', 'S', 'cat', ?1, 1)", now + 600],
    ],
    call: () => ["deleteWorkspace", "ann", "gone"],
    left: (n) => [
      ...["enrollments", "members"].map((table): [string, Row[]] => [`SELECT COUNT(*) AS n FROM ${table} WHERE workspace = 'gone'`, [{ n: 0 }]]),
      ["SELECT COUNT(*) AS n FROM enrollments WHERE workspace LIKE 'x%'", [{ n }]],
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

  test("someone signed in by the provider: in each workspace open to it", (t) => flat(t.name, {
    others: [["workspaces (id, name, created_by, created_at)", "'closed' || i, 'W', 'other' || i, i"]],
    own: [
      ["DELETE FROM added"],
      ["INSERT INTO workspaces (id, name, created_by, created_at, sign_in_joins) VALUES ('open-b', 'B', 'ann', 2, 1), ('open-a', 'A', 'ann', 1, 1) ON CONFLICT DO NOTHING"],
    ],
    call: () => ["joinBySignIn", "eve@example.test"],
    left: () => [["SELECT workspace, email, role FROM added ORDER BY rowid", ["open-b", "open-a"].map((workspace) => ({ workspace, email: "eve@example.test", role: "member" }))]],
  }));
});
