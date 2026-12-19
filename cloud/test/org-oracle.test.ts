// The projection against an oracle (src/directory/orgs.ts `#project`, org-iam.ts `iamTargets`): through a seeded
// sequence of team, membership, suspension, offboarding, rule and expiry changes, each workspace's members by its
// rules (`source = 'iam'`) are after every step exactly what a plain reading of the rows says, the tree read by
// walking `parent_id` (never the paths the cloud keeps), so the paths kept on a move are held to it as well.
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import { json, later, orgSetUp, orgWorkspace, type Answer } from "./org-fixture.ts";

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

type OracleCheck = {
  now: number;
  teams: string[];
  orgTeams: { id: string; parent_id: string | null }[];
  active: string[];
  teamMembers: { team_id: string; sub: string }[];
  bindingsByWs: Record<string, { principal_type: string; principal_id: string; role: string; expires_at: number | null }[]>;
  iamByWs: Record<string, string[]>;
  paths: { id: string; path: string; depth: number; parent_path: string | null; parent_depth: number | null }[];
};

/** Who a workspace's rules let in at `now`, read plainly from the rows: `sub:role`, sorted. */
function referenceIamMembers(check: OracleCheck, ws: string): string[] {
  const parent = new Map(check.orgTeams.map((t) => [t.id, t.parent_id ?? null]));
  const active = new Set(check.active);
  const teamsOf = new Map<string, string[]>();
  for (const r of check.teamMembers) teamsOf.set(r.sub, [...(teamsOf.get(r.sub) ?? []), r.team_id]);
  const above = (team: string): string[] => {
    const out: string[] = [];
    for (let t: string | null = team; t !== null; t = parent.get(t) ?? null) out.push(t);
    return out;
  };
  const rules = check.bindingsByWs[ws] ?? [];
  const roles = new Map<string, string>();
  for (const sub of active) {
    const mine = new Set((teamsOf.get(sub) ?? []).flatMap(above));
    for (const r of rules) {
      if (r.expires_at !== null && r.expires_at <= check.now) continue;
      const holds = r.principal_type === "user" ? r.principal_id === sub : mine.has(r.principal_id);
      if (!holds) continue;
      if (r.role === "admin" || !roles.has(sub)) roles.set(sub, r.role);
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
    const dir = await h.object("DIRECTORY", "primary");
    let teams: string[] = [];
    let advanced = 0;
    let now = h.now();
    const counts: Record<string, number> = {};
    for (let step = 0; step < 70; step++) {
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
        await dir.sweepAt(Date.now());
      }
      if (done) {
        // (only what the rules refuse fails: a cycle, a depth, a team with teams under it, a last owner; the owner, managing
        // every workspace, puts themselves in by a team as anyone)
        const why = done.status === 403 ? ((await done.clone().json()) as { error: string }).error : null;
        assert.ok(done.status < 300 || [400, 409].includes(done.status), `${op} ${done.status} ${why}`);
        counts[`${op}:${done.status < 300 ? "ok" : done.status}`] = (counts[`${op}:${done.status < 300 ? "ok" : done.status}`] ?? 0) + 1;
      }
      const check = JSON.parse(JSON.stringify(await dir.orgOracleCheck(org, workspaces))) as OracleCheck;
      now = check.now;
      teams = check.teams;
      for (const ws of workspaces) assert.deepEqual(check.iamByWs[ws], referenceIamMembers(check, ws), `step ${step} (${op}) ${ws}`);
      // (the paths kept are the tree's: each its parent's and its own id)
      for (const t of check.paths) {
        assert.equal(t.path, `${t.parent_path ?? "/"}${t.id}/`);
        assert.equal(t.depth, t.parent_path === null ? 0 : (t.parent_depth as number) + 1);
      }
    }
    // (the sequence did reach each kind of change)
    for (const kind of ["team:ok", "move:ok", "join:ok", "rule:ok", "unrule:ok"]) assert.ok(counts[kind], `${kind} in ${JSON.stringify(counts)}`);
  } finally {
    await h.close();
  }
});
