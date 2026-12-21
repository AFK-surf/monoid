// The console a page at a time (src/directory/admin-pages.ts): the first page's counts, each list's pages and one
// user's or workspace's own read are what the console's views make of the whole lists (web/src/admin/views/admin.ts),
// as the console puts them together (web/src/admin/pages.ts); and the reads go by their indexes.
import assert from "node:assert/strict";
import test, { after, before, describe } from "node:test";
import { harness } from "./harness.ts";
import { FILTERS, list, overview, overviewOf, pagedView, pages, pagesValue, plain, QUERIES, seeded, SORTS, SPEC, user, userLists, workspace, workspaceLists, type J } from "./_admin-scale-helpers.ts";

// The pages' tests only read (the Directory's own calls, past the API's minute; the clock held at NOW_MS): they share
// one cloud seeded once, its whole lists read before them, rather than each starting and seeding its own, and run
// together (none writes, so none can see another's).
describe("each list's pages, of one cloud seeded once", { concurrency: true }, () => {
  let shared: { h: Awaited<ReturnType<typeof harness>>; now: number; directory: J; whole: Record<string, J> };
  before(async () => {
    const { h } = await seeded({ ...SPEC, users: 100, workspaces: 60, codes: 60, pending: 12 });
    const directory = await h.object("DIRECTORY", "primary");
    const whole: Record<string, J> = {
      users: { users: plain(await directory.adminUsers()), pending: plain(await directory.adminPending()) },
      workspaces: { workspaces: plain(await directory.adminWorkspaces()) },
      "invite-codes": { codes: plain(await directory.inviteCodes()) },
    };
    shared = { h, now: h.now(), directory, whole };
  });
  after(() => shared?.h.close());
  for (const which of ["users", "workspaces", "invite-codes"]) for (const [searching, half] of [[false, 0], [false, 1], [true, 0], [true, 1]] as const) test(`${which}' pages${searching ? " searched" : ""} (${half + 1} of 2) are the console's list of the whole: the same rows in the same order, counted the same, none twice or missed`, async () => {
    const { h, now, directory, whole } = shared;
    assert.equal(h.now(), now);
    for (const name of [which]) {
      const key = name === "invite-codes" ? "codes" : name;
      const byId = new Map((whole[name][key] as J[]).map((v) => [v.sub ?? v.id ?? v.code, v]));
      // Every filter by every sort; each search in every filter, and by every sort in all.
      const asks = [
        ...FILTERS[name]!.flatMap((filter) => SORTS[name]!.map((sort) => ({ q: "", filter, sort }))),
        ...QUERIES.filter((q) => q !== "").flatMap((q) => [...FILTERS[name]!.map((filter) => ({ q, filter, sort: undefined })), ...SORTS[name]!.slice(1).map((sort) => ({ q, filter: "all", sort }))]),
      ];
      for (const { q, filter, sort } of asks.filter((a, i) => (a.q !== "") === searching && i % 2 === half)) {
        {
          {
            const label = `${name} q=${q} filter=${filter} sort=${sort}`;
            const expected = list(name, whole[name], q, filter === "all" ? null : filter, sort ?? null, 1_000_000, now);
            for (const limit of q === "" && filter === "all" ? [37, 50] : [50]) {
              const read = await pages(directory, name, { q, filter, sort }, limit);
              // The console's view of them (store.ts): the console's list of the rows read, as the cloud counted the whole.
              const made = pagedView(list(name, pagesValue(name, read), "", null, expected.sort, 1_000_000, now), read.at(-1)!);
              assert.deepEqual(made.rows, expected.rows, `${label} limit=${limit}`);
              assert.deepEqual({ ...made, rows: [] }, { ...expected, rows: [], more: false }, `${label} limit=${limit}`);
              // Its first page, as the console shows it first, is the console's first rows.
              const first = pagedView(list(name, pagesValue(name, read.slice(0, 1)), "", null, expected.sort, 1_000_000, now), read[0]!);
              assert.deepEqual(first, list(name, whole[name], q, filter === "all" ? null : filter, sort ?? null, limit, now), `${label} first ${limit}`);
              // The rows a page holds are the list's whole records, read alone.
              for (const p of read) for (const v of p[key] as J[]) assert.deepEqual(v, byId.get(v.sub ?? v.id ?? v.code), label);
            }
          }
        }
      }
    }
  });
});

test("what the first page and a list's first page read of SQLite stays the same as the lists grow threefold", async () => {
  const h = await harness();
  try {
    const directory = await h.object("DIRECTORY", "primary");
    const reads = async () => {
      const ask = { limit: 50, cursor: null, q: "", filter: null, sort: null };
      return {
        overview: await directory.rowsOf("adminOverview"),
        users: await directory.rowsOf("adminUsersPage", ask),
        workspaces: await directory.rowsOf("adminWorkspacesPage", ask),
        "workspaces by created": await directory.rowsOf("adminWorkspacesPage", { ...ask, sort: "created" }),
        "invite-codes": await directory.rowsOf("adminInviteCodesPage", ask, false),
        "users, 2nd page": await directory.rowsOf("adminUsersPage", { ...ask, cursor: plain(await directory.adminUsersPage(ask)).next_cursor }),
      };
    };
    const spec = { users: 300, workspaces: 150, codes: 150, pending: 20, feedback: 40 };
    assert.equal(await directory.seedScale({ ...spec, seed: 21 }), null);
    const once = plain(await reads());
    assert.equal(await directory.seedScale({ ...spec, seed: 22, tag: "b" }), null);
    assert.equal(await directory.seedScale({ ...spec, seed: 23, tag: "c" }), null);
    const thrice = plain(await reads());
    // (what a page's 50 rows hold differs with which they are; nothing grows with the whole)
    for (const [call, n] of Object.entries(thrice) as [string, number][]) {
      assert.ok(n <= once[call] * 1.5 + 30 && n < 600, `${call}: ${once[call]} rows at 1x, ${n} at 3x`);
    }
    assert.ok(thrice.overview <= 20, `overview: ${thrice.overview} rows`);
    console.log(`ROWS ${JSON.stringify({ once, thrice })}`);
  } finally {
    await h.close();
  }
});

// The overview's and the items' tests only read, through the API (83 of the account's 120 requests a minute, the
// clock held), and the plans' only ask SQLite how it would read (no statistics kept: the same plans whatever the
// rows): they share one cloud seeded once.
describe("the first page and the items, of one cloud seeded once", () => {
  let shared: Awaited<ReturnType<typeof seeded>>;
  before(async () => {
    shared = await seeded();
  });
  after(() => shared?.h.close());

  test("the first page's counts are the console's overview of the four whole lists", async () => {
    const { h, get } = shared;
    const now = h.now();
    const [users, workspaces, codes, feedback] = await Promise.all(["users", "workspaces", "invite-codes", "feedback"].map((l) => get(`/v1/admin/${l}`)));
    const counts = await get("/v1/admin/overview");
    assert.equal(counts.now, now);
    for (const offset of [0, 480, -300]) assert.deepEqual(overviewOf(counts, offset), overview(users, workspaces, codes, feedback, now, offset), `offset ${offset}`);
    // (each of its counts something: the seed reaches every line)
    assert.ok(counts.users.stuck > 0 && counts.workspaces.bare > 0 && counts.stations.outdated > 0 && counts.stations.stale7d > 0);
    assert.ok(counts.invite_codes.expiring3d > 0 && counts.feedback.fresh > 0 && counts.feedback.replied > 0);
    assert.ok(counts.classic.users > 0);
    for (const [id, n] of Object.entries(counts.classic.switches) as [string, number][]) {
      assert.ok(n > 0, `classic switch ${id} seeded`);
    }
  });

  test("one user's or workspace's own read is what the console makes of the whole lists; one not there is 404", async () => {
    const { h, get, admin } = shared;
    const now = h.now();
    const [users, workspaces, codes] = await Promise.all(["users", "workspaces", "invite-codes"].map((l) => get(`/v1/admin/${l}`)));
    const ids = [...(users.users as J[]).filter((_, i) => i % 7 === 0).map((u) => u.sub as string), ...(users.pending as J[]).slice(0, 5).map((p) => `email:${p.email}`)];
    for (const id of ids) {
      const item = await get(`/v1/admin/users/${encodeURIComponent(id)}`);
      const lists = userLists(item)!;
      assert.deepEqual(user(id, lists.users, lists.workspaces, lists["invite-codes"], now), user(id, users, workspaces, codes, now), id);
    }
    for (const w of (workspaces.workspaces as J[]).filter((_, i) => i % 5 === 0)) {
      const item = await get(`/v1/admin/workspaces/${w.id}`);
      const lists = workspaceLists(item)!;
      assert.deepEqual(workspace(w.id, lists.workspaces, lists.users, now), workspace(w.id, workspaces, users, now), w.id);
    }
    for (const [path, code] of [["/v1/admin/users/nobody", "user_not_found"], [`/v1/admin/users/${encodeURIComponent("email:nobody@example.test")}`, "user_not_found"], ["/v1/admin/workspaces/NOPE", "workspace_not_found"]]) {
      const answer = await admin("GET", path!);
      assert.equal(answer.status, 404, path);
      assert.deepEqual(await answer.json(), { error: code }, path);
    }
    assert.equal((await admin("GET", "/v1/admin/users/%E0%A4%A")).status, 400);
  });

  test("the pages and items read by their indexes: a page's rows read whole by their ids, never a table whole", async () => {
    const { h } = shared;
    const directory = await h.object("DIRECTORY", "primary");
    const ids = JSON.stringify(["a", "b"]);
    // Each of a page's reads (admin.ts adminUsers, adminWorkspaces, db.ts stationViews and rigViews of its ids) and the
    // whole-list orders, as they are written there; `sorted`: one that never sorts in a temporary b-tree.
    const plans: [string, unknown[], RegExp, boolean?][] = [
      ["SELECT sub, email, name, COALESCE(own_picture, picture) AS picture, created_at, last_seen, admitted, beta, blocked, classic FROM users ORDER BY created_at DESC", [], /SCAN users USING INDEX users_by_created/, true],
      ["SELECT sub, email, name, COALESCE(own_picture, picture) AS picture, created_at, last_seen, admitted, beta, blocked, classic FROM users WHERE sub IN (SELECT value FROM json_each(?)) ORDER BY created_at DESC", [ids], /SEARCH users USING INDEX sqlite_autoindex_users_1 \(sub=\?\)/],
      ["SELECT m.sub, w.id, w.name, m.role FROM members m JOIN workspaces w ON w.id = m.workspace WHERE m.sub IN (SELECT value FROM json_each(?)) ORDER BY w.created_at", [ids], /SEARCH m USING (COVERING )?INDEX (members_by_user|sqlite_autoindex_members_1) \((sub|workspace)=\?/],
      ["SELECT m.workspace, m.sub, COALESCE(u.email, '') AS email, m.role, m.added_at, u.last_seen FROM members m LEFT JOIN users u ON u.sub = m.sub WHERE m.workspace IN (SELECT value FROM json_each(?)) ORDER BY m.added_at", [ids], /SEARCH m USING INDEX sqlite_autoindex_members_1 \(workspace=\?\)/],
      ["SELECT i.workspace, i.id FROM invitations i LEFT JOIN users u ON u.sub = i.created_by WHERE i.expires_at > ? AND i.workspace IN (SELECT value FROM json_each(?)) ORDER BY i.expires_at", [0, ids], /SEARCH i USING INDEX invitations_by_workspace \(workspace=\? AND expires_at>\?\)/],
      ["SELECT workspace, email, role, added_by, added_at FROM added WHERE workspace IN (SELECT value FROM json_each(?)) ORDER BY added_at", [ids], /SEARCH added USING INDEX sqlite_autoindex_added_1 \(workspace=\?\)/],
      ["SELECT w.id, w.name FROM workspaces w LEFT JOIN users u ON u.sub = w.created_by WHERE w.id IN (SELECT value FROM json_each(?)) ORDER BY w.created_at DESC", [ids], /SEARCH w USING INDEX sqlite_autoindex_workspaces_1 \(id=\?\)/],
      ["SELECT w.id, w.name FROM workspaces w LEFT JOIN users u ON u.sub = w.created_by ORDER BY w.created_at DESC", [], /SCAN w USING INDEX workspaces_by_created/, true],
      ["SELECT c.code, u.sub FROM invite_codes c LEFT JOIN users u ON u.sub = c.used_by LEFT JOIN workspaces w ON w.id = c.workspace WHERE c.used_by = ? ORDER BY c.created_at DESC, c.code", ["x"], /SEARCH c USING INDEX invite_codes_by_user \(used_by=\?\)/],
      ["SELECT c.code, u.sub FROM invite_codes c LEFT JOIN users u ON u.sub = c.used_by LEFT JOIN workspaces w ON w.id = c.workspace ORDER BY c.created_at DESC, c.code", [], /SCAN c USING INDEX invite_codes_by_created/, true],
      ["SELECT sub, last_seen FROM users WHERE sub IN (SELECT value FROM json_each(?))", [ids], /SEARCH users USING INDEX sqlite_autoindex_users_1 \(sub=\?\)/],
      ["SELECT email, beta, may_create, added_at FROM pending WHERE email = ?", ["x"], /SEARCH pending USING INDEX sqlite_autoindex_pending_1 \(email=\?\)/],
    ];
    // A page along its sort's index: never sorted in a temporary b-tree, no table scanned whole.
    for (const [name, plan] of Object.entries(plain(await directory.seekPlans()) as Record<string, string[]>)) {
      assert.ok(!plan.some((line) => /TEMP B-TREE/.test(line)), `${name}\n${plan.join("\n")}`);
      assert.ok(plan.some((line) => /^(SEARCH|SCAN) (u|pe|w|c) USING (COVERING )?INDEX (users_by_seen|users_by_created|users_unseen_by_created|pending_by_added|workspaces_by_created|workspaces_by_active|workspaces_unseen_by_created|invite_codes_by_created)/.test(line)), `${name}\n${plan.join("\n")}`);
      // (from a cursor, each range sought in the index: none of it read past)
      if (name.includes(", on")) assert.ok(plan.every((line) => !/^SCAN /.test(line) || /^SCAN json_each/.test(line)) && plan.some((line) => /^SEARCH (u|pe|w|c) USING/.test(line)), `${name}\n${plan.join("\n")}`);
      console.log(`EQP ${name}: ${plan.join(" | ")}`);
      // (the bounds sought to: both of a dormant's range, nothing of a new's read past a week ago)
      if (name.startsWith("users dormant")) assert.ok(plan.some((line) => /users_by_seen \((last_seen>\? AND last_seen<\?|last_seen=\?)/.test(line)), `${name}\n${plan.join("\n")}`);
      if (name === "users new by made") assert.ok(plan.some((line) => /users_by_created \(created_at>\?\)/.test(line)), `${name}\n${plan.join("\n")}`);
      // (a stale one's bound sought to: none seen within the week read past)
      if (name.startsWith("workspaces stale")) assert.ok(plan.some((line) => /workspaces_by_active \((latest_seen>\? AND latest_seen<\?|latest_seen=\?)/.test(line)), `${name}\n${plan.join("\n")}`);
    }
    // The stations of a page's workspaces, read as db.ts stationViews reads them: by each workspace, sorted by nothing whole.
    const stations = plain(await directory.stationViewsPlan(["a", "b"])) as string[];
    assert.ok(stations.some((line) => /SEARCH m USING INDEX sqlite_autoindex_station_members_1 \(workspace=\?\)/.test(line)), stations.join("\n"));
    assert.ok(stations.some((line) => /SEARCH o USING (COVERING )?INDEX station_members_whole_by_station \(station=\?\)/.test(line)), stations.join("\n"));
    // The versions machines run: each sought once along stations_by_version, then a station of it in a workspace by
    // its own index; nothing scanned whole or sorted.
    for (const [name, plan] of Object.entries(plain(await directory.versionPlans()) as Record<string, string[]>)) {
      assert.ok(!plan.some((line) => /TEMP B-TREE|SCAN station_members|SCAN m\b|SCAN stations|SCAN s\b/.test(line)), `${name}\n${plan.join("\n")}`);
      assert.ok(plan.some((line) => /SEARCH (stations|s) USING (COVERING )?INDEX stations_by_version \(version[>=]\?\)/.test(line)), `${name}\n${plan.join("\n")}`);
      console.log(`EQP ${name}: ${plan.join(" | ")}`);
    }
    for (const [query, args, want, sorted] of plans) {
      const plan = (await directory.queryPlan(query, ...args)) as string[];
      assert.ok(plan.some((line) => want.test(line)), `${query}\n${plan.join("\n")}`);
      if (sorted) assert.ok(!plan.some((line) => /TEMP B-TREE/.test(line)), `${query}\n${plan.join("\n")}`);
    }
  });
});
