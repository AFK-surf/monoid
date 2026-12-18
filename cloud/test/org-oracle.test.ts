// The projection against an oracle (src/directory/orgs.ts `#project`, org-iam.ts `iamTargets`): through a seeded
// sequence of team, membership, suspension, offboarding, rule and expiry changes, each workspace's members by its
// rules (`source = 'iam'`) are after every step exactly what a plain reading of the rows says, the tree read by
// walking `parent_id` (never the paths the cloud keeps), so the paths kept on a move are held to it as well.
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import { iamOf, json, later, orgSetUp, orgWorkspace, rows, type Answer, type Harness } from "./org-fixture.ts";

/** A seeded generator (mulberry32): the same steps every run. */
function seeded(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { int: (n: number) => Math.floor(next() * n), pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]! };
}

// All three workspaces see the same membership and team tree between mutations.
async function orgSnapshot(h: Harness, org: string) {
  const parent = new Map((await rows(h, "SELECT id, parent_id FROM org_teams WHERE org = ?", org)).map((t) => [t.id as string, (t.parent_id as string | null) ?? null]));
  const active = new Set((await rows(h, "SELECT sub FROM org_members WHERE org = ? AND status = 'active'", org)).map((r) => r.sub as string));
  const teamsOf = new Map<string, string[]>();
  for (const r of await rows(h, "SELECT team_id, sub FROM org_team_members WHERE org = ?", org)) teamsOf.set(r.sub as string, [...(teamsOf.get(r.sub as string) ?? []), r.team_id as string]);
  const above = (team: string): string[] => {
    const out: string[] = [];
    for (let t: string | null = team; t !== null; t = parent.get(t) ?? null) out.push(t);
    return out;
  };
  return { active, teamsOf, above };
}

/** Who a workspace's rules let in at `now`, read plainly from the rows: `sub:role`, sorted. */
async function referenceIamMembers(h: Harness, ws: string, now: number, snapshot: Awaited<ReturnType<typeof orgSnapshot>>): Promise<string[]> {
  const rules = await rows(h, "SELECT principal_type, principal_id, CASE role_id WHEN 'ws_admin' THEN 'admin' ELSE 'member' END AS role, expires_at FROM org_role_bindings WHERE scope_type = 'workspace' AND scope_id = ?", ws);
  const { active, teamsOf, above } = snapshot;
  const roles = new Map<string, string>();
  for (const sub of active) {
    const mine = new Set((teamsOf.get(sub) ?? []).flatMap(above));
    for (const r of rules) {
      if (r.expires_at !== null && (r.expires_at as number) <= now) continue;
      const holds = r.principal_type === "user" ? r.principal_id === sub : mine.has(r.principal_id as string);
      if (!holds) continue;
      if (r.role === "admin" || !roles.has(sub)) roles.set(sub, r.role as string);
    }
  }
  return [...roles].map(([sub, role]) => `${sub}:${role}`).sort();
}

for (const seed of [7, 2026, 31337]) test(`members by rules equal the oracle after every step (seed ${seed})`, async () => {
  const h = await harness();
  try {
    const { org, sub, olga } = await orgSetUp(h);
    const r = seeded(seed);
    const people = [sub.adam, sub.aud, sub.mia, sub.max, sub.olga];
    const emails: Record<string, string> = { [sub.adam]: "adam@example.test", [sub.aud]: "aud@example.test", [sub.mia]: "mia@example.test", [sub.max]: "max@example.test" };
    const workspaces = [await orgWorkspace(olga, org, "W1"), await orgWorkspace(olga, org, "W2"), await orgWorkspace(olga, org, "W3")];
    let teams: string[] = [];
    let advanced = 0;
    const counts: Record<string, number> = {};
    for (let step = 0; step < 70; step++) {
      const now = await later(h, 0);
      const op = r.pick(["team", "team", "move", "delete", "join", "join", "leave", "suspend", "activate", "offboard", "rule", "rule", "unrule", "expire"] as const);
      let done: Answer | null = null;
      if (op === "team") {
        done = await olga("POST", `/v1/orgs/${org}/teams`, { name: `T${step}`, ...(teams.length && r.int(3) ? { parent_id: r.pick(teams) } : {}) });
      } else if (op === "move" && teams.length > 1) {
        done = await olga("PATCH", `/v1/orgs/${org}/teams/${r.pick(teams)}`, { parent_id: r.int(4) === 0 ? null : r.pick(teams) });
      } else if (op === "delete" && teams.length > 3) {
        done = await olga("DELETE", `/v1/orgs/${org}/teams/${r.pick(teams)}`);
      } else if ((op === "join" || op === "leave") && teams.length) {
        done = await olga(op === "join" ? "PUT" : "DELETE", `/v1/orgs/${org}/teams/${r.pick(teams)}/members/${r.pick(people)}`);
      } else if (op === "suspend" || op === "activate") {
        done = await olga("PATCH", `/v1/orgs/${org}/members/${r.pick(people.slice(0, 4))}`, { status: op === "suspend" ? "suspended" : "active" });
      } else if (op === "offboard") {
        const who = r.pick(people.slice(0, 4));
        done = await olga("POST", `/v1/orgs/${org}/members/${who}/offboard`, { mode: r.int(2) ? "remove" : "suspend" });
        // (back in the org, in no team, by no rule: as a new joiner)
        await olga("POST", `/v1/orgs/${org}/members`, { emails: [emails[who]] });
        await olga("PATCH", `/v1/orgs/${org}/members/${who}`, { status: "active" });
      } else if (op === "rule") {
        const byTeam = teams.length > 0 && r.int(2) === 0;
        const ends = r.int(3) === 0 && advanced < 200 ? now + 1 + r.int(30) : undefined;
        done = await olga("POST", `/v1/orgs/${org}/workspaces/${r.pick(workspaces)}/access`, {
          principal_type: byTeam ? "team" : "user", principal_id: byTeam ? r.pick(teams) : r.pick(people.slice(0, 4)),
          role: r.pick(["admin", "member"]), ...(ends ? { expires_at: ends } : {}),
        });
      } else if (op === "unrule") {
        const ws = r.pick(workspaces);
        const kept = (await json(olga("GET", `/v1/orgs/${org}/workspaces/${ws}/access`))).rules;
        if (kept.length) done = await olga("DELETE", `/v1/orgs/${org}/workspaces/${ws}/access/${r.pick(kept as { id: string }[]).id}`);
      } else if (op === "expire" && advanced < 200) {
        const by = 5 + r.int(20);
        advanced += by;
        await later(h, by);
        // (the alarm, as it goes off at the first end: what the rules say at once after)
        await (await h.object("DIRECTORY", "primary")).sweepAt(Date.now());
      }
      if (done) {
        // (only what the rules refuse fails: a cycle, a depth, a team with teams under it, a last owner, the owner putting
        // themselves into a workspace by a team for good: break-glass alone lets them in)
        const why = done.status === 403 ? ((await done.clone().json()) as { error: string }).error : null;
        assert.ok(done.status < 300 || [400, 409].includes(done.status) || (why === "break_glass_required" && (op === "join" || op === "move")), `${op} ${done.status} ${why}`);
        counts[`${op}:${done.status < 300 ? "ok" : done.status}`] = (counts[`${op}:${done.status < 300 ? "ok" : done.status}`] ?? 0) + 1;
      }
      teams = (await rows(h, "SELECT id FROM org_teams WHERE org = ? ORDER BY id", org)).map((t) => t.id as string);
      await h.settled();
      const at = await later(h, 0);
      const snapshot = await orgSnapshot(h, org);
      for (const ws of workspaces) assert.deepEqual(await iamOf(h, ws), await referenceIamMembers(h, ws, at, snapshot), `step ${step} (${op}) ${ws}`);
      // (the paths kept are the tree's: each its parent's and its own id)
      for (const t of await rows(h, "SELECT t.id, t.path, t.depth, p.path AS parent_path, p.depth AS parent_depth FROM org_teams t LEFT JOIN org_teams p ON p.org = t.org AND p.id = t.parent_id WHERE t.org = ?", org)) {
        assert.equal(t.path, `${(t.parent_path as string | null) ?? "/"}${t.id}/`);
        assert.equal(t.depth, t.parent_path === null ? 0 : (t.parent_depth as number) + 1);
      }
    }
    // (the sequence did reach each kind of change)
    for (const kind of ["team:ok", "move:ok", "join:ok", "rule:ok", "unrule:ok"]) assert.ok(counts[kind], `${kind} in ${JSON.stringify(counts)}`);
  } finally {
    await h.close();
  }
});
