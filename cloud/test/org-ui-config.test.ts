// What an org's console turns off of its workspaces' app (`ui_config.features`, directory/types.ts `resolveUiConfig`):
// each reader told what it comes to for them alone, never whom it names; what the org's guardrails let a workspace do,
// whose rules let each member in, and which stations are the org's own, said to its people and to nobody else's.
import assert from "node:assert/strict";
import test from "node:test";
import { CLIENT_FEATURE_KEYS } from "../src/types.ts";
import { namesTeams, parseUiPolicy, policyWithoutTeam, policyWithoutUser, resolveUiConfig, roleReader, validateOrgUiPatch, validateUiConfigPatch } from "../src/directory/types.ts";
import { enroll, json, orgSetUp, orgWorkspace, refused, rows, stationKey, team, type Harness } from "./org-fixture.ts";
import { harness } from "./harness.ts";

const upgrade = (protocols: string) => ({ upgrade: "websocket", "sec-websocket-protocol": protocols });

/** A device's events socket; `take` returns what arrived since the last take (the console's own events left out). */
async function listen(h: Harness, token: string) {
  const response = await h.fetch("/v1/events", { headers: upgrade(`stillfail-events, stillfail-token.${token}`) });
  assert.equal(response.status, 101);
  const ws = response.webSocket!;
  ws.accept();
  const got: any[] = [];
  ws.addEventListener("message", (event) => {
    if (event.data === "pong") return;
    const e = JSON.parse(event.data as string);
    if (e.type !== "admin") got.push(e);
  });
  return {
    async take(): Promise<any[]> {
      await h.heard(ws);
      return got.splice(0);
    },
  };
}

test("ui policy: rules are kept normalized, refused whole when wrong, and resolved for each reader", () => {
  assert.equal(CLIENT_FEATURE_KEYS.length, 20);
  const { next, teams, users } = validateOrgUiPatch({ chats_mine_only: true, features: {
    board: "all", usage: { teams: ["t2", "t1", "t2"], users: ["u1"], managers: false }, progress: { teams: [], users: [], managers: true },
    files: { teams: [], users: [] }, vault: "managers", backup: "off", memory: null,
  } }, null);
  assert.deepEqual(next, { chats_mine_only: true, features: { usage: { teams: ["t1", "t2"], users: ["u1"] }, progress: "managers", files: "off", vault: "managers", backup: "off" } });
  assert.deepEqual([teams, users], [["t1", "t2"], ["u1"]]);
  // A patch is merged: one key back to everyone, the others kept; the operator's switch kept too.
  assert.deepEqual(validateOrgUiPatch({ features: { usage: "all", files: null } }, next).next, { chats_mine_only: true, features: { progress: "managers", vault: "managers", backup: "off" } });
  assert.deepEqual(validateOrgUiPatch({ chats_mine_only: false, features: { progress: "all", vault: "all", backup: "all" } }, { features: { progress: "managers", vault: "managers", backup: "off" } }).next, null);
  assert.equal(validateOrgUiPatch(null, next).next, null);
  for (const bad of [[], "off", 1, {}, { other: true }, { chats_mine_only: "yes" }, { features: {} }, { features: [] }, { features: { nope: "off" } },
    { features: { usage: "sometimes" } }, { features: { usage: { teams: "t1" } } }, { features: { usage: { teams: [1] } } }, { features: { usage: { roles: [] } } },
    { features: { usage: { managers: "yes" } } }, { features: { usage: { teams: Array.from({ length: 201 }, (_, i) => `t${i}`) } } },
    { features: { usage: { users: Array.from({ length: 501 }, (_, i) => `u${i}`) } } }]) {
    assert.throws(() => validateOrgUiPatch(bad, null), (e: any) => e.status === 400 && e.code === "invalid_request", JSON.stringify(bad).slice(0, 80));
  }
  assert.equal(validateOrgUiPatch({ features: { usage: { teams: Array.from({ length: 200 }, (_, i) => `t${i}`) } } }, null).teams.length, 200);
  // Only what a change brings into an audience is asked about: what was named before, or under another key, is not.
  const kept = { chats_mine_only: true as const, features: { usage: { teams: ["t1"], users: ["gone"] }, mcp: { users: ["left"] } } };
  assert.deepEqual(validateOrgUiPatch({ features: { board: "off" } }, kept), { next: { ...kept, features: { ...kept.features, board: "off" } }, teams: [], users: [] });
  assert.deepEqual(validateOrgUiPatch({ chats_mine_only: false }, kept).users, []);
  const more = validateOrgUiPatch({ features: { usage: { teams: ["t1", "t3"], users: ["gone", "new"] }, jobs: { users: ["gone"] } } }, kept);
  assert.deepEqual([more.teams, more.users], [["t3"], ["new", "gone"]]);

  // The operator's switch changes the switch alone.
  assert.deepEqual(validateUiConfigPatch({ chats_mine_only: false }, { chats_mine_only: true, features: { backup: "off" } }), { features: { backup: "off" } });
  assert.deepEqual(validateUiConfigPatch({ chats_mine_only: true }, { features: { backup: "off" } }), { chats_mine_only: true, features: { backup: "off" } });
  // What a later cloud kept that this one does not know is not said.
  assert.deepEqual(parseUiPolicy('{"features":{"backup":"off","later":"off","usage":"weird","vault":{"teams":[]}}}'), { features: { backup: "off", vault: "off" } });
  assert.equal(parseUiPolicy('{"features":{}}'), null);

  const policy = next!;
  const byId = new Map([["t1", "/t1/"], ["t2", "/t1/t2/"]]);
  const reader = (manager: boolean, sub: string, teamPaths: string[]) => ({ manager, sub, teamPaths, teamPathById: byId });
  assert.deepEqual(resolveUiConfig(policy, reader(false, "x", [])), { chats_mine_only: true, hidden: ["usage", "progress", "files", "vault", "backup"] });
  assert.deepEqual(resolveUiConfig(policy, reader(true, "x", [])), { hidden: ["usage", "files", "backup"] });
  assert.deepEqual(resolveUiConfig(policy, reader(false, "u1", [])), { chats_mine_only: true, hidden: ["progress", "files", "vault", "backup"] });
  // (a department under one named is in it; one beside it, its path beginning alike, is not)
  assert.deepEqual(resolveUiConfig({ features: { usage: { teams: ["t1"] } } }, reader(false, "x", ["/t1/t9/"])), null);
  assert.deepEqual(resolveUiConfig({ features: { usage: { teams: ["t1"] } } }, reader(false, "x", ["/t10/"])), { hidden: ["usage"] });
  assert.deepEqual(resolveUiConfig({ features: { usage: { teams: ["gone"] } } }, reader(false, "x", ["/t1/"])), { hidden: ["usage"] });
  assert.deepEqual(resolveUiConfig({ features: { usage: { users: ["u1"], managers: true } } }, roleReader(true)), null);
  assert.equal(resolveUiConfig({ chats_mine_only: true }, roleReader(true)), null);
  assert.equal(resolveUiConfig(null, roleReader(false)), null);
  assert.equal(namesTeams(policy), true);
  assert.equal(namesTeams({ features: { usage: { users: ["u1"] } } }), false);

  // A department deleted: out of every audience, one naming no one else off or its managers'.
  assert.deepEqual(policyWithoutTeam({ features: { usage: { teams: ["t1"] }, memory: { teams: ["t1"], managers: true }, mcp: { teams: ["t1", "t2"] }, backup: "off" } }, "t1"),
    { features: { usage: "off", memory: "managers", mcp: { teams: ["t2"] }, backup: "off" } });
  assert.equal(policyWithoutTeam({ features: { usage: { teams: ["t2"] } } }, "t1"), undefined);
  assert.deepEqual(policyWithoutUser({ chats_mine_only: true, features: { usage: { users: ["u1"] }, mcp: { users: ["u1"], managers: true }, jobs: { teams: ["t1"], users: ["u1", "u2"] } } }, "u1"),
    { chats_mine_only: true, features: { usage: "off", mcp: "managers", jobs: { teams: ["t1"], users: ["u2"] } } });
  assert.equal(policyWithoutUser({ features: { usage: { users: ["u2"] } } }, "u1"), undefined);
  assert.equal(policyWithoutTeam(null, "t1"), undefined);
});

test("ui policy: the org's console turns features off for its workspace's people, each told what it is for them alone", async () => {
  const h = await harness();
  try {
    const { org, sub, operator, olga, adam, aud, mia, max, gus } = await orgSetUp(h);
    const tokens = { mia: await h.login("mia"), max: await h.login("max"), gus: await h.login("gus") };
    const eng = await team(olga, org, "Engineering");
    const client = await team(olga, org, "Client", eng);
    await json(olga("PUT", `/v1/orgs/${org}/teams/${client}/members/${sub.mia}`));
    const ws = await orgWorkspace(olga, org, "Fleet");
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "team", principal_id: eng, role: "member" }));
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.adam, role: "admin" }));
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.max, role: "member" }));
    await json(olga("PATCH", `/v1/orgs/${org}`, { guests_policy: "by_workspace" }));
    await json(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { allow_guests_override: true }));
    await json(adam("POST", `/v1/workspaces/${ws}/members`, { emails: ["gus@example.test"] }));
    await h.settled();

    const listed = async (who: typeof mia) => (await json(who("GET", "/v1/me"))).workspaces.find((x: any) => x.id === ws);
    const view = async (who: typeof mia) => json(who("GET", `/v1/workspaces/${ws}`));
    const orgRow = async () => (await json(olga("GET", `/v1/orgs/${org}/workspaces`))).workspaces.find((x: any) => x.id === ws);
    assert.equal("ui_config" in (await listed(mia)), false);
    assert.equal((await orgRow()).ui_config, null);

    const onMia = await listen(h, tokens.mia.access_token);
    const onGus = await listen(h, tokens.gus.access_token);
    await onMia.take();
    await onGus.take();

    // Who may: who manages the workspace, never its members nor an auditor; what it names, the org's or the workspace's.
    const patch = { chats_mine_only: true, features: { usage: { teams: [eng] }, progress: { users: [sub.max], managers: true }, files: { teams: [], users: [] }, vault: "managers", backup: "off", board: "all" } };
    assert.deepEqual(await refused(mia("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { ui_config: patch })), [403, "forbidden"]);
    assert.deepEqual(await refused(aud("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { ui_config: patch })), [403, "forbidden"]);
    assert.deepEqual(await refused(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { ui_config: { features: { usage: { teams: ["t_nope"] } } } })), [404, "team_not_found"]);
    assert.deepEqual(await refused(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { ui_config: { features: { usage: { users: ["nobody"] } } } })), [404, "member_not_found"]);
    assert.deepEqual(await refused(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { ui_config: { features: { nope: "off" } } })), [400, "invalid_request"]);
    // (a guest of the workspace may be named)
    await json(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { ui_config: { features: { mcp: { users: [sub.gus] } } } }));
    await json(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { ui_config: { features: { mcp: "all" } } }));
    assert.equal((await orgRow()).ui_config, null);
    await h.settled();
    await onMia.take();
    await onGus.take();

    const saved = await json(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { ui_config: patch }));
    assert.deepEqual(saved.ui_config, { chats_mine_only: true, features: { usage: { teams: [eng] }, progress: { users: [sub.max], managers: true }, files: "off", vault: "managers", backup: "off" } });
    assert.deepEqual((await orgRow()).ui_config, saved.ui_config);
    await h.settled();

    const want = {
      adam: { hidden: ["usage", "files", "backup"] },
      mia: { chats_mine_only: true, hidden: ["progress", "files", "vault", "backup"] },
      max: { chats_mine_only: true, hidden: ["usage", "files", "vault", "backup"] },
      gus: { chats_mine_only: true, hidden: ["usage", "progress", "files", "vault", "backup"] },
    };
    for (const [name, who] of [["adam", adam], ["mia", mia], ["max", max], ["gus", gus]] as const) {
      assert.deepEqual((await listed(who)).ui_config, want[name], `${name}'s list`);
      const v = await view(who);
      assert.deepEqual(v.ui_config, want[name], `${name}'s view`);
      // Nobody is told whom the policy names: no department, no account, no policy.
      const text = JSON.stringify([v, await listed(who)]);
      assert.equal(text.includes("ui_policy"), false);
      assert.equal(text.includes(eng), false);
      assert.equal(text.includes('"teams"'), false);
    }

    // Each is told at once, and the same as they read.
    const toldMia = await onMia.take();
    assert.deepEqual(toldMia.find((e) => e.type === "workspaces")?.entry?.ui_config, want.mia);
    assert.deepEqual(toldMia.find((e) => e.type === "workspace" && e.id === ws)?.set?.ui_config, want.mia);
    const toldGus = await onGus.take();
    assert.deepEqual(toldGus.find((e) => e.type === "workspace" && e.id === ws)?.set?.ui_config, want.gus);
    for (const told of [toldMia, toldGus]) {
      const text = JSON.stringify(told);
      assert.equal(text.includes("ui_policy") || text.includes(eng) || text.includes('"users"'), false);
    }

    // Into a department the policy names (under it): what is shown for them follows, told at once.
    const onMax = await listen(h, tokens.max.access_token);
    await onMax.take();
    await json(olga("PUT", `/v1/orgs/${org}/teams/${client}/members/${sub.max}`));
    await h.settled();
    assert.ok((await onMax.take()).some((e) => e.type === "workspace" && e.id === ws), "max told to read the workspace again");
    assert.deepEqual((await listed(max)).ui_config, { chats_mine_only: true, hidden: ["files", "vault", "backup"] });
    assert.deepEqual((await view(max)).ui_config, { chats_mine_only: true, hidden: ["files", "vault", "backup"] });
    await json(olga("DELETE", `/v1/orgs/${org}/teams/${client}/members/${sub.max}`));
    await h.settled();
    assert.ok((await onMax.take()).some((e) => e.type === "workspace" && e.id === ws), "and out of it");
    assert.deepEqual((await listed(max)).ui_config, want.max);

    // The operator's switch off keeps what the org's console turned off.
    const off = await json(operator("POST", `/v1/admin/workspaces/${ws}/ui-config`, { chats_mine_only: false }));
    assert.deepEqual(off.ui_config, { features: saved.ui_config.features });
    assert.deepEqual((await orgRow()).ui_config, { features: saved.ui_config.features });
    assert.deepEqual((await listed(mia)).ui_config, { hidden: want.mia.hidden });
    await json(operator("POST", `/v1/admin/workspaces/${ws}/ui-config`, { chats_mine_only: true }));
    assert.deepEqual((await orgRow()).ui_config, saved.ui_config);

    // A department deleted leaves no policy naming it: an audience of it alone off, or its managers'.
    const tmp = await team(olga, org, "Temp");
    await json(olga("PUT", `/v1/orgs/${org}/teams/${tmp}/members/${sub.mia}`));
    await json(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { ui_config: { features: { memory: { teams: [tmp] }, mcp: { teams: [tmp], managers: true }, jobs: { teams: [tmp, eng] } } } }));
    await h.settled();
    assert.equal((await view(mia)).ui_config.hidden.includes("memory"), false);
    await onMia.take();
    await json(olga("DELETE", `/v1/orgs/${org}/teams/${tmp}`));
    await h.settled();
    // (its people told at once to read the workspace again, which no longer shows them what it alone let them see)
    assert.ok((await onMia.take()).some((e) => e.type === "workspace" && e.id === ws && !e.rev), "mia told to read it again");
    assert.equal((await view(mia)).ui_config.hidden.includes("memory"), true);
    const after = (await orgRow()).ui_config;
    assert.deepEqual([after.features.memory, after.features.mcp, after.features.jobs], ["off", "managers", { teams: [eng] }]);
    assert.deepEqual((await listed(adam)).ui_config, { hidden: ["usage", "files", "memory", "jobs", "backup"] });

    // A guest named, then let go: no policy names them after; and one named that is gone holds up no other change.
    await json(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { ui_config: { features: { usage: { teams: [eng], users: [sub.gus] } } } }));
    await json(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { allow_guests_override: false }));
    assert.deepEqual((await orgRow()).ui_config.features.usage, { teams: [eng] });
    const stale = { ...(await orgRow()).ui_config, features: { ...(await orgRow()).ui_config.features, usage: { teams: [eng], users: ["gone-account"] } } };
    await rows(h, "UPDATE workspaces SET ui_config = ? WHERE id = ?", JSON.stringify(stale), ws);
    assert.equal((await olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { ui_config: { features: { board: "off" } } })).status, 200);
    assert.equal((await olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { ui_config: { chats_mine_only: false } })).status, 200);
    assert.equal((await olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { ui_config: { features: { usage: { teams: [eng], users: ["gone-account", sub.max] } } } })).status, 200);
    assert.deepEqual(await refused(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { ui_config: { features: { usage: { users: ["gone-account", "another-nobody"] } } } })), [404, "member_not_found"]);
    assert.deepEqual((await orgRow()).ui_config.features.board, "off");

    // All back to everyone at once.
    await json(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { ui_config: null }));
    assert.equal((await orgRow()).ui_config, null);
    assert.equal("ui_config" in (await listed(mia)), false);
    assert.equal("ui_config" in (await view(max)), false);
    const audit = (await json(olga("GET", `/v1/orgs/${org}/audit?limit=200`))).events as any[];
    assert.ok(audit.some((e) => e.action === "org.workspace.update" && JSON.parse(e.detail).ui_config === null));
  } finally {
    await h.close();
  }
});

test("org workspaces say what their guardrails let them do, whose rules let each member in, and the org's own stations; others say none", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, adam, mia } = await orgSetUp(h);
    const miaTokens = await h.login("mia");
    const ws = await orgWorkspace(olga, org, "Fleet");
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.mia, role: "member" }));
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.adam, role: "admin" }));
    await json(olga("PATCH", `/v1/orgs/${org}`, { guests_policy: "by_workspace" }));
    await json(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { allow_guests_override: true }));
    await json(adam("POST", `/v1/workspaces/${ws}/members`, { emails: ["gus@example.test"] }));
    const agent = await stationKey();
    assert.equal((await enroll(h, agent, (await json(olga("POST", `/v1/orgs/${org}/stations/enrollments`, { name: "agent" }))).token)).status, 200);
    await json(olga("PATCH", `/v1/orgs/${org}/stations/${agent.id}`, { workspace: ws }));
    await h.settled();

    const entry = async () => (await json(mia("GET", "/v1/me"))).workspaces.find((x: any) => x.id === ws);
    assert.deepEqual((await entry()).org, { id: org, name: "Acme Corp", allow_guests: true, allow_byod_station: false, allow_external_xshare: false });
    const v = await json(mia("GET", `/v1/workspaces/${ws}`));
    assert.deepEqual(v.org, (await entry()).org);
    const sources = Object.fromEntries(v.members.map((m: any) => [m.sub, m.source]));
    assert.deepEqual(sources, { [sub.mia]: "iam", [sub.adam]: "iam", [sub.gus]: "guest" });
    assert.deepEqual(v.stations.map((s: any) => [s.id, s.managed]), [[agent.id, "org"]]);

    // The org's guardrails changed: its people's views and lists told at once.
    const on = await listen(h, miaTokens.access_token);
    await on.take();
    await json(olga("PATCH", `/v1/orgs/${org}`, { xshare_policy: "allow", allow_byod_station: true }));
    await h.settled();
    const told = await on.take();
    assert.deepEqual(told.find((e) => e.type === "workspace" && e.id === ws)?.set?.org, { id: org, name: "Acme Corp", allow_guests: true, allow_byod_station: true, allow_external_xshare: true });
    assert.deepEqual(told.find((e) => e.type === "workspaces")?.entry?.org, { id: org, name: "Acme Corp", allow_guests: true, allow_byod_station: true, allow_external_xshare: true });
    assert.equal((await entry()).org.allow_external_xshare, true);

    // A workspace of no org says nothing of any of it.
    const own = (await json(adam("POST", "/v1/workspaces", { name: "Side" }))).id;
    await json(adam("POST", `/v1/workspaces/${own}/members`, { emails: ["mia@example.test"] }));
    const key = await stationKey();
    assert.equal((await enroll(h, key, (await json(adam("POST", `/v1/workspaces/${own}/enrollments`, { name: "home" }))).token)).status, 200);
    const mine = await json(adam("GET", `/v1/workspaces/${own}`));
    assert.equal("org" in mine, false);
    assert.equal(mine.members.some((m: any) => "source" in m), false);
    assert.equal(mine.stations.length, 1);
    assert.equal("managed" in mine.stations[0], false);
    assert.equal("org" in (await json(adam("GET", "/v1/me"))).workspaces.find((x: any) => x.id === own), false);
  } finally {
    await h.close();
  }
});

test("ui policy: guests an override not set no longer lets in go, named by no policy after, its people told at once", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, adam, mia } = await orgSetUp(h);
    const ws = await orgWorkspace(olga, org, "Fleet");
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.mia, role: "member" }));
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.adam, role: "admin" }));
    const orgRow = async () => (await json(olga("GET", `/v1/orgs/${org}/workspaces`))).workspaces.find((x: any) => x.id === ws);
    const guests = async () => (await rows(h, "SELECT sub FROM members WHERE workspace = ? AND source = 'guest'", ws)).map((r) => r.sub);
    const on = await listen(h, (await h.login("mia")).access_token);
    const letGo = async (change: () => Promise<unknown>) => {
      await json(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { ui_config: { features: { usage: { users: [sub.gus] } } } }));
      assert.deepEqual(await guests(), [sub.gus]);
      await h.settled();
      await on.take();
      await change();
      await h.settled();
      assert.deepEqual(await guests(), [], "the guest is let go");
      assert.equal((await orgRow()).ui_config.features.usage, "off", "and named no more");
      const told = await on.take();
      assert.equal(told.find((e) => e.type === "workspace" && e.id === ws)?.set?.org?.allow_guests, false);
      assert.equal(told.find((e) => e.type === "workspaces")?.entry?.org?.allow_guests, false);
      assert.equal((await json(mia("GET", `/v1/workspaces/${ws}`))).members.some((m: any) => m.sub === sub.gus), false);
    };

    // An override taken back to not set, where the org says `by_workspace`.
    await json(olga("PATCH", `/v1/orgs/${org}`, { guests_policy: "by_workspace" }));
    await json(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { allow_guests_override: true }));
    await json(adam("POST", `/v1/workspaces/${ws}/members`, { emails: ["gus@example.test"] }));
    await letGo(() => json(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { allow_guests_override: null })));

    // The org from `allow` to `by_workspace`, its workspace's override never set.
    await json(olga("PATCH", `/v1/orgs/${org}`, { guests_policy: "allow" }));
    assert.equal((await orgRow()).allow_guests_override, null);
    await json(adam("POST", `/v1/workspaces/${ws}/members`, { emails: ["gus@example.test"] }));
    await letGo(() => json(olga("PATCH", `/v1/orgs/${org}`, { guests_policy: "by_workspace" })));
  } finally {
    await h.close();
  }
});

test("ui policy: a guest its rules let in is told as theirs at once, its role the same", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, adam, mia, gus } = await orgSetUp(h);
    const ws = await orgWorkspace(olga, org, "Fleet");
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.mia, role: "member" }));
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.adam, role: "admin" }));
    await json(olga("PATCH", `/v1/orgs/${org}`, { guests_policy: "allow" }));
    await json(adam("POST", `/v1/workspaces/${ws}/members`, { emails: ["gus@example.test"] }));
    const sourceOf = async (who: typeof mia) => (await json(who("GET", `/v1/workspaces/${ws}`))).members.find((m: any) => m.sub === sub.gus);
    assert.deepEqual([(await sourceOf(mia)).role, (await sourceOf(mia)).source], ["member", "guest"]);
    const on = await listen(h, (await h.login("mia")).access_token);
    await h.settled();
    await on.take();

    await json(olga("POST", `/v1/orgs/${org}/members`, { emails: ["gus@example.test"] }));
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.gus, role: "member" }));
    await h.settled();
    const told = (await on.take()).filter((e) => e.type === "workspace" && e.id === ws);
    const members = told.flatMap((e) => [...(e.put?.members ?? []), ...(e.set?.members ?? [])]);
    assert.deepEqual(members.filter((m: any) => m.sub === sub.gus).map((m: any) => m.source).at(-1), "iam", JSON.stringify(told));
    assert.deepEqual([(await sourceOf(mia)).role, (await sourceOf(mia)).source], ["member", "iam"]);
    assert.equal((await sourceOf(gus)).source, "iam");
  } finally {
    await h.close();
  }
});

test("ui policy: one gone for good is named by no policy after, one suspended still is", async () => {
  const h = await harness();
  try {
    const { org, sub, olga, adam, gus } = await orgSetUp(h);
    const ws = await orgWorkspace(olga, org, "Fleet");
    const other = await orgWorkspace(olga, org, "Other");
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.adam, role: "admin" }));
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.max, role: "member" }));
    await json(olga("PATCH", `/v1/orgs/${org}`, { guests_policy: "allow" }));
    const policy = async (w: string) => (await rows(h, "SELECT ui_config FROM workspaces WHERE id = ?", w))[0]!.ui_config as string | null;
    const name = (w: string, users: string[]) => json(olga("PATCH", `/v1/orgs/${org}/workspaces/${w}`, { ui_config: { features: { usage: { users } } } }));

    // A guest leaving, and one a manager takes out: invited again, nothing it was let see comes back.
    await json(adam("POST", `/v1/workspaces/${ws}/members`, { emails: ["gus@example.test"] }));
    await name(ws, [sub.gus]);
    assert.equal((await gus("DELETE", `/v1/workspaces/${ws}/members/${sub.gus}`)).status, 200);
    assert.equal((await policy(ws))!.includes(sub.gus), false);
    await json(adam("POST", `/v1/workspaces/${ws}/members`, { emails: ["gus@example.test"] }));
    assert.equal((await policy(ws))!.includes(sub.gus), false);
    await name(ws, [sub.gus]);
    assert.equal((await adam("DELETE", `/v1/workspaces/${ws}/members/${sub.gus}`)).status, 200);
    assert.equal((await policy(ws))!.includes(sub.gus), false);

    // A guest of the org's workspaces alone deleting its account.
    await json(adam("POST", `/v1/workspaces/${ws}/members`, { emails: ["gus@example.test"] }));
    await name(ws, [sub.gus]);
    assert.equal((await gus("DELETE", "/v1/me")).status, 200);
    await h.settled();
    assert.equal((await policy(ws))!.includes(sub.gus), false);

    // One of the org named where it is and where it never joined: suspended, still named; let go for good, nowhere.
    await name(ws, [sub.max]);
    await name(other, [sub.max]);
    await json(olga("POST", `/v1/orgs/${org}/members/${sub.max}/offboard`, { mode: "suspend" }));
    assert.equal((await policy(ws))!.includes(sub.max), true);
    assert.equal((await policy(other))!.includes(sub.max), true);
    await json(olga("POST", `/v1/orgs/${org}/members/${sub.max}/offboard`, { mode: "remove" }));
    assert.equal((await policy(ws))!.includes(sub.max), false);
    assert.equal((await policy(other))!.includes(sub.max), false);
    const audit = (await json(olga("GET", `/v1/orgs/${org}/audit?limit=200`))).events as any[];
    const offboards = audit.filter((e) => e.action === "org.member.offboard").map((e) => JSON.parse(e.detail));
    assert.deepEqual(offboards.map((d) => [d.mode, d.ui_config_workspaces?.sort() ?? null]).sort(), [["remove", [ws, other].sort()], ["suspend", null]]);
  } finally {
    await h.close();
  }
});
