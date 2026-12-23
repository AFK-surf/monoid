// Split from admin-scale.test.ts: workspace latest_seen invariants, activity-ordered paging, and clock-driven next_expiry.
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import { activeAsCore, drift, FILTERS, plain, seeded, SPEC, type J } from "./_admin-scale-helpers.ts";

test("a workspace's last seen follows its machines as they are seen, go, move or change kind, as code from before writes them, and through a move: never other than they say", async () => {
  const { h } = await seeded({ ...SPEC, users: 40, workspaces: 30, codes: 0, pending: 0, feedback: 0 });
  try {
    const directory = await h.object("DIRECTORY", "primary");
    const now = h.now();
    const known = async (label: string) => {
      assert.deepEqual(await drift(directory), [], label);
      plain(await directory.adminOverview());
      assert.deepEqual(plain(await directory.sqlRows("SELECT id FROM workspaces WHERE latest_seen IS NULL")), [], `${label}: all known once read`);
      assert.deepEqual(await drift(directory), [], `${label}: once read`);
      const whole = { workspaces: plain(await directory.adminWorkspaces()) };
      for (const filter of ["all", "stale", "bare"]) await activeAsCore(h, directory, filter, 7, label, whole);
    };
    await known("seeded");
    const [machine] = plain(await directory.sqlRows(`SELECT sm.workspace, sm.station FROM station_members sm JOIN stations s ON s.id = sm.station
      WHERE (sm.rig IS NULL OR sm.rig = 1) AND s.last_seen > 0 ORDER BY sm.workspace LIMIT 1`)) as { workspace: string; station: string }[];
    const latest = async (ws: string) => {
      const [row] = plain(await directory.sqlRows("SELECT latest_seen FROM workspaces WHERE id = ?", ws)) as { latest_seen: number | null }[];
      return row === undefined ? "gone" : row.latest_seen;
    };
    // Seen (as a station's socket says it is: stations.ts, sockets.ts): its workspaces raised in place, nothing to work out.
    await directory.sqlRun("UPDATE stations SET last_seen = ?, version = COALESCE(?, version) WHERE id = ?", now, "0.1.9911", machine!.station);
    assert.equal(await latest(machine!.workspace), now);
    await known("seen");
    // Seen earlier than before (a clock put back, a row of code from before): not known until worked out again.
    await directory.sqlRun("UPDATE stations SET last_seen = ? WHERE id = ?", now - 10 * 86_400, machine!.station);
    assert.equal(await latest(machine!.workspace), null);
    await known("seen earlier");
    await directory.sqlRun("UPDATE stations SET last_seen = NULL WHERE id = ?", machine!.station);
    await known("never seen");
    await directory.sqlRun("UPDATE stations SET last_seen = ? WHERE id = ?", now - 60, machine!.station);
    await known("seen again");
    // Its kind changed, back and forth; moved to another workspace; let go of; enrolled again; the machine gone.
    await directory.sqlRun("UPDATE station_members SET rig = CASE WHEN rig IS NULL THEN 1 ELSE NULL END WHERE workspace = ? AND station = ?", machine!.workspace, machine!.station);
    await known("its kind changed");
    const [other] = plain(await directory.sqlRows("SELECT id FROM workspaces WHERE id <> ? AND id NOT IN (SELECT workspace FROM station_members WHERE station = ?) ORDER BY id LIMIT 1", machine!.workspace, machine!.station)) as { id: string }[];
    await directory.sqlRun("UPDATE station_members SET workspace = ? WHERE workspace = ? AND station = ?", other!.id, machine!.workspace, machine!.station);
    await known("moved");
    await directory.sqlRun("DELETE FROM station_members WHERE workspace = ? AND station = ?", other!.id, machine!.station);
    await known("let go of");
    await directory.sqlRun("INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig) VALUES (?, ?, 'back', ?, 'x', NULL)", machine!.workspace, machine!.station, now);
    await known("enrolled again");
    await directory.sqlRun("DELETE FROM stations WHERE id = ?", machine!.station);
    assert.equal(await latest(machine!.workspace), null);
    await known("gone");
    // A new machine seen as it is first enrolled (stations.ts: the station's row, then its membership).
    await directory.sqlRun("INSERT INTO stations (id, last_seen, version) VALUES ('newcomer', ?, '2.1.9') ON CONFLICT (id) DO UPDATE SET last_seen = excluded.last_seen, version = excluded.version", now - 5);
    await directory.sqlRun("INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig) VALUES (?, 'newcomer', 'n', ?, 'x', 1)", other!.id, now - 5);
    await known("a newcomer");
    // Moved to another cloud: what it says has no such column (as one from before); taken in from one that said it
    // (code from before this, writing what it kept as it was), what it said is not believed.
    const snapshot = plain(await directory.moveExport());
    assert.ok(snapshot.workspaces.length > 0 && snapshot.workspaces.every((w: J) => !("latest_seen" in w)));
    await directory.moveImport({ ...snapshot, workspaces: snapshot.workspaces.map((w: J) => ({ ...w, latest_seen: 1 })) });
    await known("moved in from code from before");
    await directory.moveImport(snapshot);
    await known("moved in");
  } finally {
    await h.close();
  }
});

test("workspaces by when last seen page by their index from any cursor, on the same second and made the same second too, every filter", async () => {
  const { h } = await seeded({ ...SPEC, users: 30, workspaces: 12, codes: 0, pending: 0, feedback: 0 });
  try {
    const directory = await h.object("DIRECTORY", "primary");
    const now = h.now();
    // Workspaces made the same second whose machines were seen the same second: of the week, of before it, never.
    for (const [i, seen] of [now - 30, now - 30, now - 30, now - 9 * 86_400, now - 9 * 86_400, null, null, now - 7 * 86_400].entries()) {
      const id = `WSSAME${i}`;
      await directory.sqlRun("INSERT INTO workspaces (id, name, created_by, created_at) VALUES (?, ?, 'x', ?)", id, `same ${i}`, now - 3600);
      await directory.sqlRun("INSERT INTO stations (id, last_seen, version) VALUES (?, ?, '0.1.9911')", `same-st${i}`, seen);
      await directory.sqlRun("INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig) VALUES (?, ?, 's', ?, 'x', ?)", id, `same-st${i}`, now - 3600, i % 2 ? 1 : null);
    }
    for (const id of ["WSSAMEBARE1", "WSSAMEBARE2"]) await directory.sqlRun("INSERT INTO workspaces (id, name, created_by, created_at) VALUES (?, 'bare', 'x', ?)", id, now - 3600);
    const whole = { workspaces: plain(await directory.adminWorkspaces()) };
    for (const filter of FILTERS.workspaces!) for (const limit of [1, 2, 5]) await activeAsCore(h, directory, filter, limit, "same second", whole);
  } finally {
    await h.close();
  }
});

test("the first page, the users' and the workspaces' pages say when what they count by the clock next changes: nothing before, something then", async () => {
  const { h } = await seeded({ ...SPEC, users: 80, workspaces: 40, codes: 60, pending: 5, feedback: 5 });
  try {
    const directory = await h.object("DIRECTORY", "primary");
    let now = h.now();
    const later = async (seconds: number) => {
      const told = (await (await h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds }) })).json()) as J;
      now = told.now;
    };
    const ask = { limit: 10, cursor: null, q: "", filter: null, sort: null };
    const reads: [string, () => Promise<{ counts: J; next: number | null }>][] = [
      ["overview", async () => {
        const { now: _, weeks, next_expiry, ...counts } = plain(await directory.adminOverview());
        return { counts: { ...counts, weeks: weeks.map((w: J) => w.count) }, next: next_expiry };
      }],
      ["users", async () => {
        const p = plain(await directory.adminUsersPage(ask));
        return { counts: p.counts, next: p.next_expiry };
      }],
      ["workspaces", async () => {
        const p = plain(await directory.adminWorkspacesPage(ask));
        return { counts: p.counts, next: p.next_expiry };
      }],
    ];
    for (const [name, read] of reads) {
      // (three turns of each, one after another)
      for (let turn = 0; turn < 3; turn++) {
        const first = await read();
        assert.ok(first.next !== null && first.next > now, `${name} ${turn}: ${first.next} after ${now}`);
        await later(first.next! - 1 - now);
        assert.deepEqual((await read()).counts, first.counts, `${name} ${turn}: nothing changed a second before`);
        await later(1);
        assert.notDeepEqual((await read()).counts, first.counts, `${name} ${turn}: changed as it said`);
      }
    }
  } finally {
    await h.close();
  }
});

test("an account made into the week before as the first page's weeks turn is when it says it next changes, and its weeks move then", async () => {
  const h = await harness();
  try {
    const directory = await h.object("DIRECTORY", "primary");
    const T = h.now();
    // (nobody else, nothing else turning: never seen, made two weeks less 30 s ago)
    await directory.sqlRun("INSERT INTO users (sub, email, name, picture, created_at, last_seen) VALUES ('weeks', 'weeks@example.test', 'W', '', ?, NULL)", T - 14 * 86_400 + 30);
    const first = plain(await directory.adminOverview());
    assert.equal(first.next_expiry, T + 30);
    const counts = (o: J) => o.weeks.map((w: J) => w.count);
    assert.deepEqual(counts(first).slice(9, 11), [0, 1]);
    await h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds: 29 }) });
    assert.deepEqual(counts(plain(await directory.adminOverview())), counts(first), "a second before: the same weeks");
    await h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds: 1 }) });
    const then = plain(await directory.adminOverview());
    assert.deepEqual(counts(then).slice(9, 11), [1, 0], "then: into the week before");
    assert.equal(then.next_expiry, T + 30 + 7 * 86_400);
  } finally {
    await h.close();
  }
});
