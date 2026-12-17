// What an org's readers list (src/directory/orgs.ts `orgWorkspaces`, `orgStations`, the overview's
// `multi_workspace_warnings`) read in a number of reads however many workspaces and stations the org has, and say
// exactly what a read of each one alone said: held here to those reads, made again in the test (`reference`).
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import { enroll, json, orgSetUp, orgWorkspace, rows, stationKey, type Call, type Harness } from "./org-fixture.ts";

/** The views as each workspace and station was read alone before (one read per count, two per warning). */
function reference(h: Harness) {
  const one = async (query: string, ...args: unknown[]) => (await rows(h, query, ...args))[0];
  const warning = async (station: string, org: string) => {
    if ((await one("SELECT isolated FROM org_stations WHERE station = ?", station))?.isolated === 1) return null;
    const served = await rows(h, `SELECT m.workspace, w.name, w.org, m.rig, m.access FROM station_members m JOIN workspaces w ON w.id = m.workspace
      WHERE m.station = ? ORDER BY (m.rig IS NOT NULL), m.enrolled_at, m.rowid`, station);
    if (served.length < 2) return null;
    return {
      shared_count: served.length,
      workspaces: served.map((r) => ({ ...(r.org === org ? { id: r.workspace } : {}), name: r.name, access: r.access === "oneway" ? "oneway" : r.rig === 1 ? "rig" : "full" })),
      isolated: false,
    };
  };
  const caps = (raw: unknown) => {
    const value = typeof raw === "string" ? JSON.parse(raw) : [];
    return ["tasks", "devices", "forward"].filter((cap) => value.includes(cap));
  };
  const station = async (id: string) => {
    const s = (await one("SELECT s.id, o.org, o.name AS org_name, o.enrolled_at AS org_enrolled_at, o.enrolled_by AS org_enrolled_by, s.last_seen, s.version, o.isolated FROM org_stations o JOIN stations s ON s.id = o.station WHERE o.station = ?", id))!;
    const bindings = await rows(h, `SELECT m.workspace, w.name, m.name AS station_name, m.rig, m.access, m.caps FROM station_members m JOIN workspaces w ON w.id = m.workspace
      WHERE m.station = ? AND w.org IS (SELECT org FROM org_stations WHERE station = ?) ORDER BY (m.rig IS NOT NULL), m.enrolled_at, m.rowid`, id, id);
    const warned = await warning(id, s.org as string);
    return {
      id,
      org_capable: (await one("SELECT caps FROM station_caps WHERE station = ?", id))?.caps === "org-oneway",
      name: (s.org_name as string | null) ?? (bindings[0]?.station_name as string | undefined) ?? "",
      org_enrolled_at: s.org_enrolled_at ?? null, org_enrolled_by: s.org_enrolled_by ?? null,
      last_seen: s.last_seen ?? null, version: s.version ?? null, isolated: s.isolated === 1,
      bindings: bindings.map((b) => ({
        workspace: b.workspace, workspace_name: b.name,
        ...(b.access === "oneway" ? { access: "oneway", caps: caps(b.caps) } : { access: "full" }),
      })),
      ...(warned ? { multi_workspace_warning: warned } : {}),
    };
  };
  const workspace = async (ws: string) => {
    const w = (await one("SELECT id, name, created_at, max_members, max_stations, hub_enabled FROM workspaces WHERE id = ?", ws))!;
    const count = async (sql: string) => (await one(sql, ws))!.n;
    return {
      id: ws, name: w.name, created_at: w.created_at,
      members: await count("SELECT COUNT(*) AS n FROM members WHERE workspace = ?"),
      stations: await count("SELECT COUNT(*) AS n FROM station_members WHERE workspace = ? AND rig IS NULL"),
      rigs: await count("SELECT COUNT(*) AS n FROM station_members WHERE workspace = ? AND rig = 1 AND access IS NOT 'oneway'"),
      max_members: w.max_members ?? null, max_stations: w.max_stations ?? null,
      hub_enabled: w.hub_enabled === 1,
      owners: await rows(h, "SELECT m.sub, COALESCE(u.email, '') AS email, COALESCE(u.name, '') AS name FROM members m LEFT JOIN users u ON u.sub = m.sub WHERE m.workspace = ? AND m.role = 'owner' ORDER BY m.added_at", ws),
    };
  };
  return {
    stations: async (org: string) => {
      const out = [];
      for (const r of await rows(h, "SELECT station AS id FROM org_stations WHERE org = ? ORDER BY enrolled_at, id", org)) out.push(await station(r.id as string));
      return out;
    },
    workspaces: async (org: string) => {
      const out = [];
      for (const r of await rows(h, "SELECT id FROM workspaces WHERE org = ? ORDER BY created_at, id", org)) out.push(await workspace(r.id as string));
      return out;
    },
    warnings: async (org: string) => {
      let n = 0;
      for (const r of await rows(h, "SELECT station AS id FROM org_stations WHERE org = ?", org)) if (await warning(r.id as string, org)) n++;
      return n;
    },
  };
}

/** An org station enrolled into `workspace` (whole), with `caps` said at its enrollment. */
async function orgStation(h: Harness, olga: Call, org: string, name: string, workspace: string | null, caps?: string) {
  const key = await stationKey();
  const { token } = await json(olga("POST", `/v1/orgs/${org}/stations/enrollments`, { name, ...(workspace ? { workspace } : {}) }));
  const enrolled = await enroll(h, key, token, caps ? { caps } : {});
  assert.equal(enrolled.status, 200, JSON.stringify(enrolled.body));
  return key.id;
}

test("an org's workspaces and stations are read in a fixed number of reads, each as it was read alone", async () => {
  const h = await harness();
  try {
    const { operator, org, sub, olga, adam, mia, gus } = await orgSetUp(h);
    const directory = await h.object("DIRECTORY", "primary");
    const ref = reference(h);
    const same = async () => {
      const listed = await json(olga("GET", `/v1/orgs/${org}/stations`));
      assert.equal(JSON.stringify(listed.stations), JSON.stringify(await ref.stations(org)));
      const workspaces = (await json(olga("GET", `/v1/orgs/${org}/workspaces`))).workspaces;
      assert.equal(JSON.stringify(workspaces), JSON.stringify(await ref.workspaces(org)));
      const warned = await ref.warnings(org);
      assert.equal((await json(olga("GET", `/v1/orgs/${org}`))).multi_workspace_warnings, warned || undefined);
      assert.equal((await json(operator("GET", `/v1/admin/orgs/${org}`))).multi_workspace_warnings, warned || undefined);
      return { listed, workspaces, warned };
    };
    const reads = async () => [
      await directory.queriesOf("orgStations", sub.olga, org),
      await directory.queriesOf("orgWorkspaces", sub.olga, org),
      await directory.queriesOf("adminListOrgs"),
    ];

    assert.equal((await olga("PATCH", `/v1/orgs/${org}`, { allow_byod_station: true })).status, 200);
    const other = (await json(operator("POST", "/v1/admin/orgs", { name: "Other", owner_email: "gus@example.test", max_seats: 5, max_workspaces: 5, max_stations: 5, max_rigs: 5 }))).id as string;
    const theirs = await orgWorkspace(gus, other, "Theirs");
    const a = await orgWorkspace(olga, org, "A");
    await same();
    const few = await reads();

    const b = await orgWorkspace(adam, org, "B", { max_members: 5 });
    const c = await orgWorkspace(olga, org, "C");
    // A: two owners added in the same second (their order the members' own), mia a member with a rig of her own.
    assert.equal((await olga("POST", `/v1/workspaces/${a}/members`, { emails: ["adam@example.test"], role: "owner" })).status, 200);
    assert.equal((await olga("POST", `/v1/workspaces/${a}/members`, { emails: ["mia@example.test"] })).status, 200);
    assert.equal((await adam("POST", `/v1/workspaces/${b}/members`, { emails: ["mia@example.test"] })).status, 200);
    const rigToken = (await json(mia("POST", `/v1/workspaces/${a}/rigs/enrollments`, { name: "mia-laptop" }))).token as string;
    assert.equal((await enroll(h, await stationKey(), rigToken, { rig: true })).status, 200);
    // A station of A's own (not yet the org's), listed as one it may claim.
    const own = (await json(olga("POST", `/v1/workspaces/${a}/enrollments`, { name: "olga-desk" }))).token as string;
    assert.equal((await enroll(h, await stationKey(), own)).status, 200);

    // rack-1: whole in A, one way in B, warned; it can serve one way. rack-2: in A and C, isolated: not warned.
    // rack-3: in B alone. rack-4: in none yet.
    const rack1 = await orgStation(h, olga, org, "rack-1", a, "org-oneway");
    assert.equal((await olga("PUT", `/v1/orgs/${org}/stations/${rack1}/bindings`, { bindings: [{ workspace: a, access: "full" }, { workspace: b, access: "oneway", caps: ["forward", "tasks"] }] })).status, 200);
    const rack2 = await orgStation(h, olga, org, "rack-2", c);
    assert.equal((await olga("PUT", `/v1/orgs/${org}/stations/${rack2}/bindings`, { bindings: [{ workspace: c, access: "full" }, { workspace: a, access: "full" }] })).status, 200);
    assert.equal((await olga("PATCH", `/v1/orgs/${org}/stations/${rack2}`, { isolated: true })).status, 200);
    const rack3 = await orgStation(h, olga, org, "rack-3", b);
    await orgStation(h, olga, org, "rack-4", null);
    // rack-3 also in another org's workspace (rows from before the org's boundary): warned, that workspace named
    // without its id, and none of its bindings.
    await directory.sqlRun("INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by) VALUES (?, ?, 'rack-3', 1, ?)", theirs, rack3, sub.gus);
    await h.settled();

    const { listed, workspaces, warned } = await same();
    // (enrolled in the same second: in the order of their ids)
    const byName = [...listed.stations].sort((x: any, y: any) => x.name.localeCompare(y.name));
    assert.deepEqual(byName.map((s: any) => [s.name, s.bindings.length, s.isolated, s.org_capable, s.multi_workspace_warning?.shared_count ?? 0]), [
      ["rack-1", 2, false, true, 2], ["rack-2", 2, true, false, 0], ["rack-3", 1, false, false, 2], ["rack-4", 0, false, false, 0],
    ]);
    assert.deepEqual(byName[2].multi_workspace_warning.workspaces, [{ name: "Theirs", access: "full" }, { id: b, name: "B", access: "full" }]);
    assert.deepEqual(listed.unclaimed.map((s: any) => s.name), ["olga-desk"]);
    assert.equal(warned, 2);
    assert.deepEqual(workspaces.map((w: any) => [w.name, w.members, w.stations, w.rigs, w.max_members, w.owners.length]), [
      ["A", 3, 3, 1, null, 2], ["B", 2, 1, 0, 5, 1], ["C", 1, 1, 0, null, 1],
    ]);

    // However many workspaces and stations: the same reads.
    assert.deepEqual(await reads(), few);
  } finally {
    await h.close();
  }
});
