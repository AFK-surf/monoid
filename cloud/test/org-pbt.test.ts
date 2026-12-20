import assert from "node:assert/strict";
import test from "node:test";
import { fixture, memory, property, random, shrink, type Fixture, type Rng, type Tenant } from "./_org-pbt-harness.ts";
import { BUILTIN_ROLES, MAX_TEAM_DEPTH, ORG_PERMS, PERM_SCOPES, can, controlOf, maxExpiry, permissionsOf, type Control, type Grant } from "../src/directory/org-iam.ts";
import { DirectoryError, parseUiPolicy, policyWithoutTeam, policyWithoutUsers, resolveUiConfig, validateOrgUiPatch, validateUiConfigPatch } from "../src/directory/types.ts";
import { orgAdmits } from "../src/directory/orgs.ts";
import { CLIENT_FEATURE_KEYS, ORG_DEFAULT_OFF_FEATURES, type OrgAuditEvent, type OrgPerm, type WorkspaceUiPolicy } from "../src/types.ts";
import { OrgAuditStore, type OrgAuditQuery } from "../src/org-audit-store.ts";

test("shrinking keeps just the two ordered commands needed for a failure", async () => {
  const ops = Array.from({ length: 80 }, (_, i) => i);
  assert.deepEqual(await shrink(ops, async xs => xs.includes(7) && xs.indexOf(63) > xs.indexOf(7)), [7, 63]);
});


type Binding = { id: string; principal_type: string; principal_id: string; role_id: string; scope_type: "team" | "org" | "workspace"; scope_id: string; expires_at: number | null };
type Team = { id: string; parent_id: string | null; depth: number; path: string };
type Space = { id: string; team_id: string | null; ui_config: string | null; allow_guests_override: number | null };

// Read the base relations once. All ancestry, including principal inheritance, follows parent_id.
function snapshot(f: Fixture, t: Tenant) {
  const { db, now } = f;
  const rows = (table: string) => db.rows("SELECT * FROM " + table + " WHERE org = ? ORDER BY rowid", t.org);
  const teams = rows("org_teams") as Team[];
  const spaces = rows("workspaces") as Space[];
  const members = new Map(rows("org_members").map(x => [String(x.sub), x.status]));
  const paths = new Map(teams.map(x => [x.id, x.path]));
  const lines = new Map<string, string[]>();
  for (const team of teams) {
    const line: string[] = [];
    for (let id: string | null = team.id; id !== null;) {
      assert(!line.includes(id), "cycle");
      line.unshift(id);
      const node = teams.find(x => x.id === id);
      assert(node, "missing parent");
      id = node.parent_id;
    }
    assert.equal(team.depth, line.length - 1);
    assert(team.depth <= MAX_TEAM_DEPTH);
    assert.equal(team.path, "/" + line.join("/") + "/");
    lines.set(team.id, line);
  }
  const direct = new Map<string, string[]>();
  for (const { sub, team_id } of rows("org_team_members")) {
    assert(members.has(String(sub)) && lines.has(String(team_id)));
    const list = direct.get(String(sub)) ?? [];
    list.push(String(team_id));
    direct.set(String(sub), list);
  }
  const pools = rows("org_pools");
  for (const x of [...spaces, ...pools]) assert(x.team_id === null || paths.has(String(x.team_id)));
  const roles = new Map(rows("org_roles").map(x => [String(x.id), JSON.parse(String(x.permissions_json)) as OrgPerm[]]));
  const bindings = rows("org_role_bindings") as Binding[];
  for (const b of bindings) {
    assert(b.principal_type === "team" ? paths.has(b.principal_id) : members.has(b.principal_id));
    assert(b.scope_type === "team" ? paths.has(b.scope_id) : b.scope_type === "org" ? b.scope_id === t.org : spaces.some(w => w.id === b.scope_id));
    assert(roles.has(b.role_id) || Object.hasOwn(BUILTIN_ROLES, b.role_id));
  }
  assert(bindings.some(b => b.role_id === "owner" && b.scope_type === "org" && b.principal_type === "user" && b.expires_at === null && members.get(b.principal_id) === "active"));
  const inherited = (sub: string) => new Set((direct.get(sub) ?? []).flatMap(id => lines.get(id)!));
  const held = (sub: string) => {
    if (members.get(sub) !== "active") return [];
    const mine = inherited(sub);
    return bindings.filter(b => (b.expires_at ?? Infinity) > now && (b.principal_type === "user" ? b.principal_id === sub : mine.has(b.principal_id)));
  };
  const control = (sub: string): Control | null => {
    if (members.get(sub) !== "active") return null;
    const grants: Grant[] = [];
    const names = new Set<string>();
    for (const b of held(sub)) {
      if (b.scope_type === "workspace") continue;
      const scope = b.scope_type;
      const all = roles.get(b.role_id) ?? BUILTIN_ROLES[b.role_id].permissions;
      const perms = all.filter(p => PERM_SCOPES[p].includes(scope));
      grants.push({ id: b.id, role: b.role_id, perms, scope: b.scope_type, scopeId: b.scope_id,
        path: b.scope_type === "team" ? "/" + lines.get(b.scope_id)!.join("/") + "/" : null, expires: b.expires_at });
      names.add(b.role_id === "owner" ? "owner" : all.some(p => p !== "audit.read") ? "admin" : "auditor");
    }
    return { sub, org: t.org, owner: names.has("owner"), any: !!grants.length, grants, roles: (["owner","admin","auditor"] as const).filter(x => names.has(x)) };
  };
  const expiry = (c: Control | null, p: OrgPerm, id: string) => Math.max(...(c?.grants ?? [])
    .filter(g => g.perms.includes(p) && (g.scope === "org" || lines.get(id)?.includes(g.scopeId)))
    .map(g => g.expires ?? Infinity));
  return { teams, spaces, pools, paths, members, direct, inherited, roles, bindings, held, control, expiry };
}
type State = ReturnType<typeof snapshot>;

function checkControls(f: Fixture, t: Tenant, s: State, before?: State, actor?: Control | null, move = false) {
  for (const sub of t.users) {
    const actual = controlOf(f.db, t.org, sub, f.now);
    const want = s.control(sub);
    const order = (a: Grant, b: Grant) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    actual?.grants.sort(order);
    want?.grants.sort(order);
    assert.deepEqual(actual, want);
    if (!want || !actual) continue;
    const perms = (id: string) => ORG_PERMS.filter(p => want.grants.some(g => g.scopeId === id && g.perms.includes(p)));
    const ends = (id: string) => Object.fromEntries(perms(id).map(p => [p, s.expiry(want,p,id)] as const).filter(([,n]) => Number.isFinite(n)));
    const ids = [...new Set(want.grants.filter(g => g.scope === "team").map(g => g.scopeId))];
    const org = ends(t.org);
    const teams = Object.fromEntries(ids.filter(id => Object.keys(ends(id)).length).map(id => [id, ends(id)]));
    assert.deepEqual(permissionsOf(actual), { owner: want.owner, org: perms(t.org), teams: Object.fromEntries(ids.map(id => [id, perms(id)])),
      ...(Object.keys(org).length || Object.keys(teams).length ? { expiries: { org, teams } } : {}) });
    if (!before || actor?.owner) continue;
    const previous = before.control(sub);
    const bound = (p: OrgPerm, id: string, end: number) => {
      const path = before.paths.get(id) ?? s.paths.get(id) ?? null;
      assert(actor && can(actor,p,path) && (maxExpiry(actor,p,path) ?? Infinity) >= end, JSON.stringify({ sub, p, path, end, actor: actor?.sub }));
    };
    // Team membership can confer bindings anywhere, even inside the moved subtree.
    if (move) for (const g of want.grants) {
      if (!previous?.grants.some(old => old.id === g.id)) {
        for (const p of g.perms) bound(p,g.scopeId,g.expires ?? Infinity);
      }
    }
    for (const id of new Set([t.org, ...before.paths.keys(), ...ids])) {
      if (id !== t.org && !s.paths.has(id)) continue;
      // A move changes the reach of existing ancestor grants. Only assets that
      // already exist move with it. Every department itself is a people scope.
      const moved = move && before.paths.get(id) !== s.paths.get(id);
      const relevant: OrgPerm[] = ["people.manage"];
      if (moved && before.spaces.some(w => w.team_id === id)) relevant.push("workspaces.manage");
      if (moved && before.pools.some(pool => pool.team_id === id)) relevant.push("infra.manage");
      for (const p of moved ? relevant : ORG_PERMS) {
        const end = s.expiry(want,p,id);
        if (end > before.expiry(previous,p,id)) bound(p,id,end);
      }
    }
  }
}

async function attempt(call: () => unknown) {
  try { await call(); return true; }
  catch (e) {
    if (!(e instanceof DirectoryError) || ![400,403,404,409,429].includes(e.status)) throw e;
    return false;
  }
}
const common = ["team","move","rename","delete","join","leave","add","suspend","activate","offboard","bind","unbind","tick"];
type Op = { op: string; by: number; seed: number; i: number };
type Capture = ReturnType<Fixture["capture"]>;
type Run = (op: string, call: () => unknown, before?: Capture) => Promise<boolean>;

async function stateful(names: string[], replay: (ops: Op[], seed: number, f: Fixture, run: Run) => Promise<void>) {
  const runs = 12;
  const counts = new Map(names.map(op => [op,0]));
  const generate = (r: Rng, i: number): Op => ({ op:r.pick(names), by:r.int(15), seed:r.int(2 ** 32), i });
  await property(generate, (ops,seed) => fixture(seed, async f => {
    const run: Run = async (op,call,before = f.capture()) => {
      const ok = await attempt(call);
      if (ok) counts.set(op,counts.get(op)! + 1);
      else assert.deepEqual(f.capture(),before,"partial write on rejected " + op);
      return ok;
    };
    await replay(ops,seed,f,run);
  }),runs);
  if (Number(process.env.ORG_PBT_RUNS ?? runs) >= runs) {
    const missing = [...counts].filter(([,n]) => !n).map(([op]) => op);
    assert.deepEqual(missing,[],JSON.stringify(Object.fromEntries(counts)));
  }
}

async function change(f: Fixture, t: Tenant, s: State, cmd: Op, actor: string) {
  const { org } = t, api = f.orgs, r = random(cmd.seed);
  const name = "N" + cmd.i;
  const target = r.pick(t.users);
  const team = r.pick(s.teams)?.id ?? t.team;
  const parent_id = r.pick([null, ...s.paths.keys()]);
  const ws = r.pick(s.spaces)?.id ?? t.ws;
  const role = r.pick([...s.roles.keys()]) ?? t.role;
  const scope_kinds = r.pick([["org"], ["team"], ["org","team"]]);
  const permissions = ORG_PERMS.filter(() => !r.int(4));
  if (!permissions.length) permissions.push(r.pick(ORG_PERMS));
  const expires_at = r.pick([null, f.now + 2, f.now + 15, f.now + 60]);
  const self = r.int(2) ? actor : actor === t.hr ? t.twin : target;
  const principal_type = r.pick(["user","team"]);
  const principal_id = principal_type === "team" ? team : r.pick([self,target]);
  switch (cmd.op) {
    case "team": return api.createTeam(actor,org,{name,parent_id});
    case "move": return api.updateTeam(actor,org,team,{parent_id});
    case "rename": return api.updateTeam(actor,org,team,{name});
    case "delete": return api.deleteTeam(actor,org,team);
    case "join": case "leave": return api.setTeamMember(actor,org,team,r.pick([self,target]),cmd.op === "join");
    case "add": return api.addOrgMembers(actor,org,{emails:[t.email(target)],teams:r.int(2) ? [team] : []});
    case "suspend": case "activate": return api.updateOrgMember(actor,org,target,{status: cmd.op === "activate" ? "active" : "suspended"});
    case "offboard": return api.offboardMember(actor,org,target,r.pick(["remove","suspend"]));
    case "role": return api.createRole(actor,org,{name,permissions,scope_kinds});
    case "editRole": return api.updateRole(actor,org,role,{permissions,scope_kinds});
    case "dropRole": return api.deleteRole(actor,org,role);
    case "workspace": return api.createOrgWorkspace(actor,org,{name,team_id:parent_id});
    case "dropWs": return api.deleteOrgWorkspace(actor,org,ws);
    case "policy": return api.updateOrg(actor,org,{guests_policy:r.pick(["deny","allow","by_workspace"])});
    case "override": return api.updateOrgWorkspace(actor,org,ws,{allow_guests_override:r.pick([true,false,null])});
    case "guest": {
      const policy = f.db.one("SELECT guests_policy FROM orgs WHERE id=?",org)!.guests_policy;
      const space = s.spaces.find(x => x.id === ws)!;
      const allowed = !s.members.has(t.guest) && (policy === "allow" || (policy === "by_workspace" && space.allow_guests_override === 1));
      try { orgAdmits(f.db,ws,[],[t.guest]); }
      catch (e) { assert(!allowed); throw e; }
      assert(allowed,"guest admitted against policy");
      f.db.run("INSERT OR IGNORE INTO members(workspace,sub,role,added_at) VALUES (?,?,'member',?)",ws,t.guest,f.now);
      return;
    }
    case "ui": {
      const audience = { teams:[team], users:[r.pick([target,t.guest])], managers:!!r.int(2) };
      const rule = r.pick(["all","off","managers",null,audience,audience]);
      const features = { [r.pick(CLIENT_FEATURE_KEYS)]:rule };
      const ui_config = r.pick([null,{chats_mine_only:r.pick([true,false,null])},{features},{features},{features}]);
      return api.updateOrgWorkspace(actor,org,ws,{ui_config});
    }
    case "unbind": return api.removeBinding(actor,org,r.pick(s.bindings).id);
    case "access": case "bind": {
      const scope_type = cmd.op === "access" ? "workspace" : r.pick(["team","workspace","org"]);
      const scope_id = scope_type === "org" ? org : scope_type === "team" ? (parent_id ?? team) : ws;
      const role_id = scope_type === "workspace" ? r.pick(["ws_admin","ws_member"]) :
        scope_type === "team" ? r.pick(["team_admin","infra_admin",role]) : r.pick(["owner","people_admin","org_admin","auditor",role]);
      return api.addBinding(actor,org,{principal_type,principal_id,scope_type,scope_id,role_id,expires_at,reason:expires_at ? "review" : ""});
    }
    case "tick": f.now += 1 + r.int(20); return;
    default: assert.fail(cmd.op);
  }
}

function sweep(f: Fixture) {
  const next = f.orgs.sweepExpiredBindings(f.now);
  assert.equal(next,f.db.one("SELECT min(expires_at) AS n FROM org_role_bindings")!.n);
  assert((next ?? Infinity) > f.now);
  f.alarm = next;
}

test("RBAC follows parents, retains an owner and bounds every delegation", () =>
  stateful([...common,"bind","bind","role","editRole","dropRole","workspace","dropWs"], async (ops,seed,f,run) => {
    const t = await f.tenant();
    let s = snapshot(f,t);
    checkControls(f,t,s);
    for (const cmd of ops) {
      const actor = t.users[cmd.by] ?? t.owner;
      const ctl = s.control(actor);
      const ok = await run(cmd.op,() => change(f,t,s,cmd,actor));
      if (cmd.op === "tick") sweep(f);
      const next = snapshot(f,t);
      checkControls(f,t,next,ok ? s : undefined,ctl,cmd.op === "move");
      if (ok) checkAccess(t,s,next,actor,cmd.op);
      s = next;
    }
  }));

function access(s: State, sub: string, ws: string) {
  const rules = s.held(sub).filter(b => b.scope_type === "workspace" && b.scope_id === ws);
  const end = (xs: Binding[]) => Math.max(...xs.map(b => b.expires_at ?? Infinity));
  const admin = end(rules.filter(b => b.role_id === "ws_admin"));
  const any = end(rules);
  const until = admin > -Infinity ? admin : any;
  const credential = until === -Infinity ? undefined : { role: admin > -Infinity ? "admin" : "member", ...(until !== Infinity ? { expiresAt: until } : {}) };
  return { admin, any, credential };
}

function checkAccess(t: Tenant, before: State, next: State, actor: string, op: string) {
  const ctl = before.control(actor);
  const direct = op === "bind" || op === "access";
  if (op === "unbind") for (const b of before.bindings) {
    if (b.scope_type === "workspace" || next.bindings.some(n => n.id === b.id)) continue;
    if (b.role_id === "owner") {
      assert.equal(ctl?.owner,true,"only an owner can revoke ownership");
      continue;
    }
    const path = b.scope_type === "team" ? before.paths.get(b.scope_id)! : null;
    const perms = before.roles.get(b.role_id) ?? BUILTIN_ROLES[b.role_id].permissions;
    assert(ctl);
    for (const p of ["bindings.manage", ...perms] as const) {
      assert(can(ctl,p,path),JSON.stringify({actor,revoked:b.id,p,path}));
    }
  }
  // HR can change who belongs to an already authorized team, never its rules.
  if (["join","add","move","activate"].includes(op)) assert.deepEqual(next.bindings,before.bindings);
  for (const w of before.spaces) {
    const cap = before.expiry(ctl,"workspaces.manage",w.team_id ?? t.org);
    if (op === "unbind" && before.bindings.some(b => b.scope_type === "workspace" && b.scope_id === w.id &&
      !next.bindings.some(n => n.id === b.id))) assert(cap > -Infinity,"unauthorized workspace revocation");
    for (const sub of t.users) {
      if (!direct && t.email(sub) !== t.email(actor)) continue;
      const was = access(before,sub,w.id), now = access(next,sub,w.id);
      for (const level of ["admin","any"] as const) if (now[level] > was[level]) {
        assert(cap >= now[level],JSON.stringify({actor,sub,op,workspace:w.id,level,cap,end:now[level]}));
      }
    }
  }
}

function checkCredentials(f: Fixture, t: Tenant, s: State) {
  for (const w of s.spaces) for (const sub of t.users) {
    const { credential } = access(s, sub, w.id);
    const read = () => f.orgs.credentialLimit(sub,w.id);
    const row = () => f.db.one("SELECT * FROM members WHERE workspace=? AND sub=?",w.id,sub);
    if (!credential && row()?.source === "iam") {
      assert.throws(read, { status: 403, code: "forbidden" });
      assert.equal(row(),undefined);
    } else assert.deepEqual(read(), credential);
  }
}

test("IAM, guest policy, same-email self grants, expiry before the alarm and revocations", () =>
  stateful([...common,"access","access","access","access","join","tick","guest","policy","override"], async (ops,seed,f,run) => {
    const t = await f.tenant();
    const { org, owner, ws, member, team, guest } = t;
    f.orgs.updateOrg(owner,org,{guests_policy:"allow"});
    orgAdmits(f.db,ws,[],[guest]);
    f.db.run("INSERT INTO members(workspace,sub,role,added_at) VALUES (?,?,'member',?)",ws,guest,f.now);
    await f.orgs.addAccess(owner,org,ws,{principal_type:"team",principal_id:team,role:"member"});
    await f.orgs.addAccess(owner,org,ws,{principal_type:"user",principal_id:member,role:"admin",expires_at:f.now+1});
    await f.orgs.addAccess(t.temp,org,ws,{principal_type:"user",principal_id:t.temp,role:"admin",expires_at:f.now+2,reason:"help"});
    assert.equal(f.alarm,f.now+1);
    await assert.rejects(f.orgs.setTeamMember(t.hr,org,team,t.twin,true),{status:403});
    await assert.rejects(f.orgs.setTeamMember(t.temp,org,team,t.temp,true),{status:403});
    let s = snapshot(f,t);
    const iam = () => new Map(f.db.rows("SELECT * FROM members WHERE source='iam'").map(x => [x.workspace+":"+x.sub,x.role]));
    for (const cmd of ops) {
      const actor = ["guest","override","policy"].includes(cmd.op) ? owner : t.users[cmd.by] ?? owner;
      f.revoked.clear();
      const old = iam();
      const ok = await run(cmd.op,() => change(f,t,s,cmd,actor));
      const next = snapshot(f,t);
      if (ok) checkAccess(t,s,next,actor,cmd.op);
      if (cmd.op === "tick") {
        checkCredentials(f,t,next);
        sweep(f);
      }
      s = cmd.op === "tick" ? snapshot(f,t) : next;
      const expected = new Map<string,string>();
      const policy = f.db.one("SELECT guests_policy FROM orgs WHERE id=?",org)!.guests_policy;
      for (const w of s.spaces) for (const sub of t.users) {
        const cred = access(s,sub,w.id).credential;
        if (cred) expected.set(w.id+":"+sub,cred.role);
      }
      for (const m of f.db.rows("SELECT * FROM members")) {
        assert.notEqual(s.members.get(String(m.sub)),"suspended");
        if (m.source === "guest") assert(policy === "allow" || (policy === "by_workspace" && s.spaces.find(w => w.id === m.workspace)?.allow_guests_override === 1));
        else assert.equal(m.source,"iam");
      }
      assert.deepEqual(iam(),expected);
      for (const [key,role] of old) if (!expected.has(key) || (role === "admin" && expected.get(key) === "member")) {
        assert(f.revoked.has(key.replace(":",":sub:")), "missing revocation " + key);
      }
      checkCredentials(f,t,s);
    }
  }));

const off = new Set<string>(ORG_DEFAULT_OFF_FEATURES);
function view(policy: WorkspaceUiPolicy | null, sub: string, manager: boolean, paths: Map<string,string>, direct: string[], inherited: Set<string>) {
  const hidden = CLIENT_FEATURE_KEYS.filter(k => {
    const rule = policy?.features?.[k];
    if (!rule) return off.has(k);
    if (typeof rule === "string") return rule === "off" || (rule === "managers" && !manager);
    return !(manager && rule.managers || rule.users?.includes(sub) || rule.teams?.some(id => inherited.has(id)));
  });
  const got = resolveUiConfig(policy,{org:true,manager,sub,teamPaths:direct.map(x => paths.get(x)!),teamPathById:paths});
  assert.deepEqual(got?.hidden ?? [],hidden);
  assert.equal(!!got?.chats_mine_only,!manager && (policy?.chats_mine_only ?? true));
}

test("UI policy is sparse, idempotent and prunes empty audiences", () =>
  property((r) => ({ key:r.pick(CLIENT_FEATURE_KEYS), managers:!!r.int(2), mine:r.pick([null,false,true]), bad:r.pick([false,3,{teams:[null]},{unknown:true},{users:[""]}]) }),
    async ops => {
      for (const { key, managers, mine, bad } of ops) {
        const patch = { chats_mine_only:mine, features:{[key]:{teams:["a","a"],users:["u","u"],managers}} };
        const { next } = validateOrgUiPatch(patch,null);
        assert.deepEqual(parseUiPolicy(JSON.stringify(next)),next);
        assert.deepEqual(validateOrgUiPatch(patch,next),{next,teams:[],users:[]});
        assert.deepEqual(next?.features?.[key],{teams:["a"],users:["u"],...(managers ? {managers:true} : {})});
        assert.equal(next?.chats_mine_only,mine === false ? false : undefined);
        const original = JSON.stringify(next);
        for (const org of [true,false]) {
          const changed = validateUiConfigPatch({chats_mine_only:mine},next,org);
          assert.equal(changed?.chats_mine_only,mine === null || mine === org ? undefined : mine);
          assert.deepEqual(validateUiConfigPatch({chats_mine_only:mine},changed,org),changed);
          assert.throws(() => validateUiConfigPatch({chats_mine_only:"no"},next,org),{status:400});
        }
        assert.throws(() => validateOrgUiPatch({features:{[key]:bad}},next),{status:400});
        const pruned = policyWithoutUsers(policyWithoutTeam(next,"a")!,new Set(["u"]));
        assert.deepEqual(pruned,validateOrgUiPatch({chats_mine_only:mine,features:{[key]:{managers}}},null).next);
        assert.equal(pruned?.features?.[key],managers ? "managers" : off.has(key) ? undefined : "off");
        assert.equal(validateOrgUiPatch({features:{[key]:off.has(key) ? "off" : "all"}},null).next,null);
        assert.equal(JSON.stringify(next),original);
        for (const manager of [false,true]) for (const sub of ["u","v"]) view(next,sub,manager,new Map([["a","/a/"],["b","/a/b/"]]),["b"],new Set(["a","b"]));
      }
    },120,1));

test("workspace audiences follow moves, deletions and offboarding", () =>
  stateful(["ui","ui","ui","team","move","join","leave","add","delete","offboard","guest","policy","override"], async (ops,seed,f,run) => {
    const t = await f.tenant();
    const key = CLIENT_FEATURE_KEYS[0];
    f.orgs.updateOrg(t.owner,t.org,{guests_policy:"by_workspace"});
    f.orgs.updateOrgWorkspace(t.owner,t.org,t.ws,{allow_guests_override:true});
    orgAdmits(f.db,t.ws,[],[t.guest]);
    f.db.run("INSERT INTO members(workspace,sub,role,added_at) VALUES (?,?,'member',?)",t.ws,t.guest,f.now);
    f.orgs.updateOrgWorkspace(t.owner,t.org,t.ws,{ui_config:{features:{[key]:{teams:[t.team],users:[t.hr,t.guest]}}}});
    if (seed % 2) f.orgs.updateOrg(t.owner,t.org,{guests_policy:"deny"});
    else f.orgs.updateOrgWorkspace(t.owner,t.org,t.ws,{allow_guests_override:false});
    assert(!f.db.one("SELECT 1 FROM members WHERE workspace=? AND sub=?",t.ws,t.guest));
    const kept = f.db.one("SELECT ui_config FROM workspaces WHERE id=?",t.ws)!;
    assert.deepEqual(parseUiPolicy(kept.ui_config)?.features?.[key],{teams:[t.team],users:[t.hr]});
    let s = snapshot(f,t);
    for (const cmd of ops) {
      await run(cmd.op,() => change(f,t,s,cmd,t.owner));
      s = snapshot(f,t);
      for (const w of s.spaces) {
        const policy = parseUiPolicy(w.ui_config);
        assert.deepEqual(policy,w.ui_config ? JSON.parse(w.ui_config) : null);
        for (const rule of Object.values(policy?.features ?? {})) if (typeof rule === "object") {
          for (const id of rule.teams ?? []) assert(s.paths.has(id));
          for (const id of rule.users ?? []) assert(s.members.has(id) || f.db.one("SELECT 1 FROM members WHERE workspace=? AND sub=?",w.id,id));
        }
        for (const sub of t.users) for (const manager of [false,true]) view(policy,sub,manager,s.paths,s.direct.get(sub) ?? [],s.inherited(sub));
      }
    }
  }));

function topology(f: Fixture, t: Tenant) {
  const { db } = f;
  const links = db.rows("SELECT * FROM station_members");
  const stations = db.rows("SELECT * FROM org_stations");
  const spaces = db.rows("SELECT * FROM workspaces");
  const pools = db.rows("SELECT * FROM org_pools");
  const assignments = db.rows("SELECT * FROM org_pool_workspaces");
  const expected: string[] = [];
  for (const link of assignments) {
    const pool = pools.find(p => p.id === link.pool_id);
    assert(pool && spaces.some(w => w.id === link.workspace));
    if (pool.isolation_mode === "shared_os") assert.equal(link.allow_vault_inject,0);
    for (const node of stations) if (node.mode === "compute" && node.pool_id === pool.id) expected.push(node.station+":"+link.workspace);
  }
  const actual: string[] = [];
  for (const link of links) {
    assert(stations.some(x => x.station === link.station) && spaces.some(w => w.id === link.workspace));
    assert.equal(link.enrolled_by,"org:"+t.org);
    if (link.access === "oneway") {
      assert.equal(link.rig,1);
      actual.push(link.station+":"+link.workspace);
    }
  }
  assert.deepEqual(actual.sort(),expected.sort());
  for (const x of stations) {
    const bound = links.filter(l => l.station === x.station);
    if (x.mode === "agent") {
      assert.equal(x.pool_id,null);
      assert.deepEqual(bound.map(l => [l.workspace,l.rig,l.access]),x.workspace_id ? [[x.workspace_id,null,null]] : []);
    } else {
      assert.equal(x.mode,"compute");
      assert.equal(x.workspace_id,null);
      assert(pools.some(p => p.id === x.pool_id));
      assert(bound.every(l => l.access === "oneway"));
    }
  }
  for (const w of spaces) {
    if (w.agent_station !== null) assert(stations.some(x => x.station === w.agent_station && x.workspace_id === w.id && x.mode === "agent"),"stale primary agent");
    assert(links.filter(l => l.workspace === w.id && l.rig === null).length <= Number(w.max_stations ?? 5));
  }
  assert(stations.length <= 5 && spaces.length <= 4);
  const seats = new Set(db.rows("SELECT * FROM org_members WHERE status='active'").map(x => t.email(String(x.sub))));
  for (const x of db.rows("SELECT * FROM org_invited")) seats.add(String(x.email));
  assert(seats.size <= 11);
  return { stations, spaces, pools };
}

test("pool topology, agent CAS and admission caps", () =>
  stateful(["pool","edit","drop","link","link","unlink","agent","compute","place","cas","cas","remove","rename","switch","workspace","dropWs","seat","enrollIn","reenroll"], async (ops,seed,f,run) => {
    const t = await f.tenant(), api = f.orgs;
    const { owner,org } = t;
    await f.enroll(t,"a");
    f.now += 1;
    await f.enroll(t,"b");
    await f.enroll(t,"c",t.pool);
    await api.bindPool(owner,org,t.pool,t.ws,{});
    await api.updateOrgStation(owner,org,"a",{workspace:t.ws,replace:null});
    await assert.rejects(api.updateOrgStation(owner,org,"b",{workspace:t.ws,replace:null}),{status:409,code:"station_changed"});
    await assert.rejects(api.updateOrgStation(owner,org,"b",{workspace:t.ws}),{status:429});
    await api.updateOrgStation(owner,org,"b",{workspace:t.ws,replace:"a"});
    await api.addOrgMembers(owner,org,{emails:["one@example.test","two@example.test"]});
    await assert.rejects(api.addOrgMembers(owner,org,{emails:["three@example.test","four@example.test"]}),{status:429});
    let state = topology(f,t);
    for (const {op,seed,i} of ops) {
      if (i % 3 === 0) f.now += 1;
      const r = random(seed), name = "S"+i;
      const pool = String(r.pick(state.pools)?.id ?? t.pool);
      const space = r.pick(state.spaces);
      const workspace = String(space?.id ?? t.ws);
      const station = String(r.pick(state.stations)?.station ?? "missing");
      const agent = String(r.pick(state.stations.filter(x => x.mode === "agent"))?.station ?? station);
      const compute = String(r.pick(state.stations.filter(x => x.mode === "compute"))?.station ?? station);
      const isolation_mode = r.pick(["shared_os","sandboxed"]);
      const primary = space?.agent_station ?? state.stations.filter(x => x.mode === "agent" && x.workspace_id === workspace)
        .sort((a,b) => Number(a.enrolled_at) - Number(b.enrolled_at) || (String(a.station) < String(b.station) ? -1 : 1))[0]?.station ?? null;
      const replace = r.pick([null,primary,station]);
      const ok = await run(op,() => {
        switch (op) {
          case "pool": return api.createPool(owner,org,{name,isolation_mode});
          case "edit": return api.updatePool(owner,org,pool,{name,isolation_mode});
          case "drop": return api.deletePool(owner,org,pool);
          case "link": return api.bindPool(owner,org,pool,workspace,{allow_vault_inject:!!r.int(2)});
          case "unlink": return api.bindPool(owner,org,pool,workspace,null);
          case "remove": return api.removeOrgStation(owner,org,station);
          case "agent": return f.enroll(t,name);
          case "compute": return f.enroll(t,name,pool);
          case "enrollIn": return f.enroll(t,name,undefined,workspace);
          case "reenroll": return f.enroll(t,agent,undefined,r.int(2) ? workspace : undefined);
          case "place": return api.updateOrgStation(owner,org,agent,{workspace:r.int(3) ? workspace : null});
          case "cas": return api.updateOrgStation(owner,org,agent,{workspace,replace});
          case "rename": return api.updateOrgStation(owner,org,station,{name});
          case "switch": return api.updateOrgStation(owner,org,compute,{pool});
          case "workspace": return api.createOrgWorkspace(owner,org,{name});
          case "dropWs": return api.deleteOrgWorkspace(owner,org,workspace);
          case "seat": return api.addOrgMembers(owner,org,{emails:[name+"@example.test"]});
          default: assert.fail(op);
        }
      });
      const next = topology(f,t);
      if (op === "cas") {
        if (ok) {
          assert.equal(replace,primary);
          assert.equal(next.spaces.find(w => w.id === workspace)?.agent_station,agent);
          if (replace && replace !== agent) assert.equal(next.stations.find(x => x.station === replace)?.workspace_id,null);
        } else assert.deepEqual(next,state);
      }
      state = next;
    }
  }));


// Read complete records (including CR, LF and escaped quotes inside a quoted field).
function csv(text: string) {
  const records: string[][] = [];
  let row: string[] = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i+1] === '"') { field += c; i++; }
      else quoted = false;
    } else if (c === '"') {
      assert.equal(field,"");
      quoted = true;
    } else if (c === "," || c === "\r") {
      row.push(field);
      field = "";
      if (c === "\r") {
        assert.equal(text[++i],"\n");
        records.push(row);
        row = [];
      }
    } else {
      assert.notEqual(c,"\n");
      field += c;
    }
  }
  assert(!quoted && !field && !row.length);
  assert.deepEqual(records.shift(),["id","created_at","actor_sub","actor_email","action","target_kind","target_id","target_label","detail"]);
  return records;
}

const operators = ["org.create","org.suspend","org.resume"];
const prefixes = ["=","+","-","@","\t","\r","\n",'"',"   =",""];
test("audit redelivery, filters, tied cursors and complete CSV and JSONL exports", () =>
  property((r,i) => ({ i, seed:r.int(2**32) }),async (ops,seed) => {
    const { sqlite,storage } = memory();
    try {
      const store = new OrgAuditStore(storage);
      const events = ops.map(({ i,seed }): OrgAuditEvent => {
        const r = random(seed);
        const actor = "u"+r.int(3);
        // DirectoryOrgs.#audit persists normalized email, queries may have either case.
        return {id:"E"+i,created_at:r.int(4)+1,actor_sub:actor,actor_email:actor+"@example.test",
          action:r.int(4) ? r.pick(["edit","remove"]) : r.pick(operators),target_kind:"team",target_id:"t"+r.int(4),
          target_label:r.pick(prefixes)+'x,"quoted"\r\nline',detail:JSON.stringify({i})};
      });
      const r = random(seed);
      const order = [...events];
      for (let i = order.length-1; i > 0; i--) {
        const j = r.int(i+1);
        [order[i],order[j]] = [order[j],order[i]];
      }
      store.deliver("org",{audit:order});
      store.deliver("org",{audit:order.filter(() => r.int(2))});
      assert.equal(sqlite.prepare("SELECT count(*) n FROM audit_events").get()!.n,events.length);
      const query: OrgAuditQuery = {action:r.pick([null,null,"edit","org.create"]),actor:r.pick([null,null,"u0","U1@Example.Test"]),
        target:r.pick([null,null,"t1"]),from:r.pick([null,2,3]),to:r.pick([null,2,4])};
      for (const q of [{},query,{actor:"U1@Example.Test"}] as OrgAuditQuery[]) {
        const expected = events.filter(e => !operators.includes(e.action) && (!q.action || q.action === e.action)
          && (!q.actor || q.actor === e.actor_sub || q.actor.toLowerCase() === e.actor_email)
          && (!q.target || q.target === e.target_id) && e.created_at >= (q.from ?? 0) && e.created_at <= (q.to ?? Infinity))
          .sort((a,b) => b.created_at-a.created_at || (a.id > b.id ? -1 : 1));
        for (const format of ["list","jsonl","csv"] as const) {
          let cursor: string | null = null;
          const limit = format === "list" ? r.pick([1,r.int(200)+1]) : r.int(9)+1;
          for (let start = 0; ; start += limit) {
            const want = expected.slice(start,start+limit);
            const last = want.at(-1);
            const next = start+limit < expected.length && last ? last.created_at+"."+last.id : null;
            if (format === "list") {
              const page = store.list({...q,cursor,limit});
              assert.deepEqual(page.events.map(e => ({...e})),want);
              cursor = page.next_cursor;
            } else {
              const page = store.exportEvents({...q,cursor},format,limit);
              assert.equal(page.truncated,!!next);
              cursor = page.next_cursor;
              if (format === "jsonl") assert.deepEqual(page.body.split("\n").filter(Boolean).map(x => JSON.parse(x)),want);
              else {
                const data = csv(page.body);
                assert.equal(data.length,want.length);
                for (const [i,row] of data.entries()) {
                  const raw = Object.values(want[i]).map(String);
                  for (const [j,cell] of raw.entries()) {
                    const first = cell.replace(/^ +/,"")[0];
                    if (first && "=+-@\t\r\n".includes(first)) {
                      assert.equal(row[j][0],"'");
                      row[j] = row[j].slice(1);
                    }
                  }
                  assert.deepEqual(row,raw);
                }
              }
            }
            assert.equal(cursor,next);
            if (!cursor) break;
          }
        }
      }
    } finally { sqlite.close(); }
  },105,24));

// No allowlist of tables. Keep even shared rows unless they belong to the writer.
// The fixtures use disjoint emails, stations and workspaces and never delete their roots.
function outside(state: Capture, writer: Tenant) {
  const owned = new Set([writer.org,writer.ws,writer.other,writer.owner+"-node",...writer.users]);
  const rows = state.rows.map(table => table.filter(row =>
    !owned.has(String(row.org ?? row.workspace ?? row.station ?? row.sub ?? row.id))));
  return { rows, audit: new Map([...state.audit].filter(([org]) => org !== writer.org)) };
}

// The tenants have disjoint ids. Check the writer's side too: a dangling foreign
// reference could leave the other tenant's rows entirely unchanged.
function localReferences(state: Capture, writer: Tenant, other: Tenant) {
  const foreign = new Set([other.org,other.owner+"-node",other.ws,other.other,...other.users]);
  for (const table of state.rows) for (const row of table) {
    if (row.org === other.org && typeof row.id === "string") foreign.add(row.id);
  }
  const check = (value: unknown) => {
    if (typeof value === "string") assert(!foreign.has(value),"foreign reference: " + value);
    else if (value && typeof value === "object") for (const field of Object.values(value)) check(field);
  };
  for (const table of outside(state,other).rows) for (const row of table) {
    check(row);
    if (typeof row.ui_config === "string") check(JSON.parse(row.ui_config));
  }
  for (const event of state.audit.get(writer.org)!) {
    check(event);
    check(JSON.parse(event.detail));
  }
}

test("two tenants: foreign identifiers fail and every other tenant row stays unchanged", () =>
  stateful(["team","workspace","pool","role","binding","station","sub","principal","associate","place"], async (ops,seed,f,run) => {
    const a = await f.tenant("A"), b = await f.tenant("B");
    const api = f.orgs;
    for (const t of [a,b]) {
      await f.enroll(t,t.owner+"-node",t.pool);
      await api.bindPool(t.owner,t.org,t.pool,t.ws,{});
    }
    let current = f.capture();
    for (const cmd of ops) {
      const [writer,other] = cmd.by % 2 ? [a,b] : [b,a];
      const foreign = cmd.seed % 2 === 0;
      const target = foreign ? other : writer;
      const {owner,org} = writer;
      const name = "test"+cmd.i;
      const binding = String(f.db.one("SELECT id FROM org_role_bindings WHERE org=? AND role_id='auditor'",target.org)!.id);
      const ok = await run(cmd.op,() => {
        switch (cmd.op) {
          case "team": return api.updateTeam(owner,org,target.team,{name});
          case "workspace": return api.updateOrgWorkspace(owner,org,target.ws,{name});
          case "pool": return api.updatePool(owner,org,target.pool,{name});
          case "role": return api.updateRole(owner,org,target.role,{name});
          case "binding": return api.removeBinding(owner,org,binding);
          case "station": return api.updateOrgStation(owner,org,target.owner+"-node",{name});
          case "sub": return api.setTeamMember(owner,org,writer.team,target.hr,true);
          case "principal": return api.addAccess(owner,org,writer.ws,{principal_type:"user",principal_id:target.member,role:"admin"});
          case "associate": return api.bindPool(owner,org,writer.pool,target.other,{});
          case "place": return api.updateOrgWorkspace(owner,org,writer.other,{team_id:target.child});
          default: assert.fail(cmd.op);
        }
      },current);
      assert.equal(ok,!foreign,cmd.op);
      if (!ok) continue; // run compared all rows and both audit logs.
      const verify = () => {
        const after = f.capture();
        assert.deepEqual(outside(after,writer),outside(current,writer));
        localReferences(after,writer,other);
        current = after;
      };
      verify();
      if (cmd.op === "binding") {
        await api.addBinding(owner,org,{principal_type:"user",principal_id:writer.audit,role_id:"auditor",scope_type:"org"});
        verify();
      }
    }
  }));

test("re-enrolling a primary agent clears its former workspace, preserving a same-place choice", () =>
  fixture(2027,async f => {
    const t = await f.tenant();
    await f.enroll(t,"node");
    await f.orgs.updateOrgStation(t.owner,t.org,"node",{workspace:t.other,replace:null});
    const primary = () => f.db.one("SELECT agent_station FROM workspaces WHERE id=?",t.other)!.agent_station;
    await f.enroll(t,"node",undefined,t.other);
    assert.equal(primary(),"node");
    f.changed.clear();
    f.workspaceLists.clear();
    await f.enroll(t,"node",undefined,t.ws);
    assert(f.changed.has(t.other) && f.changed.has(t.ws) && f.workspaceLists.has(t.org));
    assert.equal(primary(),null);
    await f.orgs.updateOrgStation(t.owner,t.org,"node",{workspace:t.ws,replace:"node"});
    f.changed.clear();
    f.workspaceLists.clear();
    await f.enroll(t,"node");
    assert(f.changed.has(t.ws) && f.workspaceLists.has(t.org));
    topology(f,t);
    await f.orgs.updateOrgStation(t.owner,t.org,"node",{workspace:t.ws,replace:null});
    // A previous deployment may have left the same choice behind elsewhere.
    f.db.run("UPDATE workspaces SET agent_station = 'node' WHERE id=?",t.other);
    f.changed.clear();
    f.workspaceLists.clear();
    await f.enroll(t,"node",t.pool);
    assert(f.changed.has(t.ws) && f.workspaceLists.has(t.org));
    topology(f,t);
  }));

test("HR can move an empty department but cannot move an existing workspace or pool", () =>
  fixture(41, async f => {
    const t = await f.tenant();
    const { org, hr, owner, team, child } = t;
    const before = snapshot(f,t);
    const empty = before.teams.find(x => x.id !== team && x.id !== child)!.id;
    await f.orgs.updateTeam(hr,org,empty,{parent_id:team});
    const moved = snapshot(f,t);
    assert.equal(moved.paths.get(empty),moved.paths.get(team)+empty+"/");
    checkControls(f,t,moved,before,before.control(hr),true);
    f.orgs.createPool(owner,org,{name:"Attached",team_id:empty});
    for (const id of [child,empty]) {
      await assert.rejects(f.orgs.updateTeam(hr,org,id,{parent_id:null}),{status:403,code:"forbidden"});
      assert.deepEqual(snapshot(f,t).paths,moved.paths);
    }
  }));

test("a bound custom role can widen and narrow only within its scopes", () =>
  fixture(42, async f => {
    const t = await f.tenant();
    const { owner, org, role, team, member } = t;
    await f.orgs.addBinding(owner,org,{role_id:role,principal_type:"user",principal_id:member,scope_type:"team",scope_id:team});
    const edit = (permissions: OrgPerm[], scope_kinds: string[]) => f.orgs.updateRole(owner,org,role,{permissions,scope_kinds});
    assert.throws(() => edit(ORG_PERMS,["team"]),{code:"invalid_scope"});
    assert.throws(() => edit(ORG_PERMS,["org"]),{code:"role_in_use"});
    const scoped = ORG_PERMS.filter(p => PERM_SCOPES[p].includes("team"));
    for (const permissions of [scoped, ["people.manage"] as OrgPerm[]]) {
      assert.deepEqual(edit(permissions,["org","team"]).permissions,permissions);
      const s = snapshot(f,t);
      checkControls(f,t,s);
      assert.deepEqual(s.control(member)!.grants.find(g => g.role === role)?.perms,permissions);
    }
  }));

test("agent CAS uses the oldest enrollment before breaking ties by station id", () =>
  fixture(43, async f => {
    const t = await f.tenant();
    const { owner, org, other: workspace } = t;
    await f.enroll(t,"z",undefined,workspace);
    f.now += 1;
    await f.enroll(t,"a",undefined,workspace);
    await f.enroll(t,"b");
    const swap = (replace: string) => f.orgs.updateOrgStation(owner,org,"b",{workspace,replace});
    await assert.rejects(swap("a"),{status:409,code:"station_changed"});
    await swap("z");
    assert.equal(f.db.one("SELECT agent_station FROM workspaces WHERE id=?",workspace)!.agent_station,"b");
    topology(f,t);
  }));


test("moving an agent clears even a stale choice outside its last workspace", () =>
  fixture(44, async f => {
    const t = await f.tenant();
    await f.enroll(t,"older",undefined,t.other);
    f.now++;
    await f.enroll(t,"node",undefined,t.ws);
    const place = (workspace: string | null) => f.orgs.updateOrgStation(t.owner,t.org,"node",{workspace});
    const choice = () => f.db.one("SELECT agent_station FROM workspaces WHERE id=?",t.other)!.agent_station;
    for (const route of ["via inventory","direct","re-enroll"]) {
      f.db.run("UPDATE workspaces SET agent_station='node' WHERE id=?",t.other);
      if (route === "via inventory") {
        await place(null);
        topology(f,t);
      }
      if (route === "re-enroll") await f.enroll(t,"node",undefined,t.other);
      else await place(t.other);
      assert.equal(choice(),null,route);
      assert.equal(f.orgs.orgWorkspaces(t.owner,t.org).find(w => w.id === t.other)!.agent_station,"older",route);
      if (route !== "re-enroll") await place(t.ws);
    }
    await f.orgs.updateOrgStation(t.owner,t.org,"node",{workspace:t.other,replace:"older"});
    await f.enroll(t,"node",undefined,t.other);
    assert.equal(choice(),"node");
    topology(f,t);
  }));

// Seeds 2052 (RBAC) and 2057 (IAM) both reduced to the admin suspending themselves.
test("self-suspension returns its committed view, while the last owner changes nothing", () =>
  fixture(2052, async f => {
    const t = await f.tenant();
    const { org, owner, admin, child, ws, other } = t;
    const api = f.orgs;
    const before = f.capture();
    await assert.rejects(api.updateOrgMember(owner,org,owner,{status:"suspended"}),{status:409,code:"last_org_owner"});
    assert.deepEqual(f.capture(),before);
    await api.setTeamMember(owner,org,child,admin,true);
    for (const workspace of [ws,other]) {
      await api.addAccess(owner,org,workspace,{principal_type:"user",principal_id:admin,role:"admin"});
    }
    const read = () => api.orgMembers(owner,org).find(m => m.sub === admin)!;
    const was = read();
    assert.equal(was.workspaces.length,2);
    const suspended = await api.updateOrgMember(admin,org,admin,{status:"suspended"});
    assert.deepEqual(suspended,{...was,status:"suspended",workspaces:[]});
    assert.deepEqual(suspended,read());
    assert.deepEqual(f.db.rows("SELECT * FROM members WHERE sub=?",admin),[]);
    assert.throws(() => api.org(admin,org),{status:404,code:"org_not_found"});
    assert.deepEqual(await api.updateOrgMember(owner,org,admin,{status:"active"}),was);
  }));

test("removing roles.manage from one's only role returns the role and prevents further edits", () =>
  fixture(45, async f => {
    const { org, owner, member } = await f.tenant();
    const api = f.orgs;
    const role = api.createRole(owner,org,{name:"Editor",permissions:["roles.manage","bindings.manage","audit.read"]});
    await api.addBinding(owner,org,{principal_type:"user",principal_id:member,role_id:role.id});
    const before = f.capture();
    assert.throws(() => api.updateRole(member,org,role.id,{permissions:[]}),{code:"invalid_permissions"});
    assert.deepEqual(f.capture(),before);
    assert.deepEqual(api.updateRole(member,org,role.id,{permissions:["audit.read"]}).permissions,["audit.read"]);
    assert.throws(() => api.updateRole(member,org,role.id,{name:"Again"}),{status:403,code:"forbidden"});
  }));
